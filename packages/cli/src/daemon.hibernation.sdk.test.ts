// `cast hibernate` on a session the Claude SDK backend hosts (`cast _claude-sdk-host`).
// Such a session has no tmux pane: the park stops its host and keeps the
// conversation's binding, records the park as a pane park does, and a send or
// `cast wake` starts a host that resumes the transcript. Real host processes run
// the real SDK against the replaying fake claude (claudeSdk/testing/fakeClaude.ts).

import { afterEach, expect, test } from "bun:test";
import { deviceId } from "./remote/device.js";
import { LoopTransfers } from "./loopTransfer.js";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  clearHibernationPark, flushHibernationStamps, hibernateSessionNow, noteSdkResume, publishHookStatus, resetHibernationRefusalsForTests,
  parkLimitedHosts, restartForAccountSwitch, runHibernationPass, sdkHostStopped, sessionParkStateForTests, setClaudeSdkBackendForTests, setSyncServiceForTests,
  type HibernationPassIo,
} from "./daemon.js";
import { DEFAULT_SDK_IDLE_PARK_MS, HIBERNATE_RESUME_GRACE_MS, expectHibernationExit, hibernationPolicyFor, sdkHostedSessions } from "./hibernation.js";
import { descendantRows, snapshotProcessTableAsync } from "./processTable.js";
import { ClaudeSdkBackend, type ClaudeSdkBackendDeps } from "./claudeSdk/backend.js";
import { hostProcessAlive, readHostState } from "./claudeSdk/client.js";
import { fakeWorld, until, type FakeWorld } from "./claudeSdk/testing/harness.js";
import type { SyncService } from "./syncService.js";

const T = 600_000;
const castArgv = [process.execPath, path.join(import.meta.dir, "main.ts")];
const life = { status: "active", source: "lifecycle" as const, hideStateKnown: true, inboxPinnedAt: null, hasPendingMessages: false, loopState: null };
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function fixture(world: FakeWorld) {
  const conv = "conv-sdk-park-" + world.spec().sessionId;
  const sessionId = world.spec().sessionId;
  const writes: Array<{ status: unknown; hibernatedAt: unknown }> = [];
  const completed: string[] = [];
  const sync = {
    updateSessionAgentStatus: async (...args: unknown[]) => { writes.push({ status: args[1], hibernatedAt: args[6] }); return true; },
    markSessionCompleted: async (id: string) => { completed.push(id); },
    cancelPermissionRequest: async () => true,
    resetInjectedMessages: async () => {},
  } as unknown as SyncService;
  const turnsEnded: number[] = [];
  // The daemon's own handlers where the test can reach them: the host's
  // activity goes where a hook post goes, a gone host through sdkHostStopped,
  // and a resumed host clears the park as bindSdkSession does.
  const deps: ClaudeSdkBackendDeps = {
    log: (l) => { if (process.env.DEBUG_SDK) console.log(`[dbg] ${l}`); },
    castArgv: () => castArgv,
    shellPrefix: () => "",
    activity: (c, s, a) => {
      if (a.turnCompletedAt) turnsEnded.push(a.turnCompletedAt);
      publishHookStatus(sync, c, s, { status: a.status, ts: a.ts }, true);
    },
    permission: async () => null,
    turnError: () => {},
    stopped: (c, s, why, cards) => sdkHostStopped(sync, c, s, why, cards),
    tooOld: () => {},
    sessionChanged: () => {},
    // The daemon's resumed hook: the resume is stamped, then the bind clears the park.
    resumed: (c, s) => { noteSdkResume(s); clearHibernationPark(s, c); },
    transcriptHas: async () => false,
    mayResume: async () => true,
    resumeAccount: async (_c, saved) => ({ account: saved }),
    resumeModelEffort: () => ({ model: [], effort: [] }),
    resumeCwd: async (_c, _s, cwd) => ({ cwd }),
    transcriptExists: () => true,
    placeTranscript: async () => {},
  };
  const backend = new ClaudeSdkBackend(deps, world.hostDir, { noLaunchd: true });
  setClaudeSdkBackendForTests(backend);
  setSyncServiceForTests(sync);
  // A finished, quiet transcript: nothing running inside Claude's process.
  const transcript = path.join(world.dir, `${sessionId}.jsonl`);
  fs.writeFileSync(transcript, `${JSON.stringify({ type: "user", sessionId, timestamp: new Date(Date.now() - 3_600_000).toISOString(), message: { role: "user", content: "hi" } })}\n`);
  const io: Partial<HibernationPassIo> = {
    tmuxSessions: async () => new Map(),
    awakeIdleMs: () => 13 * 3_600_000,
    subagentActiveAgoMs: () => Infinity,
    conversationIds: () => ({ [sessionId]: conv }),
    askSidecarMtimeMs: async () => null,
    lifecycle: async () => life,
    canReapPidTree: () => true,
    deliveryActive: () => false,
    sdkTranscript: () => transcript,
  };
  cleanups.push(async () => {
    for (const c of backend.conversations()) await backend.stop(c, { forget: true });
    setClaudeSdkBackendForTests(null);
    setSyncServiceForTests(null);
    clearHibernationPark(sessionId, conv);
    await flushHibernationStamps();
    world.cleanup();
  });
  const hostPid = () => readHostState(sessionId, world.hostDir)?.pid;
  // The host by its pid and its own spec file, so a reused pid never reads as the host.
  const hostAlive = (pid: number | undefined) => hostProcessAlive(pid, sessionId, world.hostDir);
  return { conv, sessionId, backend, io, transcript, writes, completed, turnsEnded, hostPid, hostAlive, hibernate: () => hibernateSessionNow(sessionId, undefined, io) };
}

