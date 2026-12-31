/**
 * The first prune after a hold: the names origin dropped while the machine kept them are stored under
 * refs/codecast/gone before git removes them, and their commits stay on this machine, unpushed. Throwaway repositories,
 * an origin reached over ext:: so it counts as a real remote. No fetch may prune now (gitFetch.ts `pruning`), so these
 * allow it, and the last group shows what goes on while it is off.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";
import { resetGitPlaneState, sweepGitPlane, type GitPlaneDeps } from "./gitPlane.js";
import { fetchRemote, pruning } from "./gitFetch.js";
import { probeWorktree } from "./worktreeGc.js";
import { deviceId } from "./remote/device.js";
import { buildRepoMirror } from "./repoMirror.js";
import { judgeTree } from "./workspace/destroyGuard.js";
import { moveCloneKeepReason } from "./hostDiskSweep.js";
import { LANDED_REF } from "./remote/session-move.js";
import { GONE_REFS, planPrune, resetGoneNamesState } from "./workspace/goneNames.js";
import { holdSeenFile, lastHoldSeen, noteHoldSeen, noteHoldsListed, readOwnReservation, refreshOwnReservation, resetOwnReservationState, RESERVATION_READ_EVERY_MS } from "./workspace/ownReservation.js";
import { treePolicyFile } from "./workspace/treePolicy.js";
import { heldTrashTick } from "./workspace/heldTrash.js";

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", LC_ALL: "C" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] }).trim();
const gitOr = (cwd: string, ...args: string[]) => { try { return git(cwd, ...args); } catch { return ""; } };

let dir: string, state: IsolatedCodecastDir, origin: string, work: string;
let clock = Date.now();
beforeEach(() => {
  pruning.allowed = true;
  state = isolateCodecastDir();
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gitplane-gone-")));
  resetGitPlaneState();
  resetOwnReservationState();
  resetGoneNamesState();
  origin = path.join(dir, "origin.git");
  work = path.join(dir, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env: GIT_ENV });
  execFileSync("git", ["init", "-q", "-b", "main", work], { env: GIT_ENV });
  git(work, "commit", "--allow-empty", "-q", "-m", "a");
  git(work, "remote", "add", "origin", origin);
  git(work, "push", "-q", "origin", "main");
  clock += 2 * RESERVATION_READ_EVERY_MS;
});
afterEach(() => {
  pruning.allowed = false;
  fs.rmSync(dir, { recursive: true, force: true });
  state.restore();
});

/** A machine's clone of origin, reached over ext:: like a real remote. */
function machine(name = "machine"): string {
  const m = path.join(dir, name);
  execFileSync("git", ["clone", "-q", origin, m], { env: GIT_ENV });
  git(m, "remote", "set-url", "origin", `ext::git %s ${origin}`);
  git(m, "config", "protocol.ext.allow", "always");
  return m;
}
/** A branch with a commit of its own on origin; returns that commit. */
function branch(name: string): string {
  git(work, "checkout", "-q", "-B", `w-${name.replace(/\//g, "-")}`, "main");
  // Content of its own: a commit whose tree main already has counts as pushed.
  fs.writeFileSync(path.join(work, `${name.replace(/\//g, "-")}.txt`), `${name}\n`);
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", `only on ${name}`);
  const sha = git(work, "rev-parse", "HEAD");
  git(work, "push", "-q", "origin", `HEAD:refs/heads/${name}`);
  git(work, "checkout", "-q", "main");
  return sha;
}
const drop = (name: string) => git(work, "push", "-q", "origin", `:refs/heads/${name}`);
const moveMain = () => { git(work, "commit", "--allow-empty", "-q", "-m", "n"); git(work, "push", "-q", "origin", "main"); };
const remoteNames = (m: string) => git(m, "for-each-ref", "--format=%(refname:short)", "refs/remotes/origin/").split("\n").filter((n) => n && n !== "origin/HEAD" && n !== "origin").sort();
const gone = (m: string) => git(m, "for-each-ref", "--format=%(refname) %(objectname)", GONE_REFS).split("\n").filter(Boolean).sort();
const stamp = (m: string) => fs.existsSync(path.join(m, ".git", "codecast", "gone-saved.json"));
const mainMoved = (m: string) => git(m, "rev-parse", "refs/remotes/origin/main") === git(origin, "rev-parse", "main");

