/**
 * The background fetches on a machine that keeps its records: one kept for them (a reservation starting "records")
 * fetches nothing, a held one keeps every name and starts none of git's clean-up, and the reservation is read from the
 * server at most every ten minutes into a file of this machine's own. Throwaway repositories, an origin reached over
 * ext:: so it counts as a real remote.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";
import { nameClashes, resetGitPlaneState, sweepGitPlane, type GitPlaneDeps } from "./gitPlane.js";
import { probeWorktree } from "./worktreeGc.js";
import { deviceId } from "./remote/device.js";
import { fetchHold, ownReservationFile, readOwnReservation, refreshOwnReservation, resetOwnReservationState, RESERVATION_READ_EVERY_MS } from "./workspace/ownReservation.js";
import { treePolicyFile } from "./workspace/treePolicy.js";

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", LC_ALL: "C" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] }).trim();
const gitOr = (cwd: string, ...args: string[]) => { try { return git(cwd, ...args); } catch { return ""; } };

let dir: string, state: IsolatedCodecastDir;
let origin: string, work: string, machine: string;
let clock = Date.now();
beforeEach(() => {
  state = isolateCodecastDir();
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gitplane-hold-")));
  resetGitPlaneState();
  resetOwnReservationState();
  origin = path.join(dir, "origin.git");
  work = path.join(dir, "work");
  machine = path.join(dir, "machine");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env: GIT_ENV });
  execFileSync("git", ["init", "-q", "-b", "main", work], { env: GIT_ENV });
  git(work, "commit", "--allow-empty", "-q", "-m", "a");
  git(work, "remote", "add", "origin", origin);
  git(work, "push", "-q", "origin", "main");
  execFileSync("git", ["clone", "-q", origin, machine], { env: GIT_ENV });
  // A rendezvous-shaped origin that a fetch really reaches.
  git(machine, "remote", "set-url", "origin", `ext::git %s ${origin}`);
  git(machine, "config", "protocol.ext.allow", "always");
  clock += 2 * RESERVATION_READ_EVERY_MS;
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  state.restore();
});

/** On origin: a new commit on main, then each branch pushed ("-x" deletes x). */
function onOrigin(...branches: string[]): void {
  git(work, "commit", "--allow-empty", "-q", "-m", "n");
  git(work, "push", "-q", "origin", "main");
  for (const b of branches) git(work, "push", "-q", "origin", b.startsWith("-") ? `:${b.slice(1)}` : `main:${b}`);
}
const remoteNames = (repo = machine) => git(repo, "for-each-ref", "--format=%(refname:short)", "refs/remotes/origin/").split("\n").filter((n) => n && n !== "origin/HEAD" && n !== "origin").sort();
const mainMoved = (repo = machine) => git(repo, "rev-parse", "refs/remotes/origin/main") === git(origin, "rev-parse", "main");

const reservation = (reserved_for: string | null) => refreshOwnReservation({ log: () => {}, rows: async () => [{ device_id: deviceId(), reserved_for }], now: (clock += RESERVATION_READ_EVERY_MS) });
const hold = () => fs.writeFileSync(treePolicyFile(), JSON.stringify({ hold: { host: "records are being kept" } }));
const unhold = () => fs.writeFileSync(treePolicyFile(), JSON.stringify({ archive: { on: false, idle_days: 3 }, hold: { host: false, paths: [] } }));

function deps(log: string[] = [], over: Partial<GitPlaneDeps> = {}): GitPlaneDeps {
  return { resolveCanonical: async () => undefined, onRemoteUsable: () => {}, log: (l) => log.push(l), refreshReservation: async () => {}, fetchWaitMs: 60_000, ...over };
}
/** One sweep past the fetch cadence. */
const sweep = async (log: string[] = [], over: Partial<GitPlaneDeps> = {}) => (await sweepGitPlane([{ root: machine, conversationIds: ["c1"] }], deps(log, over), (clock += 11 * 60_000)))[0]!;