async function idleAfterTurn(f: ReturnType<typeof fixture>, n: number) {
  await until(() => f.turnsEnded.length >= n, 240_000, `turn ${n} end`);
  await until(() => {
    const host = f.backend.hostSnapshot(f.conv);
    return sessionParkStateForTests(f.sessionId).status === "idle" && host?.status === "idle" && !host.pending.length;
  }, 30_000, "host idle after turn");
}

test("cast hibernate parks an SDK-hosted session, and a send and cast wake each bring it back", async () => {
  const world = fakeWorld(["text", "text", "text"]);
  const f = fixture(world);
  await f.backend.start(f.conv, world.spec({ conversationId: f.conv }));
  await f.backend.deliver(f.conv, "m1", "Reply with exactly the word pong and nothing else.");
  await idleAfterTurn(f, 1);
  const firstHost = f.hostPid();
  expect(firstHost).toBeNumber();
  expect(await f.hostAlive(firstHost)).toBe(true);

  // Park: the host and its claude are stopped, the binding stays, the park is recorded.
  expect(await f.hibernate()).toEqual({ result: "hibernated" });
  expect(await f.hostAlive(firstHost)).toBe(false);
  expect(f.backend.isRunning(f.conv)).toBe(false);
  expect(f.backend.owns(f.conv)).toBe(true);
  expect(sessionParkStateForTests(f.sessionId)).toMatchObject({ parked: true, beating: true, status: "hibernated" });
  await flushHibernationStamps();
  expect(f.writes.at(-1)).toMatchObject({ status: "hibernated" });
  expect(typeof f.writes.at(-1)!.hibernatedAt).toBe("number");
  // The host's exit is the park's: never reported as a stop, never completes the session.
  expect(f.writes.map((w) => w.status)).not.toContain("stopped");
  expect(f.completed).toEqual([]);
  expect(await f.hibernate()).toEqual({ result: "already_parked" });

  // A send wakes it: a new host resumes the transcript and the park is cleared.
  await f.backend.deliver(f.conv, "m2", "Reply with exactly the word pong and nothing else.");
  await idleAfterTurn(f, 2);
  expect(world.fakeLog().filter((l) => l.startsWith("spawn ")).at(-1)).toContain("--resume=");
  expect(sessionParkStateForTests(f.sessionId).parked).toBe(false);
  await flushHibernationStamps();
  expect(f.writes.some((w) => w.hibernatedAt === null)).toBe(true);

  // Just resumed, it is refused as a pane is; past the resume grace it parks again,
  // and `cast wake` (resume_session: ensure, user initiated) brings it back.
  expect(await f.hibernate()).toEqual({ result: "skipped_recently-resumed", error: "not parked: recently-resumed" });
  expect(await hibernateSessionNow(f.sessionId, undefined, { ...f.io, now: () => Date.now() + HIBERNATE_RESUME_GRACE_MS })).toEqual({ result: "hibernated" });
  expect(f.backend.isRunning(f.conv)).toBe(false);
  expect(await f.backend.ensure(f.conv, { userInitiated: true })).not.toBeNull();
  expect(f.backend.isRunning(f.conv)).toBe(true);
  expect(sessionParkStateForTests(f.sessionId).parked).toBe(false);
  expect(world.fakeLog().filter((l) => l.startsWith("spawn ")).length).toBe(3);
}, T);