const notReserved = () => refreshOwnReservation({ log: () => {}, rows: async () => [{ device_id: deviceId(), reserved_for: null }], now: (clock += RESERVATION_READ_EVERY_MS) });
const hold = () => fs.writeFileSync(treePolicyFile(), JSON.stringify({ hold: { host: "records are being kept" } }));
const unhold = () => fs.writeFileSync(treePolicyFile(), JSON.stringify({ archive: { on: false, idle_days: 3 }, hold: { host: false, paths: [] } }));
const deps = (log: string[] = []): GitPlaneDeps => ({ resolveCanonical: async () => undefined, onRemoteUsable: () => {}, log: (l) => log.push(l), refreshReservation: async () => {}, fetchWaitMs: 60_000 });
const sweep = async (roots: string[], log: string[] = []) => sweepGitPlane(roots.map((root) => ({ root, conversationIds: ["c"] })), deps(log), (clock += 11 * 60_000));

/** A machine that fetched `feat`, was held while origin deleted it, and has the hold lifted. */
async function heldThrough(m: string, name = "feat"): Promise<string> {
  const sha = branch(name);
  await sweep([m]);
  hold();
  drop(name);
  await sweep([m]);
  expect(remoteNames(m)).toContain(`origin/${name}`);
  unhold();
  return sha;
}

describe("a machine never held", () => {
  test("prunes as before and asks origin nothing more", async () => {
    await notReserved();
    const m = machine();
    branch("feat");
    await sweep([m]);
    drop("feat");
    await sweep([m]);
    expect(remoteNames(m)).toEqual(["origin/main"]);
    expect(gone(m)).toEqual([]);
    expect(fs.existsSync(holdSeenFile())).toBe(false);
    let asked = 0;
    expect((await planPrune(m, path.join(m, ".git"), { log: () => {}, branches: async () => { asked++; return new Set(); } })).prune).toBe(true);
    expect(asked).toBe(0);
  });
});

