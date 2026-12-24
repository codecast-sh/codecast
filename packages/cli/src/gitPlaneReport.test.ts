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
const APP = "https://github.com/acme/app.git";
const CODECAST = "git@github.com:codecast-sh/codecast.git";
const row = (root: string, origin?: string, over: Partial<RepoPlaneState> = {}): RepoPlaneState => ({ root, origin, origin_ok: !!origin, ...over });
const main = (root: string, origin: string): MainCheckout => ({ root, origin });
const worktrees = (n: number) => Array.from({ length: n }, (_, i) => row(`/src/app/.codecast/worktrees/w${i}`, APP));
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
    expect(report).toHaveLength(GIT_PLANE_REPORT_CAP + 1);
  });

  test("a repository's main checkout comes before its worktrees, with or without a session, and the busiest fill the rest", () => {
    const trees = worktrees(3);
    const mains = [main("/src/app", "github.com/acme/app")];
    expect(roots(gitPlaneReport([...trees, row("/src/app", APP)], mains, new Map()))).toEqual(["/src/app", ...roots(trees)]);
    expect(roots(gitPlaneReport(trees, mains, new Map()))).toEqual(["/src/app", ...roots(trees)]);
    expect(roots(gitPlaneReport(trees, mains, new Map(), 3))).toEqual(["/src/app", trees[0].root, trees[1].root]);
  });

  test("an idle main checkout says what its worktree's fetch found, so a repository that needs access still asks for it", () => {
    const tree = row("/src/app/.codecast/worktrees/w", APP, { fetch_ok: false, needs_access: true, ahead: 3, branch: "w" });
    const [first] = gitPlaneReport([tree], [main("/src/app", "github.com/acme/app")], new Map([[tree.root, "/src/app"]]));
    expect(first).toEqual({ root: "/src/app", origin: "github.com/acme/app", origin_ok: true, fetch_ok: false, needs_access: true });
  });

  test("every repository has its row, however many there are; the cap holds only the extra checkouts of those at work", () => {
    const busy = Array.from({ length: 30 }, (_, i) => row(`/busy/${i}`, `https://h/o/busy${i}`));
    const idle = Array.from({ length: 60 }, (_, i) => main(`/idle/${String(i).padStart(2, "0")}`, `h/o/idle${i}`));
    expect(roots(gitPlaneReport([...busy, ...worktrees(5)], idle, new Map()))).toEqual([...roots(busy), worktrees(1)[0].root, ...idle.map((m) => m.root)]);
    // Idle repositories take no room from a busy one's worktrees.
    expect(gitPlaneReport(worktrees(25), idle, new Map())).toHaveLength(GIT_PLANE_REPORT_CAP + idle.length);
  });

  test("of two idle clones of one repository the same one is always reported; the one at work wins", () => {
    const clones = [main("/src/codecast-repo", "github.com/codecast-sh/codecast"), main("/src/codecast", "github.com/codecast-sh/codecast")];
    expect(roots(gitPlaneReport([], clones, new Map()))).toEqual(["/src/codecast"]);
    expect(roots(gitPlaneReport([row("/src/codecast-repo", CODECAST)], clones, new Map()))).toEqual(["/src/codecast-repo"]);
  });

  test("a checkout with no usable origin is reported only where a session works", () => {
    expect(gitPlaneReport([row("/scratch")], [{ root: "/scratch" }, { root: "/other" }], new Map())).toEqual([row("/scratch")]);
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
    const app = repo("app", APP);
    repo("local-only");
    repo("bundle", "/tmp/dead.bundle");
    fs.mkdirSync(path.join(dir, "notes"));
    const tree = path.join(dir, "elsewhere");
    git(app, "worktree", "add", "-q", tree);
    const r = new GitPlaneReporter();
    await r.scan(fs.readdirSync(dir).filter((n) => n !== "app").map((n) => path.join(dir, n)), [tree]);
    const report = r.next([row(tree, APP, { fetch_ok: true })], [], true, 0)!;
    expect(report.map((s) => [s.root, s.origin])).toEqual([
      [app, "github.com/acme/app"],
      [tree, APP],
      [codecast, "github.com/codecast-sh/codecast"],
    ]);
    expect(report[0].fetch_ok).toBe(true);
    // A changed remote is read again.
    git(codecast, "remote", "set-url", "origin", "https://github.com/else/where");
    fs.utimesSync(path.join(codecast, ".git", "config"), new Date(), new Date(Date.now() + 5_000));
    await r.scan([codecast], []);
    expect(r.next([], [], false, 0)).toEqual([{ root: codecast, origin: "github.com/else/where", origin_ok: true }]);
  });

  /** Beats 30s apart, each scan done before the next beat, from the daemon's first. */
  async function beats(r: GitPlaneReporter, given: Array<[swept: RepoPlaneState[] | undefined, folders: string[] | undefined, sessionsLive: boolean]>) {
    const said: Array<string[] | undefined> = [];
    for (const [i, beat] of given.entries()) {
      const report = r.next(...beat, NOW + i * 30_000);
      said.push(report && roots(report));
      await (r as any).scanning;
    }
    return said;
  }

  test("a daemon's start never reports a list without the machine's checkouts: it says nothing until its folders are read", async () => {
    const codecast = repo("codecast", CODECAST);
    // Idle: the folders are unread on the first beat, and read from the second.
    expect(await beats(new GitPlaneReporter(), [[undefined, undefined, false], [undefined, [codecast], false], [undefined, [codecast], false]])).toEqual([undefined, undefined, [codecast]]);
    // At work: nothing before the first sweep, and the idle repository is there with it.
    const tree = row("/src/app/.codecast/worktrees/w", APP);
    expect(await beats(new GitPlaneReporter(), [[undefined, undefined, true], [undefined, [codecast], true], [undefined, [codecast], true], [[tree], [codecast], true]])).toEqual([undefined, undefined, undefined, [tree.root, codecast]]);
    // A sweep that beats the first scan waits for it; folders that cannot be read at all leave the busy checkouts.
    expect(await beats(new GitPlaneReporter(), [[[tree], [codecast], true], [[tree], [codecast], true]])).toEqual([undefined, [tree.root, codecast]]);
    expect(await beats(new GitPlaneReporter(), [[[tree], undefined, true]])).toEqual([[tree.root]]);
  });
});