test("an SDK-hosted session mid-turn is refused, and its host keeps running", async () => {
  const world = fakeWorld(["text"]);
  const f = fixture(world);
  await f.backend.start(f.conv, world.spec({ conversationId: f.conv }));
  await f.backend.deliver(f.conv, "m1", "Reply with exactly the word pong and nothing else.");
  await idleAfterTurn(f, 1);
  // The same refusals as a pane park: here, a message on its way in.
  const outcome = await hibernateSessionNow(f.sessionId, undefined, { ...f.io, deliveryActive: () => true });
  expect(outcome.result).toBe("skipped_in-flight-messages");
  expect(f.backend.isRunning(f.conv)).toBe(true);
  expect(await f.hostAlive(f.hostPid())).toBe(true);
  expect(sessionParkStateForTests(f.sessionId).parked).toBe(false);
}, T);

// ct-114263: nothing but `cast hibernate` ever stopped an SDK host, so every
// finished session kept its host, its claude and its MCP servers for good. The
// idle pass parks them itself now, under the shipping knobs.
test("the idle pass parks an SDK-hosted session silent past the SDK bar, its whole process tree with it", async () => {
  resetHibernationRefusalsForTests();
  const world = fakeWorld(["text", "text"]);
  const f = fixture(world);
  await f.backend.start(f.conv, world.spec({ conversationId: f.conv }));
  await f.backend.deliver(f.conv, "m1", "Reply with exactly the word pong and nothing else.");
  await idleAfterTurn(f, 1);
  // The shipping knobs: no cap, no idle bar, no strain. Only the SDK bar parks.
  const pass = (silentMs: number, over: Partial<HibernationPassIo> = {}) => runHibernationPass({
    ...f.io, policy: () => hibernationPolicyFor({}, null, Date.now()), transcriptIdleMs: async () => silentMs, ...over,
  });

  expect(await pass(DEFAULT_SDK_IDLE_PARK_MS - 60_000)).toBe(0);
  expect(f.backend.isRunning(f.conv)).toBe(true);
  // A message on its way in holds it however long it has been silent.
  expect(await pass(86_400_000, { deliveryActive: () => true })).toBe(0);
  expect(f.backend.isRunning(f.conv)).toBe(true);
  resetHibernationRefusalsForTests();

  // The server still reports no loop. The host has already armed one.
  const timer = (id: string, input: object) => fs.appendFileSync(f.transcript, JSON.stringify({
    type: "assistant", sessionId: f.sessionId, timestamp: new Date().toISOString(),
    message: { content: [{ type: "tool_use", id, name: "ScheduleWakeup", input }] },
  }) + "\n");
  timer("arm", { delaySeconds: 3600 });
  expect(await pass(DEFAULT_SDK_IDLE_PARK_MS)).toBe(0);
  expect(await f.hostAlive(f.hostPid())).toBe(true);
  resetHibernationRefusalsForTests();
  timer("stop", { stop: true });
  fs.appendFileSync(f.transcript, JSON.stringify({
    type: "user", sessionId: f.sessionId,
    message: { content: [{ type: "tool_result", tool_use_id: "stop", content: "stopped" }] },
  }) + "\n");

  const host = f.hostPid()!;
  const tree = descendantRows(await snapshotProcessTableAsync(), host);
  expect(tree.length).toBeGreaterThan(0); // the claude under it, at least
  expect(await pass(DEFAULT_SDK_IDLE_PARK_MS)).toBe(1);
  expect(await f.hostAlive(host)).toBe(false);
  const live = new Set((await snapshotProcessTableAsync()).map((r) => `${r.pid} ${r.startedAt}`));
  expect(tree.filter((r) => live.has(`${r.pid} ${r.startedAt}`))).toEqual([]);
  expect(f.backend.owns(f.conv)).toBe(true);
  expect(sessionParkStateForTests(f.sessionId)).toMatchObject({ parked: true, status: "hibernated" });
  expect(f.completed).toEqual([]);
  // Parked, it is no longer a candidate.
  expect(await pass(86_400_000)).toBe(0);
  // `cast wake` (ensure, no message): its transcript is as silent as before, and
  // the resume grace still keeps the next pass from parking it straight back.
  expect(await f.backend.ensure(f.conv, { userInitiated: true })).not.toBeNull();
  expect(sessionParkStateForTests(f.sessionId).parked).toBe(false);
  expect(await pass(86_400_000)).toBe(0);
  expect(f.backend.isRunning(f.conv)).toBe(true);
  // Its next message reaches the resumed host.
  await f.backend.deliver(f.conv, "m2", "Reply with exactly the word pong and nothing else.");
  await idleAfterTurn(f, 2);
  expect(world.fakeLog().filter((l) => l.startsWith("spawn ")).at(-1)).toContain("--resume=");
}, T);