describe("the first prune after a hold", () => {
  beforeEach(() => notReserved());

  test("stores the deleted branch's name first; its commit survives git's clean-up and stays unpushed", async () => {
    const m = machine();
    const sha = await heldThrough(m);
    moveMain();
    await sweep([m]);
    expect(mainMoved(m)).toBe(true);
    expect(remoteNames(m)).toEqual(["origin/main"]);
    expect(gone(m)).toEqual([`${GONE_REFS}feat/${sha.slice(0, 12)} ${sha}`]);
    expect(stamp(m)).toBe(true);
    git(m, "reflog", "expire", "--expire=now", "--all");
    git(m, "gc", "--prune=now", "--quiet");
    expect(git(m, "cat-file", "-t", sha)).toBe("commit");
    // destroyGuard and hostDiskSweep still count it as on no remote.
    const wt = path.join(dir, "wt");
    git(m, "worktree", "add", "-q", "--detach", wt, sha);
    const judged = await judgeTree(m, wt, { fetch: async () => null, processes: async () => [] });
    expect(judged.holds.map((h) => h.kind)).toContain("unpushed");
    git(m, "branch", "-q", "here", sha);
    git(m, "update-ref", LANDED_REF, git(m, "rev-parse", "refs/remotes/origin/main"));
    expect(await moveCloneKeepReason(m)).toBe("commits made on this host");
  });

  test("the names are never pushed: not by a plain push, --all, --tags or the repository rows", async () => {
    const m = machine();
    await heldThrough(m);
    await sweep([m]);
    expect(gone(m)).toHaveLength(1);
    git(m, "push", "-q", "origin", "--all");
    git(m, "push", "-q", "origin", "--tags");
    git(m, "push", "-q", "--no-follow-tags", "origin", "HEAD:refs/heads/main");
    expect(gitOr(origin, "for-each-ref", "refs/codecast/")).toBe("");
    expect(JSON.stringify(await buildRepoMirror(m))).not.toContain("codecast/gone");
  });

  test("x and x/y do not get in each other's way, and a second hold after a clean prune saves again", async () => {
    const m = machine();
    const x = await heldThrough(m, "x");
    await sweep([m]);
    const y = branch("x/y");
    await sweep([m]);
    expect(remoteNames(m)).toEqual(["origin/main", "origin/x/y"]);
    hold();
    drop("x/y");
    await sweep([m]);
    unhold();
    await sweep([m]);
    expect(gone(m)).toEqual([`${GONE_REFS}x/${x.slice(0, 12)} ${x}`, `${GONE_REFS}x/y/${y.slice(0, 12)} ${y}`]);
    expect(remoteNames(m)).toEqual(["origin/main"]);
  });

  test("a repository nobody used during the hold saves before its first prune", async () => {
    const m = machine();
    const other = machine("other");
    const sha = branch("feat");
    await sweep([m, other]);
    hold();
    drop("feat");
    await sweep([other]);
    unhold();
    await sweep([m]);
    expect(gone(m)).toEqual([`${GONE_REFS}feat/${sha.slice(0, 12)} ${sha}`]);
    expect(remoteNames(m)).toEqual(["origin/main"]);
  });

  test("a name that cannot be stored: no prune, no stamp, one log line, main still moves; two repositories go their own ways", async () => {
    const m = machine();
    const other = machine("other");
    branch("feat");
    await sweep([m, other]);
    hold();
    drop("feat");
    await sweep([m, other]);
    unhold();
    // A ref where the stored name's folder must go.
    git(m, "update-ref", `${GONE_REFS}feat`, git(m, "rev-parse", "HEAD"));
    moveMain();
    const log: string[] = [];
    await sweep([m, other], log);
    moveMain();
    await sweep([m, other], log);
    expect(mainMoved(m)).toBe(true);
    expect(remoteNames(m)).toEqual(["origin/feat", "origin/main"]);
    expect(stamp(m)).toBe(false);
    expect(log.filter((l) => l.includes("not saved"))).toHaveLength(1);
    expect(remoteNames(other)).toEqual(["origin/main"]);
    expect(stamp(other)).toBe(true);
  });

  test("origin that does not answer the question: no prune, no stamp, one log line, the next try asks again", async () => {
    const m = machine();
    await heldThrough(m);
    const log: string[] = [];
    let asked = 0;
    const plan = await planPrune(m, path.join(m, ".git"), { log: (l) => log.push(l), branches: async () => { asked++; return null; } });
    expect(plan.prune).toBe(false);
    await planPrune(m, path.join(m, ".git"), { log: (l) => log.push(l), branches: async () => { asked++; return null; } });
    expect([asked, log.length, stamp(m)]).toEqual([2, 1, false]);
    expect(remoteNames(m)).toEqual(["origin/feat", "origin/main"]);
  });

  test("a worktree and its main checkout share one stamp", async () => {
    const m = machine();
    await heldThrough(m);
    const wt = path.join(dir, "wt");
    git(m, "worktree", "add", "-q", "--detach", wt);
    await sweep([wt]);
    expect(stamp(m)).toBe(true);
    let asked = 0;
    expect((await planPrune(m, path.join(m, ".git"), { log: () => {}, branches: async () => { asked++; return new Set(); } })).prune).toBe(true);
    expect(asked).toBe(0);
  });

  test("a stamp equal to the last hold, or in the future, counts as older", async () => {
    const m = machine();
    await heldThrough(m);
    const common = path.join(m, ".git");
    const last = lastHoldSeen(m, common) as number;
    let asked = 0;
    const branches = async () => { asked++; return new Set(["main"]); };
    for (const at of [last, Date.now() + 3_600_000]) {
      fs.mkdirSync(path.join(common, "codecast"), { recursive: true });
      fs.writeFileSync(path.join(common, "codecast", "gone-saved.json"), JSON.stringify({ at }));
      await planPrune(m, common, { log: () => {}, branches });
    }
    expect(asked).toBe(2);
  });

  test("a branch that vanishes between origin's answer and the prune is stored after it", async () => {
    const m = machine();
    const sha = branch("late");
    await sweep([m]);
    noteHoldSeen("held", path.join(m, ".git"));
    // Origin still had it when asked, and drops it before the fetch.
    const plan = await planPrune(m, path.join(m, ".git"), { log: () => {}, branches: async () => new Set(["main", "late"]) });
    expect(gone(m)).toEqual([]);
    drop("late");
    git(m, "fetch", "-q", "--prune", "origin");
    await plan.after();
    expect(gone(m)).toEqual([`${GONE_REFS}late/${sha.slice(0, 12)} ${sha}`]);
  });

  test("worktreeGc's fetch does not prune before the names are saved", async () => {
    const m = machine();
    await heldThrough(m);
    moveMain();
    await probeWorktree(m, { repoKey: `k${Math.random()}` });
    expect(mainMoved(m)).toBe(true);
    expect(remoteNames(m)).toEqual(["origin/feat", "origin/main"]);
  });

  test("a hold on one repository is recorded for it alone; a record that cannot be read means no prune", async () => {
    const m = machine();
    const other = machine("other");
    fs.writeFileSync(treePolicyFile(), JSON.stringify({ hold: { paths: [m] } }));
    await sweep([m, other]);
    expect(lastHoldSeen(m, path.join(m, ".git"))).toEqual(expect.any(Number));
    expect(lastHoldSeen(other, path.join(other, ".git"))).toBeNull();
    fs.writeFileSync(holdSeenFile(), "{ not json");
    expect(lastHoldSeen(other, path.join(other, ".git"))).toBe("unreadable");
    expect((await planPrune(other, path.join(other, ".git"), { log: () => {} })).prune).toBe(false);
  });
});

