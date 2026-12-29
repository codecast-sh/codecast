import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ownReservationIs } from "./test-helpers/ownReservation";
import { fetchForCheck, repoHeld } from "./fetchHold";
import { checkoutFor } from "./agentReviewsHost";
import { levelOne } from "./land/levelSweep";
import { heldFromFetching, resetGitPlaneState, sweepGitPlane, type GitPlaneDeps } from "./gitPlane";
import { fetchHold, lastHoldSeen, ownReservationFile, refreshOwnReservation, resetOwnReservationState } from "./workspace/ownReservation";
import { deviceId } from "./remote/device";

const RECORDS = "records, until further notice";
const REAL = "git@example.invalid:o/r.git";
const TEN_MIN = 10 * 60_000;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();

let dir: string, saved: string | undefined, savedData: string | undefined, upstream: string, repo: string, now: number, said: string[], asked: number, minted: number;

/** Every file under `at` with its bytes and its time: any write shows. */
function bytes(at: string): string {
  const out: string[] = [];
  for (const e of fs.readdirSync(at, { recursive: true, withFileTypes: true })) {
    const p = path.join(e.parentPath, e.name);
    out.push(e.isFile() ? `${p} ${fs.statSync(p).mtimeMs} ${fs.readFileSync(p).toString("base64")}` : p);
  }
  return out.sort().join("\n");
}
const holdList = (hold: unknown) => fs.writeFileSync(path.join(process.env.CODECAST_DIR!, "host-trees.json"), typeof hold === "string" ? hold : JSON.stringify({ hold }));
const moveUpstream = () => { git(upstream, "commit", "-q", "--allow-empty", "-m", "next"); return git(upstream, "rev-parse", "HEAD"); };
const originMain = (at = repo) => git(at, "rev-parse", "refs/remotes/origin/main");

