import { describe, expect, test } from "bun:test";
import { PIN_NEVER_FALLS_BACK, isPinFailure, runSummaryForOthers } from "@codecast/shared/contracts/triggerAgent";
import {
  FIRST_TURN_MS, ProfileRunStartError, RunProgress, THREAD_BACK_MS, promptClientId, sendRunPrompt, startProfileRun, watchRun, withoutHome,
  type ProfileRunRecord, type ProfileRunStart,
} from "./codexTriggerRun.js";
import { fakeCodexRunHost } from "./test-helpers/codexRunHost.js";
import type { ResolvedCodexProfile } from "./codexProfileLaunch.js";

const profile: ResolvedCodexProfile = { id: "work", model: undefined, home: "/h/work-home", homeKind: "profile" };
const record = (over: Partial<ProfileRunRecord> = {}): ProfileRunRecord => ({ conversationId: "conv1", threadId: "thread-run-1", profile: "work", prompt: "created", ...over });
const LIVE = { maxRuntimeMs: 600_000, confirmMs: 5_000, live: true };

function runOf(over: Partial<ProfileRunStart> & { recorded?: ProfileRunRecord[]; sent?: unknown[] } = {}): ProfileRunStart {
  return {
    taskId: "task1", profile, cwd: "/repo", prompt: "do it", sandbox: "danger-full-access", approvalPolicy: "never",
    memory: { noMemory: false, config: (base) => (base ? { config: base } : {}) },
    register: async () => "conv1",
    send: async (conv, text, clientId) => { over.sent?.push([conv, text, clientId]); return "pending-1"; },
    record: (rec) => { over.recorded?.push(rec); },
    ...over,
  };
}

describe("startProfileRun", () => {
  test("starts the thread under the profile, registers its conversation, binds it, and records the run before any prompt", async () => {
    const f = fakeCodexRunHost();
    const recorded: ProfileRunRecord[] = [];
    const out = await startProfileRun(f.host, runOf({ recorded, model: "gpt-x", effort: "high" }));
    expect(out).toEqual(record());
    expect(recorded).toEqual([record()]);
    expect(f.starts).toEqual([{ cwd: "/repo", sandbox: "danger-full-access", approvalPolicy: "never", model: "gpt-x", config: { model_reasoning_effort: "high" } }]);
    expect(f.steps.filter((s) => !s.startsWith("log "))).toEqual(["thread-ready none", "threadStart", "ready conv1", "register conv1 thread-run-1"]);
  });

  test("a profile with no server fails before a thread exists, naming no fallback and no home", async () => {
    const f = fakeCodexRunHost();
    f.fail.ready = "cannot read /h/work-home/auth.json";
    const err = await startProfileRun(f.host, runOf()).catch((e) => e);
    expect(err).toBeInstanceOf(ProfileRunStartError);
    expect(err.message).toContain("cannot read <home>/auth.json");
    expect(err.message).not.toContain("/h/work-home");
    expect(err.message).toContain(PIN_NEVER_FALLS_BACK);
    expect(f.steps).not.toContain("threadStart");
  });

  test("a thread that cannot start fails the run with the pin's own wording", async () => {
    const f = fakeCodexRunHost();
    f.fail.thread = "boom";
    const err = await startProfileRun(f.host, runOf()).catch((e) => e);
    expect(err.message).toContain('Codex profile "work" could not start a thread');
    expect(err.message).toContain(PIN_NEVER_FALLS_BACK);
  });

  test("a conversation that cannot be created fails the run before any message goes", async () => {
    const sent: unknown[] = [];
    for (const register of [async () => undefined, async () => { throw new Error("ENOENT /home/nn/client-x/.secret-project"); }]) {
      const f = fakeCodexRunHost();
      const recorded: ProfileRunRecord[] = [];
      const err = await startProfileRun(f.host, runOf({ register, sent, recorded })).catch((e) => e);
      expect(err).toBeInstanceOf(ProfileRunStartError);
      expect(err.message).toContain("its prompt was not sent");
      expect(err.message).not.toContain(PIN_NEVER_FALLS_BACK); // no pin was refused
      expect(isPinFailure(err.message)).toBe(false);
      expect(err.message).not.toMatch(/ENOENT|client-x|secret-project/); // a caught error's text is the daemon's own to read
      expect(err.message).not.toContain("work");
      expect(recorded).toEqual([]);
      expect(f.steps.some((s) => s.startsWith("register "))).toBe(false);
    }
    expect(sent).toEqual([]);
  });

  test("a caught error's text stays with the daemon: the error keeps it apart from the reason", async () => {
    const err = await startProfileRun(fakeCodexRunHost().host, runOf({ register: async () => { throw new Error("ENOENT /home/nn/client-x"); } })).catch((e) => e);
    expect(err.detail).toBe("ENOENT /home/nn/client-x");
    expect(err.message).not.toContain("client-x");
  });

  test("a profile server that is gone after the thread started fails the run, and binds nothing", async () => {
    const f = fakeCodexRunHost();
    const ready = f.host.ready;
    f.host.ready = async (conv, p) => (conv ? null : ready(conv, p));
    const err = await startProfileRun(f.host, runOf()).catch((e) => e);
    expect(err.message).toContain('Codex profile "work" could not be started on this machine');
    expect(f.steps.some((s) => s.startsWith("register "))).toBe(false);
  });
});

