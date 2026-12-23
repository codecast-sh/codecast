// ct-117714: a machine names a checkout of every repository it has, so the server can place a run in it.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { placeRunOnDevice } from "../../convex/convex/lib/runDevicePlace";
import { GIT_PLANE_REPORT_CAP, type RepoPlaneState } from "./gitPlane";
import { gitPlaneReport, GitPlaneReporter, type MainCheckout } from "./gitPlaneReport";

const NOW = 1_800_000_000_000;
const UNION = "https://github.com/Union-AI/union-mobile.git";
const CODECAST = "git@github.com:codecast-sh/codecast.git";
const row = (root: string, origin?: string, over: Partial<RepoPlaneState> = {}): RepoPlaneState => ({ root, origin, origin_ok: !!origin, ...over });
const main = (root: string, origin: string, touched = 0): MainCheckout => ({ root, origin, touched });
const worktrees = (n: number) => Array.from({ length: n }, (_, i) => row(`/src/union/.codecast/worktrees/w${i}`, UNION));
const roots = (rows: RepoPlaneState[]) => rows.map((r) => r.root);

/** The server's placement of a Codecast run on a machine that reports `git_plane`. */
const place = (git_plane: RepoPlaneState[]) => placeRunOnDevice({ devices: [{ device_id: "box", label: "Linux B", last_seen: NOW, cli_version: "1.1.657", git_plane }], target: "box", asker: "laptop", origin: CODECAST, now: NOW });

describe("gitPlaneReport", () => {
  test("one repository's worktrees no longer push another repository's checkout off the report", () => {
    const busy = [...worktrees(25), row("/src/codecast", CODECAST)];
    // The report as it was: the first twenty rows of the sweep.
    expect(place(busy.slice(0, GIT_PLANE_REPORT_CAP))).toEqual({ refusal: expect.stringContaining("no checkout of github.com/codecast-sh/codecast") });
    const report = gitPlaneReport(busy, [main("/src/codecast", CODECAST)], new Map());
    expect(report).toHaveLength(GIT_PLANE_REPORT_CAP);
    expect(place(report)).toMatchObject({ project_path: "/src/codecast" });
  });

  test("a repository no session works in is reported by its main checkout", () => {
    const report = gitPlaneReport(worktrees(25), [main("/src/codecast", "github.com/codecast-sh/codecast")], new Map());
    expect(place(report)).toMatchObject({ project_path: "/src/codecast" });
    expect(report).toHaveLength(GIT_PLANE_REPORT_CAP);
  });

  test("a repository's main checkout comes before its worktrees, with or without a session, and the busiest fill the rest", () => {
    const trees = worktrees(3);
    const mains = [main("/src/union", "github.com/union-ai/union-mobile")];
    expect(roots(gitPlaneReport([...trees, row("/src/union", UNION)], mains, new Map()))).toEqual(["/src/union", ...roots(trees)]);
    expect(roots(gitPlaneReport(trees, mains, new Map()))).toEqual(["/src/union", ...roots(trees)]);
    expect(roots(gitPlaneReport(trees, mains, new Map(), 3))).toEqual(["/src/union", trees[0].root, trees[1].root]);
  });

  test("an idle main checkout says what its worktree's fetch found, so a repository that needs access still asks for it", () => {
    const tree = row("/src/union/.codecast/worktrees/w", UNION, { fetch_ok: false, needs_access: true, ahead: 3, branch: "w" });
    const [first] = gitPlaneReport([tree], [main("/src/union", "github.com/union-ai/union-mobile")], new Map([[tree.root, "/src/union"]]));
    expect(first).toEqual({ root: "/src/union", origin: "github.com/union-ai/union-mobile", origin_ok: true, fetch_ok: false, needs_access: true });
  });

  test("past the cap, repositories at work come first, then the ones git touched last; the list never grows", () => {
    const busy = [row("/a", "https://h/o/a"), row("/b", "https://h/o/b")];
    const idle = Array.from({ length: 40 }, (_, i) => main(`/idle/${String(i).padStart(2, "0")}`, `h/o/idle${i}`, i));
    const report = roots(gitPlaneReport(busy, idle, new Map()));
    expect(report).toEqual(["/a", "/b", ...idle.slice(-18).map((m) => m.root)]);
    const manyBusy = Array.from({ length: 30 }, (_, i) => row(`/busy/${i}`, `https://h/o/busy${i}`));
    expect(roots(gitPlaneReport(manyBusy, idle, new Map()))).toEqual(roots(manyBusy.slice(0, GIT_PLANE_REPORT_CAP)));
  });

  test("of two idle clones of one repository the same one is always reported; the one at work wins", () => {
    const clones = [main("/src/codecast-repo", "github.com/codecast-sh/codecast", 9), main("/src/codecast", "github.com/codecast-sh/codecast", 1)];
    expect(roots(gitPlaneReport([], clones, new Map()))).toEqual(["/src/codecast"]);
    expect(roots(gitPlaneReport([row("/src/codecast-repo", CODECAST)], clones, new Map()))).toEqual(["/src/codecast-repo"]);
  });

  test("a checkout with no usable origin is reported only where a session works", () => {
    expect(gitPlaneReport([row("/scratch")], [{ root: "/scratch", touched: 0 }, { root: "/other", touched: 0 }], new Map())).toEqual([row("/scratch")]);
  });
});

describe("GitPlaneReporter", () => {
  let dir: string;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { encoding: "utf-8" });
  const repo = (name: string, origin?: string) => {
    const root = path.join(dir, name);
    fs.mkdirSync(root);
    git(root, "init", "-q", "-b", "main");
    git(root, "commit", "-q", "--allow-empty", "-m", "root");
    if (origin) git(root, "remote", "add", "origin", origin);
    return root;
  };
  beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gitplane-report-"))); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  test("finds main checkouts among the machine's folders and behind its worktrees, and keeps credentials out", async () => {
    const codecast = repo("codecast", "https://user:secret@github.com/codecast-sh/codecast.git");
    const union = repo("union", UNION);
    repo("local-only");
    repo("bundle", "/tmp/dead.bundle");
    fs.mkdirSync(path.join(dir, "notes"));
    const tree = path.join(dir, "elsewhere");
    git(union, "worktree", "add", "-q", tree);
    const r = new GitPlaneReporter();
    await r.scan(fs.readdirSync(dir).filter((n) => n !== "union").map((n) => path.join(dir, n)), [tree]);
    const report = r.next([row(tree, UNION, { fetch_ok: true })], [], true, 0)!;
    expect(report.map((s) => [s.root, s.origin])).toEqual([
      [union, "github.com/union-ai/union-mobile"],
      [codecast, "github.com/codecast-sh/codecast"],
      [tree, UNION],
    ]);
    expect(report[0].fetch_ok).toBe(true);
    // A changed remote is read again.
    git(codecast, "remote", "set-url", "origin", "https://github.com/else/where");
    fs.utimesSync(path.join(codecast, ".git", "config"), new Date(), new Date(Date.now() + 5_000));
    await r.scan([codecast], []);
    expect(r.next([], [], false, 0)).toEqual([{ root: codecast, origin: "github.com/else/where", origin_ok: true }]);
  });

  test("says nothing before the first sweep while sessions are live; an idle machine reports without one", async () => {
    const codecast = repo("codecast", CODECAST);
    const r = new GitPlaneReporter();
    expect(r.next(undefined, [], false, 0)).toBeUndefined();
    await r.scan([codecast], []);
    expect(r.next(undefined, [], true, 0)).toBeUndefined();
    expect(place(r.next(undefined, [], false, 0)!)).toMatchObject({ project_path: codecast });
  });
});
