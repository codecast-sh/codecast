/**
 * The background fetches on a machine that keeps its records: one kept for them (a reservation starting "records")
 * fetches nothing, a held one fetches and keeps every name, and the reservation is read from the server at most every ten
 * minutes into a file of this machine's own; one never read counts as kept. Throwaway repositories, an origin reached over
 * ext:: so it counts as a real remote.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";
import { resetGitPlaneState, sweepGitPlane, type GitPlaneDeps } from "./gitPlane.js";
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

const kind = async (root = machine, common: string | null = null) => (await fetchHold(root, common))?.kind;

describe("this machine's reservation", () => {
  test("only a row of this device that is there says something; no answer at all is unknown", async () => {
    const log: string[] = [];
    let now = clock;
    const ask = (rows: () => Promise<Array<{ device_id: string; reserved_for?: string | null }>>) => refreshOwnReservation({ log: (l) => log.push(l), rows, now: (now += RESERVATION_READ_EVERY_MS) });
    await ask(async () => [{ device_id: "another", reserved_for: "records" }]);
    expect(readOwnReservation()).toEqual({ known: false });
    expect(await kind()).toBe("unknown");
    await ask(async () => [{ device_id: deviceId(), reserved_for: "records, until further notice" }]);
    expect(readOwnReservation()).toMatchObject({ known: true, reservedFor: "records, until further notice" });
    expect(await kind()).toBe("records");
    // A failed read, and no row for this device, leave the last answer standing.
    await ask(async () => { throw new Error("offline"); });
    await ask(async () => []);
    await ask(async () => []);
    expect(await kind()).toBe("records");
    // One line for each new kind of failure: no row (twice in a row, said once), offline, no row again.
    expect(log.length).toBe(3);
    await ask(async () => [{ device_id: deviceId() }]);
    expect(await kind()).toBeUndefined();
  });

  test("an answer read for another device counts as unknown", async () => {
    fs.writeFileSync(ownReservationFile(), JSON.stringify({ device_id: "copied-from", reserved_for: null, read_at: 1 }));
    expect(await kind()).toBe("unknown");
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

  test("the list holds by the checkout and by the git directory", async () => {
    await reservation(null);
    expect(await kind()).toBeUndefined();
    hold();
    expect(await kind()).toBe("held");
    unhold();
    fs.writeFileSync(treePolicyFile(), JSON.stringify({ hold: { paths: [path.join(machine, ".git")] } }));
    expect(await kind(path.join(dir, "elsewhere"), path.join(machine, ".git"))).toBe("held");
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

/** This machine's git, with a line of shell before each fetch, and the calls that fetch noted. */
async function withGit<T>(run: () => Promise<T>, before = ":", after = ":"): Promise<{ out: T; fetches: string[] }> {
  const bin = fs.mkdtempSync(path.join(dir, "bin-"));
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf-8" }).trim();
  const calls = path.join(bin, "calls");
  fs.writeFileSync(calls, "");
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase " $* " in *" fetch "*) echo "$*" >> "${calls}"; ${before}; "${real}" "$@"; c=$?; ${after}; exit $c ;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  try {
    const out = await run();
    return { out, fetches: fs.readFileSync(calls, "utf-8").split("\n").filter(Boolean) };
  } finally {
    process.env.PATH = saved;
  }
}