// ct-116130: a landing driver ended its turn with `line land` still waiting in the background. The pass stopped its host
// and the land process with it, so the change lost its place in the merge line and nothing was left to wake the driver.
test("the idle pass leaves a host whose command was moved to the background, until that command ends", async () => {
  resetHibernationRefusalsForTests();
  const world = fakeWorld(["text"]);
  const f = fixture(world);
  await f.backend.start(f.conv, world.spec({ conversationId: f.conv }));
  await f.backend.deliver(f.conv, "m1", "Reply with exactly the word pong and nothing else.");
  await idleAfterTurn(f, 1);
  const pass = () => runHibernationPass({ ...f.io, policy: () => hibernationPolicyFor({}, null, Date.now()), transcriptIdleMs: async () => DEFAULT_SDK_IDLE_PARK_MS });
  const transcript = f.io.sdkTranscript!(f.sessionId)!;
  const append = (row: object) => fs.appendFileSync(transcript, `${JSON.stringify({ sessionId: f.sessionId, timestamp: new Date().toISOString(), ...row })}\n`);
  append({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "line land" } }] } });
  append({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "19th in line\nCommand was moved to the background (ID: b7) after running for 600s, the maximum for a foreground command." }] }, toolUseResult: { stdout: "19th in line", stderr: "", backgroundTaskId: "b7", timedOutAfterMs: 600000 } });

  expect(await pass()).toBe(0);
  expect(f.backend.isRunning(f.conv)).toBe(true);
  append({ type: "user", message: { role: "user", content: "<task-notification>\n<task-id>b7</task-id>\n<status>completed</status>\n<summary>x</summary>\n</task-notification>" } });
  resetHibernationRefusalsForTests();
  expect(await pass()).toBe(1);
  expect(f.backend.isRunning(f.conv)).toBe(false);
}, T);