describe("this machine's reservation", () => {
  test("only a row of this device that is there says something; no answer at all is unknown", async () => {
    const log: string[] = [];
    let now = clock;
    const ask = (rows: () => Promise<Array<{ device_id: string; reserved_for?: string | null }>>) => refreshOwnReservation({ log: (l) => log.push(l), rows, now: (now += RESERVATION_READ_EVERY_MS) });
    await ask(async () => [{ device_id: "another", reserved_for: "records" }]);
    expect(readOwnReservation()).toEqual({ known: false });
    expect(fetchHold(machine, null)).toBe("unknown");
    await ask(async () => [{ device_id: deviceId(), reserved_for: "records, until further notice" }]);
    expect(readOwnReservation()).toMatchObject({ known: true, reservedFor: "records, until further notice" });
    expect(fetchHold(machine, null)).toBe("records");
    // A failed read, and no row for this device, leave the last answer standing.
    await ask(async () => { throw new Error("offline"); });
    await ask(async () => []);
    await ask(async () => []);
    expect(fetchHold(machine, null)).toBe("records");
    // One line for each new kind of failure: no row (twice in a row, said once), offline, no row again.
    expect(log.length).toBe(3);
    await ask(async () => [{ device_id: deviceId() }]);
    expect(fetchHold(machine, null)).toBe(null);
  });

  test("an answer read for another device counts as unknown", () => {
    fs.writeFileSync(ownReservationFile(), JSON.stringify({ device_id: "copied-from", reserved_for: null, read_at: 1 }));
    expect(fetchHold(machine, null)).toBe("unknown");
  });

  test("the server is asked at most every ten minutes, after a failure too", async () => {
    let asked = 0;
    const rows = async () => { asked++; throw new Error("down"); };
    const at = clock + 10 * RESERVATION_READ_EVERY_MS;
    await refreshOwnReservation({ log: () => {}, rows, now: at });
    await refreshOwnReservation({ log: () => {}, rows, now: at + RESERVATION_READ_EVERY_MS - 1 });
    expect(asked).toBe(1);
    await refreshOwnReservation({ log: () => {}, rows, now: at + RESERVATION_READ_EVERY_MS });
    expect(asked).toBe(2);
  });

  test("a server that does not answer costs at most five seconds", async () => {
    const began = Date.now();
    await refreshOwnReservation({ log: () => {}, rows: () => new Promise(() => {}), now: clock + 20 * RESERVATION_READ_EVERY_MS });
    expect(Date.now() - began).toBeLessThan(7_000);
    expect(readOwnReservation()).toEqual({ known: false });
  }, 15_000);

  test("the sweep reads it before its first fetch", async () => {
    onOrigin();
    const s = await sweep([], { refreshReservation: () => reservation("records, until further notice") });
    expect(mainMoved()).toBe(false);
    expect(s.error).toBeUndefined();
  });

  test("held and records count as a hold, unknown does not", async () => {
    await reservation(null);
    expect(fetchHold(machine, null)).toBe(null);
    hold();
    expect(fetchHold(machine, null)).toBe("held");
    unhold();
    fs.writeFileSync(treePolicyFile(), JSON.stringify({ hold: { paths: [path.join(machine, ".git")] } }));
    expect(fetchHold(path.join(dir, "elsewhere"), path.join(machine, ".git"))).toBe("held");
  });
});

describe("a machine kept for its records", () => {
  test("fetches nothing, shows no error and no recovery, and keeps the last real fetch's time", async () => {
    await reservation(null);
    const log: string[] = [];
    const first = await sweep(log);
    expect(first.fetch_ok).toBe(true);
    await reservation("records, until further notice");
    onOrigin();
    const s = await sweep(log);
    expect(mainMoved()).toBe(false);
    expect(s).toMatchObject({ fetch_ok: true, fetched_at: first.fetched_at });
    expect(s.error).toBeUndefined();
    expect(log.filter((l) => /recovered|reservation/.test(l))).toEqual([]);
  });

  test("a failed fetch before it shows no lasting error", async () => {
    await reservation(null);
    git(machine, "remote", "set-url", "origin", "https://invalid.invalid/org/repo.git");
    expect((await sweep()).fetch_ok).toBe(false);
    await reservation("records, until further notice");
    const s = await sweep();
    expect(s.error).toBeUndefined();
    expect(s.fetch_ok).toBeUndefined();
  });

  test("a server that fails after the answer 'records' still fetches nothing", async () => {
    await reservation("records, until further notice");
    onOrigin();
    await sweep([], { refreshReservation: () => refreshOwnReservation({ log: () => {}, rows: async () => { throw new Error("offline"); }, now: (clock += RESERVATION_READ_EVERY_MS) }) });
    expect(mainMoved()).toBe(false);
  });

  test("worktreeGc's fetch fetches nothing either", async () => {
    await reservation("records, until further notice");
    onOrigin();
    await probeWorktree(machine, { repoKey: `k${Math.random()}` });
    expect(mainMoved()).toBe(false);
  });
});

