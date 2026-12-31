import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { loadScaledMs } from "./test-helpers/machineLoad.js";
import { snapshotProcessTableAsync, type ProcRow } from "./processTable.js";
import { createTurnSnapshot } from "./treeSnapshot.js";
import { createWipSnapshot, knownValuesInPush, pushWipSnapshot, wipRef } from "./wipSnapshot.js";
import { ownReservationIs } from "./test-helpers/ownReservation.js";
import { orphanWipPushes, reapOrphanWipPushes, stopWipPushes, WipPushBackoff } from "./wipPush.js";

// Real git, real processes: a push that never ends is a property of git's own children (ct-117143).
setDefaultTimeout(90_000);

beforeEach(() => ownReservationIs(null));

const tmps: string[] = [];
const tmpdir = (name: string) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `wippush-${name}-`)));
  tmps.push(d);
  return d;
};
afterEach(() => {
  stopWipPushes();
  while (tmps.length) fs.rmSync(tmps.pop()!, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const identity = (cwd: string) => { git(cwd, "config", "user.email", "t@t.t"); git(cwd, "config", "user.name", "t"); };

/** An origin with history, a full clone that writes to it, and a blob:none clone whose old blobs were never fetched. */
function partial() {
  const dir = tmpdir("partial");
  const origin = path.join(dir, "origin.git");
  const writer = path.join(dir, "writer");
  const clone = path.join(dir, "clone");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  git(origin, "config", "uploadpack.allowFilter", "true");
  git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
  execFileSync("git", ["init", "-q", "-b", "main", writer]);
  identity(writer);
  for (const n of ["a", "b", "c"]) fs.writeFileSync(path.join(writer, n), `${n}\n`);
  git(writer, "add", ".");
  git(writer, "commit", "-qm", "base");
  fs.writeFileSync(path.join(writer, "a"), "a2\n");
  git(writer, "commit", "-qam", "second");
  git(writer, "remote", "add", "origin", `file://${origin}`);
  git(writer, "push", "-q", "origin", "main");
  execFileSync("git", ["clone", "-q", "--filter=blob:none", `file://${origin}`, clone], { stdio: "ignore" });
  identity(clone);
  // The machine's own setting on Dec 23. It made git look up every ref on origin, one fetch per ref the clone lacks.
  git(clone, "config", "push.followTags", "true");
  return { dir, origin, writer, clone };
}
const missing = (cwd: string) => git(cwd, "rev-list", "--objects", "--all", "--missing=print").split("\n").filter((l) => l.startsWith("?")).length;
const packs = (cwd: string) => fs.readdirSync(path.join(cwd, ".git/objects/pack")).filter((f) => f.endsWith(".pack")).length;
const at = (origin: string, id: string) => git(origin, "rev-parse", wipRef(id));

describe("a partial clone's snapshot push", () => {
  test("fetches nothing for the refs and blobs origin has and the clone lacks", async () => {
    const { origin, writer, clone } = partial();
    for (let i = 0; i < 4; i++) {
      const c = git(writer, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", `other ${i}`);
      git(writer, "push", "-q", "origin", `${c}:${wipRef(`other${i}`)}`);
    }
    fs.writeFileSync(path.join(clone, "b"), "edited\n");
    const snap = (await createWipSnapshot(clone))!;
    const before = packs(clone);
    // other0 already exists with a commit this clone never saw: overwriting it needs no fetch either.
    expect(await pushWipSnapshot(clone, { remote: "origin", conversationIds: ["mine", "other0"], sha: snap.sha })).toEqual({ ok: true });
    expect([at(origin, "mine"), at(origin, "other0")]).toEqual([snap.sha, snap.sha]);
    expect(packs(clone)).toBe(before);
  });

  test("lands from a clone behind origin, whose refs name nothing the clone knows", async () => {
    const { origin, writer, clone } = partial();
    fs.writeFileSync(path.join(writer, "c"), "moved on\n");
    git(writer, "commit", "-qam", "ahead");
    git(writer, "push", "-q", "origin", "main");
    fs.writeFileSync(path.join(clone, "b"), "edited\n");
    const lacked = missing(clone);
    expect(lacked).toBeGreaterThan(0);
    const snap = (await createWipSnapshot(clone))!;
    const before = packs(clone);
    expect(await pushWipSnapshot(clone, { remote: "origin", conversationIds: ["mine"], sha: snap.sha })).toEqual({ ok: true });
    expect(at(origin, "mine")).toBe(snap.sha);
    expect(git(origin, "show", `${snap.sha}:b`)).toBe("edited");
    expect(packs(clone)).toBe(before);
    expect(missing(clone)).toBe(lacked);
  });

  test("lands from a HEAD moved to a commit whose files were never checked out", async () => {
    const { origin, writer, clone } = partial();
    fs.writeFileSync(path.join(writer, "c"), "c\n".repeat(200));
    fs.writeFileSync(path.join(writer, "a"), "a3\n");
    git(writer, "commit", "-qam", "upstream");
    git(writer, "push", "-q", "origin", "main");
    git(clone, "fetch", "-q", "origin");
    git(clone, "reset", "-q", "--soft", "origin/main");
    fs.writeFileSync(path.join(clone, "b"), "edited\n");
    // The snapshot holds the old a and c; git would read upstream's, which the clone lacks, as delta bases.
    const snap = (await createTurnSnapshot(clone))!;
    const before = packs(clone);
    expect(await pushWipSnapshot(clone, { remote: "origin", conversationIds: ["mine"], sha: snap.sha })).toEqual({ ok: true });
    expect(at(origin, "mine")).toBe(snap.sha);
    expect(git(origin, "show", `${snap.sha}:c`)).toBe("c");
    expect(packs(clone)).toBe(before);
    git(origin, "fsck", "--connectivity-only");
  });

  test("is scanned for known values without fetching, and a value in a new file is still found", async () => {
    const { clone } = partial();
    fs.writeFileSync(path.join(clone, "creds"), "hunter2-value\n");
    const snap = (await createWipSnapshot(clone))!;
    const before = packs(clone);
    // Nothing excluded: the whole history is listed, blobs the clone lacks included.
    const found = await knownValuesInPush(clone, snap.sha, [], (text) => (text.includes("hunter2-value") ? ["PW"] : []));
    expect(found).toEqual([{ path: "creds", names: ["PW"] }]);
    expect(packs(clone)).toBe(before);
  });
});

/** A repo whose remote answers nothing: its transport is a shell with a child, both waiting. */
function hanging() {
  const cwd = tmpdir("hang");
  execFileSync("git", ["init", "-q", "-b", "main", cwd]);
  identity(cwd);
  fs.writeFileSync(path.join(cwd, "f"), "x\n");
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "c");
  const ssh = path.join(cwd, ".git", "hang-ssh");
  fs.writeFileSync(ssh, `#!/bin/sh\nsleep 600 &\necho "$$ $!" > ${cwd}/.git/pids.tmp && mv ${cwd}/.git/pids.tmp ${cwd}/.git/pids\nwait\n`, { mode: 0o755 });
  git(cwd, "remote", "add", "origin", "ssh://nowhere/x.git");
  git(cwd, "config", "core.sshCommand", ssh);
  git(cwd, "config", "ssh.variant", "simple");
  return { cwd, sha: git(cwd, "rev-parse", "HEAD") };
}
/** The remote's server when asked who may read it: a sign-in is needed, so the push goes ahead. */
const signInNeeded = (async () => new Response("", { status: 401 })) as unknown as typeof fetch;
/** The transport shell and its child, once the push has started them. */
async function transportPids(cwd: string): Promise<number[]> {
  const file = path.join(cwd, ".git", "pids");
  await pollUntil(() => fs.existsSync(file), "the push to reach its transport", { ms: 15_000, every: 50 });
  return fs.readFileSync(file, "utf-8").trim().split(" ").map(Number);
}
/** What still runs of `pids` and of the push in `cwd`. */
const running = async (cwd: string, pids: number[]) => (await snapshotProcessTableAsync())
  .filter((p) => !/<defunct>/.test(p.command) && (pids.includes(p.pid) || (p.command.includes(cwd) && / push /.test(p.command)))).map((p) => p.command);

describe.skipIf(process.platform === "win32")("a push that never ends", () => {
  test("is stopped at its limit with every process it started", async () => {
    const { cwd, sha } = hanging();
    const push = pushWipSnapshot(cwd, { remote: "origin", conversationIds: ["c"], sha, timeoutMs: loadScaledMs(5_000), fetchImpl: signInNeeded });
    const pids = await transportPids(cwd);
    const res = await push;
    expect(res).toMatchObject({ ok: false, cannotFinish: true });
    expect(res.permanent).toBeFalsy();
    expect(await running(cwd, pids)).toEqual([]);
    expect(git(cwd, "cat-file", "-t", sha)).toBe("commit");
  });

  test("ends with a daemon that exits", async () => {
    const { cwd, sha } = hanging();
    const push = pushWipSnapshot(cwd, { remote: "origin", conversationIds: ["c"], sha, fetchImpl: signInNeeded });
    const pids = await transportPids(cwd);
    stopWipPushes();
    expect((await push).ok).toBe(false);
    await pollUntil(async () => (await running(cwd, pids)).length === 0, "the stopped push to be gone");
  });

  test("left by a killed daemon is ended by the next one, children included", async () => {
    const { cwd, sha } = hanging();
    // A "daemon" that starts the push and is gone at once.
    const script = path.join(cwd, ".git", "daemon.ts");
    fs.writeFileSync(script, `import { pushWipSnapshot } from ${JSON.stringify(path.join(import.meta.dir, "wipSnapshot.ts"))};\nvoid pushWipSnapshot(${JSON.stringify(cwd)}, { remote: "origin", conversationIds: ["c"], sha: ${JSON.stringify(sha)}, fetchImpl: async () => new Response("", { status: 401 }) });\nawait new Promise(() => setInterval(() => {}, 1000));\n`);
    const daemon = spawn(process.execPath, [script], { stdio: "ignore" });
    const pids = await transportPids(cwd);
    // Only this test's push: the machine may hold real ones.
    const mine = (p: ProcRow) => p.command.includes(cwd);
    expect(await reapOrphanWipPushes(mine)).toBe(0); // its daemon lives: not an orphan
    const gone = new Promise((r) => daemon.once("exit", r));
    daemon.kill("SIGKILL");
    await gone;
    expect((await running(cwd, pids)).length).toBeGreaterThan(0);
    expect(await reapOrphanWipPushes(mine)).toBe(1);
    expect(await running(cwd, pids)).toEqual([]);
  });
});

test("only an orphaned snapshot push of this user counts, by its own command line", () => {
  const sha = "a".repeat(40);
  const cmd = `git -C /home/u/a b push --force origin ${sha}:refs/codecast/wip/jx7`;
  const row = (pid: number, ppid: number, command: string, uid = 7): ProcRow => ({ pid, ppid, uid, pgid: pid, command });
  const procs = [
    row(1, 0, "/sbin/init", 0), row(50, 1, "/usr/lib/systemd/systemd --user"), row(60, 1, "codecast -- _daemon"),
    row(100, 1, cmd), row(101, 50, cmd), row(102, 60, cmd), row(103, 1, cmd, 8),
    row(104, 1, `git -C /x push origin ${sha}:refs/heads/main`), row(105, 1, `bash -c ${cmd}`),
  ];
  expect(orphanWipPushes(procs, 7).map((p) => p.pid)).toEqual([100, 101]);
});

test("a late older push cannot replace the newer snapshot on the ref", async () => {
  const { origin, writer } = partial();
  const old = git(writer, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "old");
  const newer = git(writer, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "newer");
  const at0 = path.join(origin, "old-arrived");
  const go = path.join(origin, "go");
  fs.writeFileSync(path.join(origin, "hooks/pre-receive"), `#!/bin/sh\nread a b c\n[ "$b" = ${old} ] || exit 0\n: > ${at0}\nwhile [ ! -e ${go} ]; do sleep 0.1; done\n`, { mode: 0o755 });
  const late = pushWipSnapshot(writer, { remote: "origin", conversationIds: ["c"], sha: old });
  await pollUntil(() => fs.existsSync(at0), "the older push to arrive", { ms: 15_000 });
  expect((await pushWipSnapshot(writer, { remote: "origin", conversationIds: ["c"], sha: newer })).ok).toBe(true);
  fs.writeFileSync(go, "");
  expect((await late).ok).toBe(false);
  expect(at(origin, "c")).toBe(newer);
});

test("a checkout whose push cannot finish waits longer each time, and a landed push clears it", () => {
  const MIN = 60_000;
  const b = new WipPushBackoff();
  expect(b.parked("/x", 0)).toBe(false);
  expect(b.fail("/x", 0)).toBe(30 * MIN);
  expect([b.parked("/x", 5 * MIN), b.parked("/y", 5 * MIN), b.parked("/x", 30 * MIN)]).toEqual([true, false, false]);
  expect(b.fail("/x", 30 * MIN)).toBe(60 * MIN);
  for (let i = 0; i < 10; i++) b.fail("/x", 0);
  expect(b.fail("/x", 0)).toBe(6 * 60 * MIN);
  b.clear("/x");
  expect(b.parked("/x", 1)).toBe(false);
  expect(b.fail("/x", 0)).toBe(30 * MIN);
});