test("the idle pass lists only running, unparked Claude sessions", () => {
  const backend = {
    conversations: () => ["c-live", "c-parked", "c-stopped", "c-grok", "c-unbound"],
    sessionFor: (c: string) => (c === "c-unbound" ? undefined : `s-${c.slice(2)}`),
    specFor: (c: string) => (c === "c-grok" ? { agent: "grok" } : {}),
    isRunning: (c: string) => c !== "c-stopped",
  };
  expect(sdkHostedSessions(backend, (s) => s === "s-parked")).toEqual([{ sessionId: "s-live", conversationId: "c-live" }]);
});

// A host that goes while its park commits is held, as a pane's stop is: the
// park can still fail (stopHost answers false for a host whose connection
// dropped and whose state named no pid), and then the session must still get
// its "stopped", stop beating and release its waiters. The daemon records each
// status the moment it sends it, so the test reads that record: the writes
// themselves keep one pending status per session, and a later status queued in
// the same tick would hide an earlier "stopped".
for (const parked of [false, true]) test(`a host's stop during its park is ${parked ? "dropped once parked" : "replayed when the park fails"}`, async () => {
  const sessionId = `sdk-stop-${parked ? "parked" : "failed"}-${crypto.randomUUID()}`;
  const conv = `conv-${sessionId}`;
  const writes: unknown[] = [];
  const sync = {
    updateSessionAgentStatus: async (...args: unknown[]) => { writes.push(args[1]); return true; },
    markSessionCompleted: async () => {},
    cancelPermissionRequest: async () => true,
  } as unknown as SyncService;
  setSyncServiceForTests(sync);
  cleanups.push(async () => { clearHibernationPark(sessionId, conv); await flushHibernationStamps(); setSyncServiceForTests(null); });
  const lastSent = () => sessionParkStateForTests(sessionId).status;
  const settle = expectHibernationExit(sessionId);
  sdkHostStopped(sync, conv, sessionId, "host connection closed");
  expect(lastSent()).toBeUndefined();
  settle(parked);
  if (parked) {
    // Parked: the held stop was dropped, a stop after the park is too, and settling again changes nothing.
    sdkHostStopped(sync, conv, sessionId, "host exited");
    settle(false);
    expect(lastSent()).toBeUndefined();
  } else {
    expect(lastSent()).toBe("stopped");
    await until(() => writes.includes("stopped"), 10_000, "the held stop written");
  }
}, 60_000);