describe("what a run's failure shows to people who do not own the trigger", () => {
  test("a start failure that refused the pin is read as one, and a reason that names none reaches every reader as it is", async () => {
    const texts: string[] = [];
    const plain: string[] = [];
    for (const setup of [
      (f: ReturnType<typeof fakeCodexRunHost>) => { f.fail.ready = "signed out"; },
      (f: ReturnType<typeof fakeCodexRunHost>) => { f.fail.thread = "boom"; },
      (f: ReturnType<typeof fakeCodexRunHost>) => { f.fail.noServer = true; },
    ]) {
      const f = fakeCodexRunHost();
      setup(f);
      texts.push((await startProfileRun(f.host, runOf()).catch((e) => e)).message);
    }
    plain.push((await startProfileRun(fakeCodexRunHost().host, runOf({ register: async () => undefined })).catch((e) => e)).message);
    plain.push((await startProfileRun(fakeCodexRunHost().host, runOf({ register: async () => { throw new Error("down"); } })).catch((e) => e)).message);
    plain.push((await sendRunPrompt(runOf({ send: async () => null }), record(), "x").catch((e) => e)).message);
    expect(texts).toHaveLength(3);
    expect(plain).toHaveLength(3);
    for (const text of texts) {
      expect(isPinFailure(text)).toBe(true);
      const shown = runSummaryForOthers(`Failed: ${text}`, { codex_profile: "work", last_run_failed: true });
      expect(shown).not.toContain("work");
    }
    for (const text of plain) {
      expect(isPinFailure(text)).toBe(false);
      expect(runSummaryForOthers(`Failed: ${text}`, { codex_profile: "work", last_run_failed: true })).toBe(`Failed: ${text}`);
    }
  });
});

describe("sendRunPrompt", () => {
  test("queues the prompt under one fixed id per run and thread, and records it as queued", async () => {
    const sent: unknown[] = [];
    const recorded: ProfileRunRecord[] = [];
    const out = await sendRunPrompt(runOf({ sent, recorded }), record(), "do it");
    expect(sent).toEqual([["conv1", "do it", "run-prompt:task1:thread-run-1"]]);
    expect(promptClientId("task1", "thread-run-1")).toBe("run-prompt:task1:thread-run-1");
    expect(out.prompt).toBe("queued");
    expect(recorded).toEqual([record({ prompt: "queued", messageId: "pending-1" })]);
  });

  test("a refused prompt fails the run and does not record it as queued", async () => {
    const recorded: ProfileRunRecord[] = [];
    const err = await sendRunPrompt(runOf({ send: async () => null, recorded }), record(), "do it").catch((e) => e);
    expect(err).toBeInstanceOf(ProfileRunStartError);
    expect(err.message).toContain("could not be queued");
    expect(err.message).not.toContain(PIN_NEVER_FALLS_BACK);
    expect(isPinFailure(err.message)).toBe(false);
    expect(recorded).toEqual([]);
  });
});

describe("withoutHome", () => {
  test("takes the profile's home out wherever it stands", () => {
    expect(withoutHome("a /h/work-home/x and /h/work-home", profile)).toBe("a <home>/x and <home>");
  });
});