describe("a hold no sweep saw", () => {
  /** The daemon's held-trash pass, which runs every minute, sessions or none. */
  const pass = (refreshReservation = async () => {}) => heldTrashTick(() => {}, { refreshReservation })();

  for (const [what, setHold] of [
    ["the host held", () => hold()],
    ["the repository held by path", (m: string) => fs.writeFileSync(treePolicyFile(), JSON.stringify({ hold: { paths: [m] } }))],
    ["a folder above the repository held", () => fs.writeFileSync(treePolicyFile(), JSON.stringify({ hold: { paths: [dir] } }))],
  ] as const) {
    test(`${what}, no repository swept meanwhile: the first sweep after it saves before it prunes`, async () => {
      await notReserved();
      const m = machine();
      const sha = branch("feat");
      await sweep([m]);
      setHold(m);
      await pass();
      drop("feat");
      unhold();
      await sweep([m]);
      expect(gone(m)).toEqual([`${GONE_REFS}feat/${sha.slice(0, 12)} ${sha}`]);
      expect(remoteNames(m)).toEqual(["origin/main"]);
    });
  }

  test("a machine kept for its records, no repository swept meanwhile: the first sweep after it saves before it prunes", async () => {
    await notReserved();
    const m = machine();
    const sha = branch("feat");
    await sweep([m]);
    const records = () => refreshOwnReservation({ log: () => {}, rows: async () => [{ device_id: deviceId(), reserved_for: "records, until further notice" }], now: (clock += RESERVATION_READ_EVERY_MS) });
    await pass(records);
    drop("feat");
    await notReserved();
    await sweep([m]);
    expect(gone(m)).toEqual([`${GONE_REFS}feat/${sha.slice(0, 12)} ${sha}`]);
  });

  test("an unknown reservation records nothing, and never held the pass writes no file", async () => {
    await pass();
    expect(fs.existsSync(holdSeenFile())).toBe(false);
  });
});