test("an acknowledged timer survives a host stop, a failed transfer and a daemon restart", async () => {
  const world = fakeWorld(["text", "text"]);
  const f = fixture(world);
  const prompt = "Reply with exactly the word pong and nothing else.";
  await f.backend.start(f.conv, world.spec({ conversationId: f.conv }));
  await f.backend.deliver(f.conv, "m1", prompt);
  await idleAfterTurn(f, 1);
  const pid = f.hostPid()!;
  const now = Date.now();
  const loop = { status: "armed" as const, armed_at: now, event_at: now, wakeup_at: now + 1800000, prompt };
  for (const [type, block] of [
    ["assistant", { type: "tool_use", id: "timer", name: "ScheduleWakeup", input: { delaySeconds: 1800, prompt } }],
    ["user", { type: "tool_result", tool_use_id: "timer", content: "scheduled" }],
  ]) fs.appendFileSync(f.transcript, JSON.stringify({ type, sessionId: f.sessionId,
    timestamp: new Date(now).toISOString(), message: { content: [block] } }) + "\n");
  let ready = false, online = false, delivered = 0;
  const dir = path.join(world.dir, "journal");
  const journal = (destination = dir) => new LoopTransfers(destination, async (ticket, probe) => {
    expect(ticket.wakeup_at).toBe(loop.wakeup_at);
    if (probe) return ready ? "ready" : "stale";
    if (!online) throw new Error("offline");
    delivered++;
    return "scheduled";
  }, async () => f.hostAlive(pid));
  const park = (transfers = journal(), state = loop) => hibernateSessionNow(f.sessionId, f.conv, {
    ...f.io, transfers, lifecycle: async () => ({ ...life, loopState: state }),
  });
  expect((await park()).error).toContain("loop-not-accepted");
  ready = true;
  expect((await park(journal(), { ...loop, prompt: "changed" })).error).toContain("local-timer");
  expect((await park(journal(f.transcript))).error).toBeTruthy();
  expect(await f.hostAlive(pid)).toBe(true);
  expect(await park()).toEqual({ result: "hibernated" });
  expect(await f.hostAlive(pid)).toBe(false);
  const errors: string[] = [];
  await journal().drain(e => errors.push(e));
  expect(errors.join()).toContain("offline");
  online = true;
  await journal().drain(e => errors.push(e));
  await journal().drain(e => errors.push(e));
  expect(delivered).toBe(1);
  await f.backend.deliver(f.conv, "timer", prompt);
  await idleAfterTurn(f, 2);
  expect(world.fakeLog().filter(l => l.startsWith("spawn ")).at(-1)).toContain("--resume=");
}, T);


test("a fresh limit parks only after server confirmation, then resumes on delivery", async () => {
  const world = fakeWorld(["limit", "text"]);
  const f = fixture(world);
  const prompt = "Reply with exactly the word pong and nothing else.";
  await f.backend.start(f.conv, world.spec({ conversationId: f.conv }));
  await f.backend.deliver(f.conv, "m1", prompt);
  await idleAfterTurn(f, 1);
  const at = f.backend.hostSnapshot(f.conv)!.lastError!.at;
  const io = { ...f.io, now: () => at + 61000, policy: () => hibernationPolicyFor({}, null, Date.now()),
    lifecycle: async () => ({ ...life, limitedSession: { session: f.sessionId, device: deviceId() } }) };
  expect(await parkLimitedHosts({ ...io, now: () => at + 50000 })).toBe(0);
  expect(await parkLimitedHosts({ ...io, lifecycle: async () => life })).toBe(0);
  expect(await parkLimitedHosts({ ...io, deliveryActive: () => true })).toBe(0);
  expect(await parkLimitedHosts({ ...io, policy: () => ({ ...io.policy(), dryRun: true }) })).toBe(0);
  expect(await parkLimitedHosts(io)).toBe(1);
  expect(f.completed).toEqual([]);
  await f.backend.deliver(f.conv, "m2", prompt);
  await idleAfterTurn(f, 2);
  expect(world.fakeLog().filter(l => l.startsWith("spawn ")).at(-1)).toContain("--resume=");
}, T);