describe("a run's end", () => {
  test("a completed turn ends the run only once it has stood for the confirm time", () => {
    const p = new RunProgress(record({ prompt: "queued" }), 0, 0, false);
    p.started("t1");
    expect(p.verdict(1_000, LIVE)).toEqual({ kind: "running" });
    p.completed("t1", "completed", undefined, 2_000);
    expect(p.verdict(3_000, LIVE)).toEqual({ kind: "running" });
    expect(p.verdict(8_000, LIVE)).toEqual({ kind: "complete", summary: "Agent exited" });
  });

  test("a turn a person starts in the run's conversation before the end is confirmed keeps the run going", () => {
    const p = new RunProgress(record({ prompt: "queued" }), 0, 0, false);
    p.started("t1");
    p.completed("t1", "completed", undefined, 2_000);
    p.started("t2");
    expect(p.verdict(60_000, LIVE)).toEqual({ kind: "running" });
    expect(p.activeTurns()).toEqual(["t2"]);
  });

  test("a failed turn fails the run with its own message, an interrupted one says it was stopped", () => {
    const failed = new RunProgress(record({ prompt: "queued" }), 0, 0, false);
    failed.started("t1");
    failed.completed("t1", "failed", "out of credit", 1_000);
    expect(failed.verdict(9_000, LIVE)).toEqual({ kind: "fail", reason: "out of credit" });
    const bare = new RunProgress(record({ prompt: "queued" }), 0, 0, false);
    bare.started("t1");
    bare.completed("t1", "failed", undefined, 1_000);
    expect(bare.verdict(9_000, LIVE)).toMatchObject({ kind: "fail", reason: "Codex turn failed without an error message" });
    const stopped = new RunProgress(record({ prompt: "queued" }), 0, 0, false);
    stopped.started("t1");
    stopped.completed("t1", "interrupted", undefined, 1_000);
    expect(stopped.verdict(9_000, LIVE)).toEqual({ kind: "fail", reason: "The run was stopped before it finished" });
  });

  test("the runtime cap fails the run, and says whether a prompt may still be waiting to be delivered", () => {
    const p = new RunProgress(record({ prompt: "queued" }), 0, 0, false);
    p.started("t1");
    expect(p.verdict(600_001, LIVE)).toEqual({ kind: "fail", unknown: true, reason: "Exceeded max runtime (10min)" });
    expect(p.undelivered()).toBe(false);
    const idle = new RunProgress(record({ prompt: "queued" }), 0, 0, false);
    expect(idle.verdict(600_001, LIVE)).toEqual({ kind: "fail", unknown: true, reason: "Exceeded max runtime (10min)" });
    expect(idle.undelivered()).toBe(true);
  });

  test("a prompt that never starts a turn fails the run, asking for the prompt to be withdrawn first, and one that is not queued yet does not", () => {
    const queued = new RunProgress(record({ prompt: "queued" }), 0, 0, false);
    expect(queued.verdict(FIRST_TURN_MS, LIVE)).toEqual({ kind: "running" });
    expect(queued.verdict(FIRST_TURN_MS + 1, LIVE)).toMatchObject({ kind: "fail", reason: expect.stringContaining("first turn did not start") });
    expect(queued.undelivered()).toBe(true);
    const created = new RunProgress(record(), 0, 0, false);
    const long = { ...LIVE, maxRuntimeMs: 3_600_000 };
    expect(created.verdict(FIRST_TURN_MS * 5, long)).toEqual({ kind: "running" });
    created.queued(FIRST_TURN_MS * 5);
    expect(created.verdict(FIRST_TURN_MS * 5 + 1, long)).toEqual({ kind: "running" });
  });

  test("a prompt that could not be withdrawn was delivered: its turn gets one more wait, then the outcome is said to be unknown", () => {
    const p = new RunProgress(record({ prompt: "queued" }), 0, 0, false);
    expect(p.verdict(FIRST_TURN_MS + 1, LIVE)).toMatchObject({ kind: "fail" });
    expect(p.undelivered()).toBe(true);
    p.delivered(FIRST_TURN_MS + 1);
    expect(p.undelivered()).toBe(false);
    expect(p.verdict(FIRST_TURN_MS * 2, LIVE)).toEqual({ kind: "running" });
    const late = p.verdict(FIRST_TURN_MS * 2 + 2, LIVE);
    expect(late).toMatchObject({ kind: "fail", unknown: true, reason: expect.stringContaining("could not be withdrawn") });
  });

  test("a thread gone from the daemon fails the run only after it has been gone for the grace time, counted from the loss", () => {
    const long = { ...LIVE, maxRuntimeMs: 3_600_000 };
    const p = new RunProgress(record({ prompt: "queued" }), 0, 0, false);
    p.started("t1");
    // A run that is long old loses its thread for a moment: no failure at the first beat that misses it.
    expect(p.verdict(20 * 60_000, { ...long, live: false })).toEqual({ kind: "running" });
    expect(p.verdict(20 * 60_000 + THREAD_BACK_MS, { ...long, live: false })).toEqual({ kind: "running" });
    expect(p.verdict(20 * 60_000 + THREAD_BACK_MS + 1, { ...long, live: false })).toEqual({ kind: "fail", unknown: true, reason: "Agent session ended" });
  });

  test("a thread that comes back starts the grace again for the next loss", () => {
    const long = { ...LIVE, maxRuntimeMs: 3_600_000 };
    const p = new RunProgress(record({ prompt: "queued" }), 0, 0, false);
    p.started("t1");
    expect(p.verdict(1_000, { ...long, live: false })).toEqual({ kind: "running" });
    expect(p.verdict(1_000 + THREAD_BACK_MS - 1, long)).toEqual({ kind: "running" });
    expect(p.verdict(1_000 + THREAD_BACK_MS + 5_000, { ...long, live: false })).toEqual({ kind: "running" });
    expect(p.verdict(1_000 + 2 * THREAD_BACK_MS, { ...long, live: false })).toEqual({ kind: "running" });
  });

  test("an adopted run waits for its first turn from when its thread is live again here, not from the adoption", () => {
    const long = { ...LIVE, maxRuntimeMs: 3_600_000 };
    const p = new RunProgress(record({ prompt: "queued" }), 0, 0, true);
    expect(p.verdict(10 * 60_000, { ...long, live: false })).toEqual({ kind: "running" });
    expect(p.verdict(10 * 60_000 + 30_000, long)).toEqual({ kind: "running" }); // live from here
    expect(p.verdict(10 * 60_000 + 30_000 + FIRST_TURN_MS, long)).toEqual({ kind: "running" });
    expect(p.verdict(10 * 60_000 + 30_000 + FIRST_TURN_MS + 1, long)).toMatchObject({ kind: "fail" });
    expect(p.undelivered()).toBe(true);
  });

  test("a turn the thread's server names ends the run for good, or gives a lost thread its grace again", () => {
    const long = { ...LIVE, maxRuntimeMs: 3_600_000 };
    const done = new RunProgress(record({ prompt: "queued" }), 0, 0, false);
    done.learn({ status: "completed" }, 1_000);
    expect(done.verdict(10_000, long)).toEqual({ kind: "complete", summary: "Agent exited" });
    const failed = new RunProgress(record({ prompt: "queued" }), 0, 0, false);
    failed.learn({ status: "failed", message: "out of credit" }, 1_000);
    expect(failed.verdict(10_000, long)).toEqual({ kind: "fail", reason: "out of credit" });
    const going = new RunProgress(record({ prompt: "queued" }), 0, 0, false);
    going.started("t1");
    going.verdict(0, { ...long, live: false });
    expect(going.verdict(THREAD_BACK_MS + 1, { ...long, live: false })).toMatchObject({ kind: "fail", unknown: true });
    going.learn({ status: "inProgress" }, THREAD_BACK_MS + 1);
    expect(going.verdict(THREAD_BACK_MS + 2, { ...long, live: false })).toEqual({ kind: "running" });
    expect(going.undelivered()).toBe(false);
  });

  test("what the watch learns is in the state the record keeps, and a record that holds it starts from it", () => {
    const p = new RunProgress(record({ prompt: "queued" }), 0, 0, false);
    expect(p.state()).toEqual({ seen: undefined, ended: undefined });
    p.started("t1");
    p.completed("t1", "completed", undefined, 5_000);
    expect(p.state()).toEqual({ seen: true, ended: { status: "completed", message: undefined, at: 5_000 } });
    p.started("t2"); // a later turn takes the end back
    expect(p.state()).toEqual({ seen: true, ended: undefined });
    const again = new RunProgress(record({ prompt: "queued", seen: true, ended: { status: "completed", at: 5_000 } }), 0, 100_000, true);
    expect(again.verdict(5_000 + 4_999, { ...LIVE, live: false })).toEqual({ kind: "running" });
    expect(again.verdict(5_000 + 5_000, { ...LIVE, live: false })).toEqual({ kind: "complete", summary: "Agent exited" });
  });
});

describe("watchRun", () => {
  test("follows the run's own thread only, tells what changed, and stops listening when told", () => {
    const f = fakeCodexRunHost();
    const progress = new RunProgress(record({ prompt: "queued" }), 0, 0, false);
    let changes = 0;
    const stop = watchRun(f.host, "thread-run-1", progress, () => { changes++; });
    f.turnStarted("another-thread", "x1");
    f.turnCompleted("another-thread", "x1", "completed");
    expect([progress.activeTurns(), changes]).toEqual([[], 0]);
    f.turnStarted("thread-run-1", "t1");
    expect([progress.activeTurns(), changes]).toEqual([["t1"], 1]);
    f.turnCompleted("thread-run-1", "t1", "completed");
    expect([progress.activeTurns(), changes]).toEqual([[], 2]);
    stop();
    expect(f.events.listenerCount("turnStarted")).toBe(0);
    expect(f.events.listenerCount("turnCompleted")).toBe(0);
  });
});