const deps = (over: Partial<GitPlaneDeps> = {}): GitPlaneDeps => ({
  resolveCanonical: async () => { asked++; return REAL; },
  onRemoteUsable: () => {},
  mintDeviceKey: async () => { minted++; return undefined; },
  log: (l) => said.push(l),
  refreshReservation: async () => {},
  ...over,
});
const sweep = async (root = repo, over: Partial<GitPlaneDeps> = {}) => (await sweepGitPlane([{ root, conversationIds: ["c1"] }], deps(over), (now += TEN_MIN)))[0];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "fetch-hold-"));
  saved = process.env.CODECAST_DIR;
  savedData = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = path.join(dir, "data"); // the review checkouts
  fs.mkdirSync((process.env.CODECAST_DIR = path.join(dir, "codecast")));
  ownReservationIs(null);
  [now, asked, minted, said] = [TEN_MIN, 0, 0, []];
  resetGitPlaneState();
  upstream = path.join(dir, "up.git");
  repo = path.join(dir, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", upstream]);
  moveUpstream();
  // A clone whose origin reads as a real remote and is served by the folder beside it.
  execFileSync("git", ["clone", "-q", upstream, repo], { stdio: "ignore" });
  git(repo, "remote", "set-url", "origin", REAL);
  fs.writeFileSync(path.join(dir, "serve"), `#!/bin/sh\nexec git upload-pack ${upstream}\n`, { mode: 0o755 });
  git(repo, "config", "core.sshCommand", path.join(dir, "serve"));
});
afterEach(() => {
  if (savedData === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = savedData;
  if (saved === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = saved;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a repository that is held", () => {
  const linked = () => { const at = path.join(dir, "linked"); if (!fs.existsSync(at)) git(repo, "worktree", "add", "-q", at); return at; };
  const records: Array<[string, () => void]> = [
    ["the machine's own records label", () => ownReservationIs(RECORDS)],
    ["a reservation never read", () => ownReservationIs("unread")],
    ["a reservation never read, on a listed host", () => { ownReservationIs("unread"); holdList({ host: "kept" }); }],
    ["the records label, on a listed host", () => { ownReservationIs(RECORDS); holdList({ host: "kept" }); }],
  ];
  for (const [what, hold] of records) {
    test(`by ${what}: nothing is fetched and .git stays byte for byte`, async () => {
      linked();
      hold();
      const tip = moveUpstream();
      const before = bytes(path.join(repo, ".git"));
      const state = await sweep();
      await fetchForCheck(repo);
      expect(bytes(path.join(repo, ".git"))).toBe(before);
      expect(originMain()).not.toBe(tip);
      expect(state).toMatchObject({ origin_ok: true, branch: "main", ahead: 0, behind: 0 });
      expect([state.fetch_ok, state.error, state.needs_access]).toEqual([undefined, undefined, undefined]);
      expect(heldFromFetching(repo)).toBe(true);
      expect(await repoHeld(repo, path.join(repo, ".git"))).toBeTruthy();
    }, 30_000);
  }

  /** What git was asked while `run` ran, one line per call. */
  const asking = async (run: () => Promise<unknown>) => {
    const bin = fs.mkdtempSync(path.join(dir, "bin-"));
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf-8" }).trim();
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\necho " $* " >> "${bin}/calls"\nexec "${real}" "$@"\n`, { mode: 0o755 });
    const was = process.env.PATH;
    process.env.PATH = `${bin}:${was}`;
    try { await run(); } finally { process.env.PATH = was; }
    return fs.readFileSync(path.join(bin, "calls"), "utf-8").split("\n").filter((l) => / fetch | ls-remote /.test(l));
  };
  const lists: Array<[string, () => string | void]> = [
    ["the host", () => holdList({ host: "kept" })],
    ["its checkout", () => holdList({ paths: [repo] })],
    ["the folder it is in", () => holdList({ paths: [dir] })],
    ["its git directory", () => holdList({ paths: [path.join(repo, ".git")] })],
    ["another worktree of it", () => holdList({ paths: [linked()] })],
    ["a list that cannot be read", () => holdList("{ not json")],
    ["its main checkout alone, swept through a linked worktree", () => { holdList({ paths: [path.join(repo, "README")] }); return linked(); }],
    ["its git directory alone, kept apart from the checkout", () => { const apart = path.join(dir, "apart.git"); git(repo, "init", "-q", "--separate-git-dir", apart); holdList({ paths: [apart] }); }],
  ];
  for (const [what, hold] of lists) {
    test(`by ${what}: main moves, a deleted branch keeps its name, no clean-up starts, and origin is asked for no save`, async () => {
      git(upstream, "branch", "gone");
      await sweep();
      git(upstream, "branch", "-D", "gone");
      const at = hold() || repo;
      for (const go of [() => sweep(at), () => fetchForCheck(at)]) {
        const tip = moveUpstream();
        const asked = await asking(go);
        expect(originMain(at)).toBe(tip);
        expect(asked).toHaveLength(1);
        for (const part of [" -c gc.auto=0 -c maintenance.auto=false -c gc.pruneExpire=never fetch ", " --no-prune "]) expect(asked[0]).toContain(part);
      }
      expect(git(at, "for-each-ref", "refs/remotes/origin/gone")).not.toBe("");
      expect(heldFromFetching(at)).toBe(false);
      // What replaces or removes something still finds it held, and the hold is on record for the first prune after it.
      const common = git(at, "rev-parse", "--path-format=absolute", "--git-common-dir");
      expect(await repoHeld(at, common)).toContain("never-touch list");
      expect(lastHoldSeen(at, common)).toEqual(expect.any(Number));
    }, 30_000);
  }

  test("a listed repository whose fetch fails says so, and its dead origin is repaired, as anywhere", async () => {
    holdList({ paths: [repo] });
    git(repo, "config", "core.sshCommand", "false");
    expect(await sweep()).toMatchObject({ fetch_ok: false, error: expect.any(String) });
    git(repo, "remote", "set-url", "origin", "/tmp/gone.bundle");
    await sweep();
    expect(git(repo, "remote", "get-url", "origin")).toBe(REAL);
  }, 30_000);

  test("a records machine keeps a dead origin as it is, set or missing", async () => {
    ownReservationIs(RECORDS);
    for (const change of [() => git(repo, "remote", "set-url", "origin", "/tmp/gone.bundle"), () => git(repo, "remote", "remove", "origin")]) {
      change();
      const before = bytes(path.join(repo, ".git"));
      await sweep();
      expect(bytes(path.join(repo, ".git"))).toBe(before);
    }
    expect(asked).toBe(0);
  }, 30_000);

  test("a reservation set while the server is asked for the origin stops the repair", async () => {
    git(repo, "remote", "set-url", "origin", "/tmp/gone.bundle");
    await sweep(repo, { resolveCanonical: async () => { ownReservationIs(RECORDS); return REAL; } });
    expect(git(repo, "remote", "get-url", "origin")).toBe("/tmp/gone.bundle");
  }, 30_000);

  test("a reservation set between two sweeps stops the second, and its end lets the third fetch, one line each", async () => {
    let tip = moveUpstream();
    expect(await sweep()).toMatchObject({ fetch_ok: true });
    expect(originMain()).toBe(tip);

    ownReservationIs(RECORDS);
    const next = moveUpstream();
    await sweep();
    await sweep();
    expect(originMain()).toBe(tip);

    ownReservationIs(null);
    await sweep();
    expect(originMain()).toBe((tip = next));
    expect(heldFromFetching(repo)).toBe(false);
    expect(said.filter((l) => /nothing is fetched into|is fetched again/.test(l)).map((l) => /nothing is fetched/.test(l))).toEqual([true, false]);
  }, 30_000);

  test("a hold set after the sweep asked and before git starts stops it, with nothing written, and the next one spares it", async () => {
    // A git that puts the hold on the list as the fetch asks for the remotes' addresses, which is after the sweep asked.
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf-8" }).trim();
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase " $* " in *" --get-regexp "*) echo '{"hold":{"host":true}}' > "${process.env.CODECAST_DIR}/host-trees.json" ;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
    moveUpstream();
    const before = bytes(path.join(repo, ".git"));
    const was = process.env.PATH;
    process.env.PATH = `${bin}:${was}`;
    const state = await sweep().finally(() => { process.env.PATH = was; });
    expect(bytes(path.join(repo, ".git"))).toBe(before);
    expect(state.fetch_ok).toBeUndefined();
    expect(heldFromFetching(repo)).toBe(true);
    const [asked] = await asking(() => sweep());
    expect(asked).toContain(" -c gc.auto=0 ");
    expect(originMain()).toBe(git(upstream, "rev-parse", "HEAD"));
  }, 30_000);

  test("a reservation set during a refused fetch makes no device key", async () => {
    const own = ownReservationFile();
    ownReservationIs(RECORDS);
    fs.copyFileSync(own, path.join(dir, "records.json"));
    ownReservationIs(null);
    const ssh = path.join(dir, "ssh");
    fs.writeFileSync(ssh, `#!/bin/sh\n[ -n "$HOLD" ] && cp ${dir}/records.json ${own}\necho 'git@host: Permission denied (publickey).' >&2\nexit 255\n`, { mode: 0o755 });
    git(repo, "config", "core.sshCommand", `HOLD=1 ${ssh}`);
    const state = await sweep();
    expect(minted).toBe(0);
    expect(state.needs_access).toBeUndefined();
    ownReservationIs(null);
    git(repo, "config", "core.sshCommand", ssh);
    expect(await sweep()).toMatchObject({ fetch_ok: false, needs_access: true });
    expect(minted).toBe(1);
  }, 30_000);
});

describe("the daemon's other fetches", () => {
  test("a review checkout on a listed host, and levelling beside a listed worktree, go by the newest origin and drop no name", async () => {
    git(repo, "config", "fetch.prune", "true");
    git(upstream, "branch", "gone");
    git(repo, "fetch", "-q");
    git(upstream, "branch", "-D", "gone");
    holdList({ host: "kept" });
    const tip = moveUpstream();
    expect(path.basename(await checkoutFor(repo, new Set(), 30_000_000))).toBe(`repo-${tip.slice(0, 10)}`);
    fs.mkdirSync(path.join(repo, ".codecast"));
    fs.writeFileSync(path.join(repo, ".codecast", "workspace.toml"), "[ship]\nlevel = true\n");
    fs.writeFileSync(path.join(upstream, "new.txt"), "new\n");
    git(upstream, "add", "new.txt");
    const next = moveUpstream();
    expect(await levelOne(repo, 3_000_000)).toMatchObject({ skipped: expect.stringContaining("never-touch list") });
    const other = path.join(dir, "other");
    git(repo, "worktree", "add", "-q", "--detach", other);
    holdList({ paths: [other] });
    await levelOne(repo, 3_000_000);
    expect(originMain()).toBe(next);
    expect(git(repo, "for-each-ref", "refs/remotes/origin/gone")).not.toBe("");
  }, 30_000);

  // Each asks at most once per interval and checkout, so the clock moves on for the second ask.
  test("levelling a checkout fetches nothing while the machine is held, and does once it is not", async () => {
    fs.mkdirSync(path.join(repo, ".codecast"));
    fs.writeFileSync(path.join(repo, ".codecast", "workspace.toml"), "[ship]\nlevel = true\n");
    fs.writeFileSync(path.join(upstream, "new.txt"), "new\n");
    git(upstream, "add", "new.txt");
    const tip = moveUpstream();
    ownReservationIs(RECORDS);
    const before = bytes(path.join(repo, ".git"));
    expect(await levelOne(repo, 1_000_000)).toMatchObject({ skipped: "level" });
    expect(bytes(path.join(repo, ".git"))).toBe(before);
    ownReservationIs(null);
    await levelOne(repo, 2_000_000);
    expect(git(repo, "rev-parse", "HEAD")).toBe(tip);
  }, 30_000);

  test("a review checkout starts from the origin at hand while the repository is held, and from the newest once it is not", async () => {
    const old = originMain();
    const tip = moveUpstream();
    ownReservationIs(RECORDS);
    expect(path.basename(await checkoutFor(repo, new Set(), 10_000_000))).toBe(`repo-${old.slice(0, 10)}`);
    expect(originMain()).toBe(old);
    ownReservationIs(null);
    expect(path.basename(await checkoutFor(repo, new Set(), 20_000_000))).toBe(`repo-${tip.slice(0, 10)}`);
  }, 30_000);
});

test("of several rows for this device, one that says records counts", async () => {
  resetOwnReservationState();
  await refreshOwnReservation({ log: () => {}, rows: async () => [{ device_id: deviceId(), reserved_for: "builds" }, { device_id: deviceId(), reserved_for: RECORDS }] });
  expect(await fetchHold(repo, null)).toMatchObject({ kind: "records", why: expect.stringContaining(RECORDS) });
});