test("a pruning fetch that removes a late name and then fails still stores it", async () => {
  await notReserved();
  const m = machine();
  const sha = branch("late");
  await sweep([m]);
  noteHoldSeen("held", path.join(m, ".git"));
  // A git whose ls-remote still sees the branch, after which it goes on origin, and whose fetch fails once it has pruned.
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf-8" }).trim();
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
case " $* " in
  *" ls-remote "*) "${real}" "$@"; c=$?; "${real}" -C "${work}" push -q origin :refs/heads/late; exit $c ;;
  *" fetch "*) "${real}" "$@"; exit 1 ;;
esac
exec "${real}" "$@"
`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  try {
    const [s] = await sweep([m]);
    expect(s!.fetch_ok).toBe(false);
  } finally {
    process.env.PATH = before;
  }
  expect(remoteNames(m)).toEqual(["origin/main"]);
  expect(gone(m)).toEqual([`${GONE_REFS}late/${sha.slice(0, 12)} ${sha}`]);
});

test("a name that cannot be stored after the prune is said with its full commit", async () => {
  await notReserved();
  const m = machine();
  const sha = branch("late");
  await sweep([m]);
  noteHoldSeen("held", path.join(m, ".git"));
  const log: string[] = [];
  const plan = await planPrune(m, path.join(m, ".git"), { log: (l) => log.push(l), branches: async () => new Set(["main", "late"]) });
  drop("late");
  git(m, "fetch", "-q", "--prune", "origin");
  // A ref where the stored name's folder must go.
  git(m, "update-ref", `${GONE_REFS}late`, git(m, "rev-parse", "HEAD"));
  await plan.after();
  expect(log.filter((l) => l.includes(sha))).toHaveLength(1);
});

describe("the record of holds with two writers", () => {
  test("a hold a sweep records while the pass asks git is still there afterwards, and no time goes down", async () => {
    const m = machine();
    const other = machine("other");
    fs.writeFileSync(treePolicyFile(), JSON.stringify({ hold: { paths: [m] } }));
    // A git that takes its time over the question the pass asks of each held path.
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf-8" }).trim();
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase " $* " in *" --git-common-dir"*) sleep 1 ;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
    const before = process.env.PATH;
    process.env.PATH = `${bin}:${before}`;
    const later = Date.now() + 3_600_000;
    noteHoldSeen("held", path.join(m, ".git"), later);
    try {
      const pass = noteHoldsListed({ log: () => {}, refreshReservation: async () => {} });
      await new Promise((r) => setTimeout(r, 400));
      noteHoldSeen("held", path.join(other, ".git"));
      await pass;
    } finally {
      process.env.PATH = before;
    }
    expect(lastHoldSeen(other, path.join(other, ".git"))).toEqual(expect.any(Number));
    expect(lastHoldSeen(m, path.join(m, ".git"))).toBe(later);
  });

  test("a record that cannot be written is said once, until it works again", async () => {
    hold();
    const log: string[] = [];
    const root = path.dirname(holdSeenFile());
    fs.chmodSync(root, 0o500);
    try {
      await noteHoldsListed({ log: (l) => log.push(l), refreshReservation: async () => {} });
      await noteHoldsListed({ log: (l) => log.push(l), refreshReservation: async () => {} });
    } finally {
      fs.chmodSync(root, 0o700);
    }
    expect(log).toHaveLength(1);
    await noteHoldsListed({ log: (l) => log.push(l), refreshReservation: async () => {} });
    expect(fs.existsSync(holdSeenFile())).toBe(true);
    fs.chmodSync(root, 0o500);
    try {
      await noteHoldsListed({ log: (l) => log.push(l), refreshReservation: async () => {} });
    } finally {
      fs.chmodSync(root, 0o700);
    }
    expect(log).toHaveLength(2);
  });
});

test("two callers at once share one question, and the second goes on only with its answer", async () => {
  let asked = 0;
  let answer = () => {};
  const rows = () => { asked++; return new Promise<Array<{ device_id: string; reserved_for: string | null }>>((r) => { answer = () => r([{ device_id: deviceId(), reserved_for: "records, until further notice" }]); }); };
  const now = (clock += 10 * RESERVATION_READ_EVERY_MS);
  const first = refreshOwnReservation({ log: () => {}, rows, now });
  let seenBySecond: unknown = "not yet";
  const second = refreshOwnReservation({ log: () => {}, rows, now: now + 1 }).then(() => { seenBySecond = readOwnReservation(); });
  await new Promise((r) => setTimeout(r, 50));
  expect(seenBySecond).toBe("not yet");
  answer();
  await Promise.all([first, second]);
  expect(asked).toBe(1);
  expect(seenBySecond).toMatchObject({ known: true, reservedFor: "records, until further notice" });
});

describe("while no fetch may prune", () => {
  beforeEach(async () => { pruning.allowed = false; await notReserved(); });

  test("a caller that asks to prune does not, and the names of a hold are saved all the same", async () => {
    const m = machine();
    const sha = await heldThrough(m);
    await sweep([m]);
    expect(gone(m)).toEqual([`${GONE_REFS}feat/${sha.slice(0, 12)} ${sha}`]);
    expect(stamp(m)).toBe(true);
    expect(await fetchRemote(m, ["origin", "--quiet"], { prune: true })).toMatchObject({ ok: true });
    expect(remoteNames(m)).toEqual(["origin/feat", "origin/main"]);
  });

  test("the first prune afterwards saves first, on a machine never held too, and the next one is an ordinary one", async () => {
    const m = machine();
    const sha = branch("feat");
    await sweep([m]);
    drop("feat");
    await sweep([m]);
    expect(remoteNames(m)).toEqual(["origin/feat", "origin/main"]);
    expect(fs.existsSync(holdSeenFile())).toBe(false);
    pruning.allowed = true;
    await Bun.sleep(5); // the note is of this very moment, and a save must be later
    await sweep([m]);
    expect(gone(m)).toEqual([`${GONE_REFS}feat/${sha.slice(0, 12)} ${sha}`]);
    expect(remoteNames(m)).toEqual(["origin/main"]);
    branch("later");
    await sweep([m]);
    drop("later");
    await sweep([m]);
    expect(remoteNames(m)).toEqual(["origin/main"]);
    expect(gone(m)).toHaveLength(1);
  });

  test("a note of it that cannot be read means the names are saved again", async () => {
    const m = machine();
    fs.mkdirSync(path.join(m, ".git", "codecast"), { recursive: true });
    fs.writeFileSync(path.join(m, ".git", "codecast", "gone-kept.json"), "{ not json");
    pruning.allowed = true;
    let asked = 0;
    const plan = await planPrune(m, path.join(m, ".git"), { log: () => {}, branches: async () => { asked++; return new Set(["main"]); } });
    expect([asked, plan.prune]).toEqual([1, true]);
  });

  test("a hold set while origin is asked stores nothing", async () => {
    const m = machine();
    await heldThrough(m);
    const plan = await planPrune(m, path.join(m, ".git"), { log: () => {}, stop: async () => "held", branches: async () => new Set(["main"]) });
    expect([plan.saved, plan.prune, gone(m), stamp(m)]).toEqual([false, false, [], false]);
  });
});