describe("a held machine", () => {
  test("keeps a vanished branch's name, and main still moves; once the hold is gone the next fetch prunes as today", async () => {
    await reservation(null);
    onOrigin("gone");
    await sweep();
    expect(remoteNames()).toEqual(["origin/gone", "origin/main"]);
    hold();
    onOrigin("-gone");
    await sweep();
    expect(mainMoved()).toBe(true);
    expect(remoteNames()).toEqual(["origin/gone", "origin/main"]);
    unhold();
    onOrigin();
    await sweep();
    expect(remoteNames()).toEqual(["origin/main"]);
  });

  test("an unknown reservation keeps the names too", async () => {
    onOrigin("gone");
    await sweep();
    onOrigin("-gone");
    await sweep();
    expect(readOwnReservation()).toEqual({ known: false });
    expect(remoteNames()).toEqual(["origin/gone", "origin/main"]);
  });

  test("fetch.prune and remote.origin.prune in the repository do not prune", async () => {
    await reservation(null);
    onOrigin("gone");
    await sweep();
    hold();
    git(machine, "config", "fetch.prune", "true");
    git(machine, "config", "remote.origin.prune", "true");
    onOrigin("-gone");
    await sweep();
    expect(remoteNames()).toEqual(["origin/gone", "origin/main"]);
    await probeWorktree(machine, { repoKey: `k${Math.random()}` });
    expect(remoteNames()).toEqual(["origin/gone", "origin/main"]);
  });

  test("starts none of git's clean-up, and writes no git setting", async () => {
    // A repository whose own settings would pack its loose objects right after a fetch.
    git(machine, "config", "gc.auto", "1");
    // Newer git (CI's 2.56) repacks geometrically instead: it does not read gc.auto's number, and waits for 6700 loose objects.
    git(machine, "config", "maintenance.geometric-repack.auto", "-1");
    git(machine, "config", "gc.autoDetach", "false");
    const loose = () => Number(/^count: (\d+)/m.exec(git(machine, "count-objects", "-v"))![1]);
    // git judges the loose objects by the ones in objects/17 alone.
    const in17 = () => { try { return fs.readdirSync(path.join(machine, ".git", "objects", "17")).length; } catch { return 0; } };
    const addLoose = () => { for (let i = 0; in17() < 3; i++) execFileSync("git", ["-C", machine, "hash-object", "-w", "--stdin"], { input: `loose ${i} ${Math.random()}`, env: GIT_ENV }); };
    hold();
    addLoose();
    const before = loose();
    onOrigin();
    await sweep();
    expect(mainMoved()).toBe(true);
    expect(loose()).toBeGreaterThanOrEqual(before);
    // The same fetch without a hold does pack them: the check above can see a clean-up.
    unhold();
    await reservation(null);
    onOrigin();
    await sweep();
    expect(loose()).toBeLessThan(before);
    expect(gitOr(machine, "config", "--local", "--get", "maintenance.auto")).toBe("");
    expect(git(machine, "config", "--local", "--get", "gc.auto")).toBe("1");
  });

  test("a repository with both settings off keeps them off, one with none still has none", async () => {
    hold();
    onOrigin();
    await sweep();
    expect(gitOr(machine, "config", "--local", "--get", "gc.auto")).toBe("");
    expect(gitOr(machine, "config", "--local", "--get", "maintenance.auto")).toBe("");
    git(machine, "config", "gc.auto", "0");
    git(machine, "config", "maintenance.auto", "false");
    onOrigin();
    await sweep();
    expect([git(machine, "config", "--local", "--get", "gc.auto"), git(machine, "config", "--local", "--get", "maintenance.auto")]).toEqual(["0", "false"]);
  });

  test("worktreeGc's fetch keeps the names too", async () => {
    await reservation(null);
    onOrigin("gone");
    await sweep();
    hold();
    onOrigin("-gone");
    await probeWorktree(machine, { repoKey: `k${Math.random()}` });
    expect(mainMoved()).toBe(true);
    expect(remoteNames()).toEqual(["origin/gone", "origin/main"]);
  });
});