describe("a held machine", () => {
  test("keeps a vanished branch's name, and main still moves, by the sweep and by worktreeGc; so does the next one once the hold is gone", async () => {
    await reservation(null);
    onOrigin("gone");
    await sweep();
    hold();
    onOrigin("-gone");
    await sweep();
    expect(mainMoved()).toBe(true);
    onOrigin();
    await probeWorktree(machine, { repoKey: `k${Math.random()}` });
    expect(mainMoved()).toBe(true);
    expect(remoteNames()).toEqual(["origin/gone", "origin/main"]);
    unhold();
    onOrigin();
    await sweep();
    expect(mainMoved()).toBe(true);
    expect(remoteNames()).toEqual(["origin/gone", "origin/main"]);
  });

  test("an unread reservation fetches nothing either, and the first answer lets the next sweep fetch", async () => {
    onOrigin();
    await sweep();
    await probeWorktree(machine, { repoKey: `k${Math.random()}` });
    expect(readOwnReservation()).toEqual({ known: false });
    expect(mainMoved()).toBe(false);
    await sweep([], { refreshReservation: () => reservation(null) });
    expect(mainMoved()).toBe(true);
  });

  test("fetch.prune and remote.origin.prune in the repository do not prune, held or not", async () => {
    await reservation(null);
    onOrigin("gone");
    await sweep();
    git(machine, "config", "fetch.prune", "true");
    git(machine, "config", "remote.origin.prune", "true");
    for (const set of [hold, unhold]) {
      set();
      onOrigin(...(set === hold ? ["-gone"] : []));
      await sweep();
      await probeWorktree(machine, { repoKey: `k${Math.random()}` });
      expect(remoteNames()).toEqual(["origin/gone", "origin/main"]);
    }
  });

  test("in a hold and after it, until its names are saved, a fetch starts none of git's clean-up, and none writes a git setting", async () => {
    await reservation(null);
    // A repository whose own settings would pack its loose objects right after a fetch.
    git(machine, "config", "gc.auto", "1");
    // Newer git (CI's 2.56) repacks geometrically instead: it does not read gc.auto's number, and waits for 6700 loose objects.
    git(machine, "config", "maintenance.geometric-repack.auto", "-1");
    git(machine, "config", "gc.autoDetach", "false");
    const loose = () => Number(/^count: (\d+)/m.exec(git(machine, "count-objects", "-v"))![1]);
    // git judges the loose objects by the ones in objects/17 alone.
    const in17 = () => { try { return fs.readdirSync(path.join(machine, ".git", "objects", "17")).length; } catch { return 0; } };
    const addLoose = () => { for (let i = 0; in17() < 3; i++) execFileSync("git", ["-C", machine, "hash-object", "-w", "--stdin"], { input: `loose ${i} ${Math.random()}`, env: GIT_ENV }); };
    onOrigin("gone");
    await sweep();
    hold();
    onOrigin("-gone");
    await sweep();
    unhold();
    // A ref where the stored name's folder must go: the name cannot be saved.
    git(machine, "update-ref", "refs/codecast/gone/gone", "HEAD");
    addLoose();
    const before = loose();
    hold();
    onOrigin();
    await sweep();
    expect([mainMoved(), loose() >= before]).toEqual([true, true]);
    unhold();
    for (const go of [() => sweep(), () => probeWorktree(machine, { repoKey: `k${Math.random()}` })]) {
      onOrigin();
      await go();
      expect(mainMoved()).toBe(true);
      expect(loose()).toBeGreaterThanOrEqual(before);
    }
    // Saved, the same fetch does pack them: the check above can see a clean-up.
    git(machine, "update-ref", "-d", "refs/codecast/gone/gone");
    onOrigin();
    await sweep();
    expect(loose()).toBeLessThan(before);
    expect(gitOr(machine, "config", "--local", "--get", "maintenance.auto")).toBe("");
    expect(git(machine, "config", "--local", "--get", "gc.auto")).toBe("1");
  }, 60_000);
});

describe("a new branch where a kept name stands", () => {
  const said = (log: string[]) => log.filter((l) => l.includes("an old bookmark stands where"));
  // x/y after main, a/b before it, and x where x/y stands: git words them alike, and takes every other ref.
  for (const [kept, fresh] of [["x", "x/y"], ["a", "a/b"], ["x/y", "x"]] as const) {
    test(`${fresh} while ${kept} is kept: main moves with the git here, no error, one log line`, async () => {
      await reservation(null);
      onOrigin(kept);
      await sweep();
      onOrigin(`-${kept}`, fresh);
      const log: string[] = [];
      const s = await sweep(log);
      expect(mainMoved()).toBe(true);
      expect(s.fetch_ok).toBe(true);
      expect(s.error).toBeUndefined();
      expect(said(log)).toEqual([expect.stringContaining(`where ${fresh} would be stored`)]);
      onOrigin();
      await sweep(log);
      expect(said(log)).toHaveLength(1);
    });
  }

  test("a git that names no branch for it, as 2.51 does, reads the same: the remote is asked, never git's words", async () => {
    await reservation(null);
    onOrigin("x");
    await sweep();
    onOrigin("-x", "x/y");
    const log: string[] = [];
    const { out } = await withGit(() => sweep(log), "exec 2>/dev/null");
    expect(out.fetch_ok).toBe(true);
    expect(said(log)).toEqual([expect.stringContaining("where x/y would be stored")]);
  });

  test("a fetch that fails for another reason beside such a branch stays an error", async () => {
    await reservation(null);
    onOrigin("x");
    await sweep();
    onOrigin("-x", "x/y");
    const { out } = await withGit(() => sweep(), ":", "c=128");
    expect(out.fetch_ok).toBe(false);
  });
});

test("every fetch of the sweep and of worktreeGc says --no-prune itself", async () => {
  await reservation(null);
  onOrigin();
  const a = await withGit(() => sweep());
  onOrigin();
  const b = await withGit(() => probeWorktree(machine, { repoKey: `k${Math.random()}` }));
  for (const { fetches } of [a, b]) {
    expect(fetches.length).toBeGreaterThan(0);
    expect(fetches.filter((l) => !l.includes(" fetch --no-prune "))).toEqual([]);
  }
});