test("an account switch restarts a limited session whatever its inbox says, and keeps one whose timer nobody can take over", async () => {
  const world = fakeWorld(["limit", "text", "text"]);
  const f = fixture(world);
  const prompt = "Reply with exactly the word pong and nothing else.";
  await f.backend.start(f.conv, world.spec({ conversationId: f.conv }));
  await f.backend.deliver(f.conv, "m1", prompt);
  await idleAfterTurn(f, 1);
  // Just resumed, pinned and with a message waiting: each refuses an idle park, none is work a restart cuts.
  noteSdkResume(f.sessionId);
  const watched = { ...life, inboxPinnedAt: 1, hasPendingMessages: true };
  const first = f.hostPid();
  expect(await hibernateSessionNow(f.sessionId, f.conv, { ...f.io, lifecycle: async () => watched })).toMatchObject({ error: expect.stringContaining("not parked") });
  expect(await restartForAccountSwitch(f.conv, f.sessionId, f.io)).toEqual({ stopped: true });
  expect(await f.hostAlive(first)).toBe(false);
  await f.backend.deliver(f.conv, "m2", prompt);
  await idleAfterTurn(f, 2);

  const now = Date.now();
  const loop = { status: "armed" as const, armed_at: now, event_at: now, wakeup_at: now + 1_800_000, prompt };
  for (const [type, block] of [
    ["assistant", { type: "tool_use", id: "timer", name: "ScheduleWakeup", input: { delaySeconds: 1800, prompt } }],
    ["user", { type: "tool_result", tool_use_id: "timer", content: "scheduled" }],
  ]) fs.appendFileSync(f.transcript, JSON.stringify({ type, sessionId: f.sessionId,
    timestamp: new Date(now).toISOString(), message: { content: [block] } }) + "\n");
  let ready = false;
  const second = f.hostPid();
  const io = { ...f.io, lifecycle: async () => ({ ...watched, loopState: loop }),
    transfers: new LoopTransfers(path.join(world.dir, "journal"), async () => ready ? "ready" : "stale", async () => f.hostAlive(second)) };
  expect(await restartForAccountSwitch(f.conv, f.sessionId, io)).toEqual({ stopped: false, held: "loop-not-accepted" });
  expect(await f.hostAlive(second)).toBe(true);
  // Once the server takes the timer, the pinned session moves with it.
  ready = true;
  expect(await restartForAccountSwitch(f.conv, f.sessionId, io)).toEqual({ stopped: true });
  expect(await f.hostAlive(second)).toBe(false);
  expect(fs.readdirSync(path.join(world.dir, "journal"))).toHaveLength(1);
}, T);

test("an account switch keeps a host that waits on a permission, or that moved while it was being checked", async () => {
  const world = fakeWorld(["limit"]);
  const f = fixture(world);
  await f.backend.start(f.conv, world.spec({ conversationId: f.conv }));
  await f.backend.deliver(f.conv, "m1", "Reply with exactly the word pong and nothing else.");
  await idleAfterTurn(f, 1);
  const pid = f.hostPid();
  const real = f.backend.hostSnapshot.bind(f.backend);
  let over = {};
  f.backend.hostSnapshot = (conv) => { const state = real(conv); return state && { ...state, ...over }; };
  const request = { requestId: "r", toolName: "Bash", toolUseId: "t", input: {}, createdAt: 1 };
  for (const state of [{ status: "needs_input" }, { pending: [request] }, { status: "working" }, { status: "starting" }]) {
    over = state;
    expect(await restartForAccountSwitch(f.conv, f.sessionId, f.io)).toEqual({ stopped: false, held: "mid-turn" });
  }
  // The last look runs under the host's lock, after the transcript scan: each of these happens between the two.
  over = {};
  const during = (change: () => void) => ({ ...f.io, deliveryActive: () => { change(); return false; } });
  const moved = { stopped: false, held: "evidence-changed" };
  expect(await restartForAccountSwitch(f.conv, f.sessionId, during(() => { over = { status: "working" }; }))).toEqual(moved);
  over = {};
  expect(await restartForAccountSwitch(f.conv, f.sessionId, during(() => { over = { pending: [request] }; }))).toEqual(moved);
  over = {};
  expect(await restartForAccountSwitch(f.conv, f.sessionId, during(() => { over = { pid: 1 }; }))).toEqual(moved);
  over = {};
  expect(await restartForAccountSwitch(f.conv, f.sessionId, during(() => fs.appendFileSync(f.transcript, "\n")))).toEqual(moved);
  expect(await restartForAccountSwitch(f.conv, f.sessionId, { ...f.io, deliveryActive: () => true })).toEqual(moved);
  expect(await f.hostAlive(pid)).toBe(true);
  expect(await restartForAccountSwitch(f.conv, f.sessionId, f.io)).toEqual({ stopped: true });
  expect(await f.hostAlive(pid)).toBe(false);
}, T);