describe("a new branch where a kept name stands", () => {
  // x/y after main, a/b before it, and x where x/y stands: git words them alike, and takes every other ref.
  for (const [kept, fresh] of [["x", "x/y"], ["a", "a/b"], ["x/y", "x"]] as const) {
    test(`${fresh} while ${kept} is kept: main moves with the git here, no error, one log line`, async () => {
      await reservation(null);
      onOrigin(kept);
      await sweep();
      hold();
      onOrigin(`-${kept}`, fresh);
      const log: string[] = [];
      const s = await sweep(log);
      expect(mainMoved()).toBe(true);
      expect(s.fetch_ok).toBe(true);
      expect(s.error).toBeUndefined();
      // Before git 2.51 the line names the branch; from 2.51 on git names none for a first clash.
      const said = () => log.filter((l) => l.includes(`origin/${fresh} not fetched`) || l.includes("a new branch on origin not fetched"));
      expect(said()).toHaveLength(1);
      onOrigin();
      await sweep(log);
      expect(said()).toHaveLength(1);
    });
  }

  const hint = "error: some local refs could not be updated; try running\n 'git remote prune origin' to remove any old, conflicting branches\n";

  test("git from 2.51 on: the hint alone is a clash without a name; refname conflict names the others; any other reason stays an error", () => {
    expect(nameClashes(hint)).toEqual([""]);
    expect(nameClashes(`${hint}error: fetching ref refs/remotes/origin/x/y failed: refname conflict\n`)).toEqual(["x/y", ""]);
    expect(nameClashes(`${hint}error: fetching ref refs/remotes/origin/x/y failed: incorrect old value provided\n`)).toBeNull();
    expect(nameClashes(`${hint}fatal: the remote end hung up unexpectedly\n`)).toBeNull();
  });

  test("the clash without a name is one log line for the repository, and not again", async () => {
    await reservation(null);
    onOrigin("x");
    await sweep();
    hold();
    onOrigin("-x", "x/y");
    const log: string[] = [];
    // A git that words it as 2.51 does.
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf-8" }).trim();
    fs.writeFileSync(path.join(bin, "hint"), hint);
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase " $* " in *" fetch "*) "${real}" "$@" 2>/dev/null; c=$?; [ $c = 0 ] || cat "${bin}/hint" >&2; exit $c ;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
    const before = process.env.PATH;
    process.env.PATH = `${bin}:${before}`;
    try {
      const s = await sweep(log);
      expect(s.fetch_ok).toBe(true);
      expect(s.error).toBeUndefined();
      onOrigin();
      await sweep(log);
    } finally {
      process.env.PATH = before;
    }
    expect(mainMoved()).toBe(true);
    expect(log.filter((l) => l.includes("a new branch on origin not fetched"))).toHaveLength(1);
  });

  test("only this clash, git's prune hint and its ref line count; anything else stays an error", () => {
    const clash = "error: cannot lock ref 'refs/remotes/origin/x/y': 'refs/remotes/origin/x' exists; cannot create 'refs/remotes/origin/x/y'";
    expect(nameClashes(`${clash}\n ! [new branch]      x/y        -> origin/x/y  (unable to update local ref)\n`)).toEqual(["x/y"]);
    // Git before 2.51 sums its named lines up with the same hint.
    expect(nameClashes(`${clash}\n${hint}`)).toEqual(["x/y"]);
    expect(nameClashes(`${clash}\nfatal: the remote end hung up unexpectedly\n`)).toBeNull();
    expect(nameClashes("fatal: unable to access 'https://x/': Could not resolve host\n")).toBeNull();
    expect(nameClashes("")).toBeNull();
  });
});
