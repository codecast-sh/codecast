import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "fs";
import { dir, installSchedulerHarness, makeScheduler, spawnTask } from "./test-helpers/taskSchedulerHarness.js";
import { codexMachine, type CodexMachine } from "./test-helpers/codexProfileHomes.js";
import { fakeCodexRunHost, type FakeCodexRunHost } from "./test-helpers/codexRunHost.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { agentTempDir } from "./tempFiles.js";
import { FINISH_CONFIRM_MS } from "./taskScheduler.js";
import { codexProfileHome } from "./codexProfileInventory.js";
import { isPinFailure } from "@codecast/shared/contracts/triggerAgent";

// A trigger's run under a Codex profile is a thread in the profile's own app-server, never a pane: it starts there, its
// prompt is the first message of its conversation, and it ends when its turn does.
installSchedulerHarness();

let machine: CodexMachine;
let skew = 0;
let clock: ReturnType<typeof spyOn>;
beforeEach(() => {
  machine = codexMachine();
  machine.saveProfile("work", "work@example.test", "acct-work", 'model = "gpt-5.5-codex"\n');
  skew = 0;
  const real = Date.now.bind(Date);
  clock = spyOn(Date, "now").mockImplementation(() => real() + skew);
});
afterEach(() => { clock.mockRestore(); machine.restore(); });

const promptFile = (id: string) => `${agentTempDir("tasks")}/codecast-task-${id}.txt`;
const profileTask = (id: string, extra: Record<string, unknown> = {}) => ({ ...spawnTask(id, dir), agent_type: "codex", codex_profile: "work", ...extra });

/** A scheduler on a fake daemon side. `sends` notes who was listening when each prompt went in. */
function setup(f: FakeCodexRunHost, tasks: any[], opts: { register?: () => Promise<string | undefined>; reject?: boolean } = {}) {
  const registered: unknown[] = [];
  const sends: Array<{ conv: string; text: string; sender: string; clientId: string; listening: number }> = [];
  const h = makeScheduler(tasks, {
    claimResult: (t) => t,
    scheduler: {
      codexRunHost: async () => f.host,
      registerRun: async (run) => { registered.push(structuredClone(run)); return opts.register ? opts.register() : "conv-run-1"; },
    },
    sync: {
      sendMessageToSession: async (conv: string, text: string, sender: string, clientId: string) => {
        sends.push({ conv, text, sender, clientId, listening: f.events.listenerCount("turnStarted") + f.events.listenerCount("turnCompleted") });
        return opts.reject ? null : `pending-${sends.length}`;
      },
    },
  });
  return { ...h, registered, sends };
}

const settle = async (s: ReturnType<typeof setup>, id: string) => { skew += FINISH_CONFIRM_MS + 1; await s.scheduler.checkTaskCompletion(id); };

describe("a trigger run under a Codex profile", () => {
  it("starts a thread in the profile's server, registers its conversation, and queues the prompt once, listening before it goes", async () => {
    const f = fakeCodexRunHost();
    const task = profileTask("task-cp-1", { model: "gpt-5.5-codex" });
    const s = setup(f, [task]);
    await s.scheduler.poll();
    expect(s.calls.failed).toEqual([]);
    expect(f.starts).toEqual([expect.objectContaining({ cwd: dir, sandbox: "danger-full-access", approvalPolicy: "never", model: "gpt-5.5-codex" })]);
    expect(s.registered).toEqual([expect.objectContaining({ taskId: "task-cp-1", sessionId: "thread-run-1", cwd: dir, codex: { profile: "work", model: "gpt-5.5-codex" } })]);
    expect(s.sends).toEqual([{ conv: "conv-run-1", text: expect.stringContaining("do the thing"), sender: "scheduler", clientId: "run-prompt:task-cp-1:thread-run-1", listening: 2 }]);
    const order = f.steps.filter((x) => !x.startsWith("log "));
    expect(order.indexOf("threadStart")).toBeLessThan(order.indexOf("register conv-run-1 thread-run-1"));
    expect(s.scheduler.running.get("task-cp-1").appServer).toEqual({ conversationId: "conv-run-1", threadId: "thread-run-1", profile: "work", prompt: "queued" });
    expect(s.scheduler.running.get("task-cp-1").tmuxSession).toBe("");
    expect(fs.existsSync(promptFile("task-cp-1"))).toBe(false);
    s.scheduler.stop();
  });

  it("ends with its turn: complete once the end has stood, and a turn a person starts later does not touch the trigger", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-2")]);
    await s.scheduler.poll();
    f.turnStarted("thread-run-1", "turn-1");
    await settle(s, "task-cp-2");
    expect(s.calls.completed).toEqual([]);
    f.turnCompleted("thread-run-1", "turn-1", "completed");
    await s.scheduler.checkTaskCompletion("task-cp-2");
    expect(s.calls.completed).toEqual([]);
    await settle(s, "task-cp-2");
    expect(s.calls.completed).toEqual(["task-cp-2"]);
    expect(s.calls.failed).toEqual([]);
    expect(s.scheduler.running.size).toBe(0);
    expect(f.events.listenerCount("turnStarted") + f.events.listenerCount("turnCompleted")).toBe(0);
    f.turnStarted("thread-run-1", "turn-2");
    f.turnCompleted("thread-run-1", "turn-2", "failed", "later");
    await settle(s, "task-cp-2");
    expect(s.calls.completed).toEqual(["task-cp-2"]);
    expect(s.calls.failed).toEqual([]);
  });

  it("sees a turn that ends before the prompt call returns", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-3")]);
    const send = s.syncService.sendMessageToSession;
    s.syncService.sendMessageToSession = async (...args: any[]) => {
      const id = await (send as any)(...args);
      f.turnStarted("thread-run-1", "turn-1");
      f.turnCompleted("thread-run-1", "turn-1", "completed");
      return id;
    };
    await s.scheduler.poll();
    await settle(s, "task-cp-3");
    expect(s.calls.completed).toEqual(["task-cp-3"]);
  });

  it("fails with the turn's own error, and with the home taken out of it", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-4")]);
    await s.scheduler.poll();
    f.turnStarted("thread-run-1", "turn-1");
    f.turnCompleted("thread-run-1", "turn-1", "failed", `cannot read ${codexProfileHome("work")}/auth.json`);
    await settle(s, "task-cp-4");
    expect(s.calls.failed).toEqual([{ taskId: "task-cp-4", error: "cannot read <home>/auth.json" }]);
    expect(s.scheduler.running.size).toBe(0);
  });

  it("interrupts a run past its runtime cap and fails it", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-5", { max_runtime_ms: 60_000 })]);
    await s.scheduler.poll();
    f.turnStarted("thread-run-1", "turn-1");
    skew += 61_000;
    await s.scheduler.checkTaskCompletion("task-cp-5");
    expect(f.steps).toContain("interrupt thread-run-1 turn-1");
    expect(s.calls.failed).toEqual([{ taskId: "task-cp-5", error: "Exceeded max runtime (1min)" }]);
  });

  it("fails a run whose prompt never starts a turn, and one whose thread left the daemon", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-6")]);
    await s.scheduler.poll();
    skew += 3 * 60_000;
    await s.scheduler.checkTaskCompletion("task-cp-6");
    expect(s.calls.failed[0].error).toContain("first turn did not start");
    const g = fakeCodexRunHost();
    const s2 = setup(g, [profileTask("task-cp-7")]);
    await s2.scheduler.poll();
    g.turnStarted("thread-run-1", "turn-1");
    g.liveConversations.clear();
    skew += 3 * 60_000;
    await s2.scheduler.checkTaskCompletion("task-cp-7");
    expect(s2.calls.failed).toEqual([{ taskId: "task-cp-7", error: "Agent session ended" }]);
  });

  it("stops watching when the lease is lost, and a later turn does nothing", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-8")]);
    await s.scheduler.poll();
    s.syncService.renewTaskLease = async () => false;
    await s.scheduler.heartbeat("task-cp-8");
    expect(s.scheduler.running.size).toBe(0);
    await pollUntil(() => f.events.listenerCount("turnStarted") === 0, "the watch to stop");
    f.turnStarted("thread-run-1", "turn-1");
    f.turnCompleted("thread-run-1", "turn-1", "completed");
    expect(s.calls.completed).toEqual([]);
    expect(s.calls.failed).toEqual([]);
  });

  it("starts a new thread even when the claim carries a parked session: a profile run never resumes one", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-9", { parked_run_session_uuid: "7d0f7e2a-0000-4000-8000-000000000001" })]);
    await s.scheduler.poll();
    expect(s.calls.failed).toEqual([]);
    expect(f.starts).toHaveLength(1);
    expect(s.registered).toEqual([expect.objectContaining({ sessionId: "thread-run-1" })]);
  });
});

describe("a Codex profile run that cannot start", () => {
  const none = (f: FakeCodexRunHost) => f.steps.filter((x) => !x.startsWith("log "));

  it("fails a profile this machine lacks before any server is asked, and writes nothing", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-10", { codex_profile: "gone" })]);
    await s.scheduler.poll();
    expect(s.calls.failed).toHaveLength(1);
    expect(s.calls.failed[0].error).toContain('Codex profile "gone" is not on this machine');
    expect(isPinFailure(s.calls.failed[0].error)).toBe(true);
    expect(none(f)).toEqual([]);
    expect(s.sends).toEqual([]);
    expect(fs.existsSync(promptFile("task-cp-10"))).toBe(false);
  });

  it("fails a profile whose server cannot start, as a pin failure that does not name its home, with no thread and no prompt", async () => {
    const f = fakeCodexRunHost();
    f.fail.ready = `signed out at ${codexProfileHome("work")}`;
    const s = setup(f, [profileTask("task-cp-12")]);
    await s.scheduler.poll();
    expect(s.calls.failed).toHaveLength(1);
    expect(s.calls.failed[0].error).toContain("signed out at <home>");
    expect(isPinFailure(s.calls.failed[0].error)).toBe(true);
    expect(none(f)).not.toContain("threadStart");
    expect(s.sends).toEqual([]);
    expect(s.scheduler.running.size).toBe(0);
    expect(fs.existsSync(promptFile("task-cp-12"))).toBe(false);
  });

  it("fails a thread that cannot start, as a pin failure", async () => {
    const f = fakeCodexRunHost();
    f.fail.thread = "boom";
    const s = setup(f, [profileTask("task-cp-13")]);
    await s.scheduler.poll();
    expect(s.calls.failed[0].error).toContain("could not start a thread");
    expect(isPinFailure(s.calls.failed[0].error)).toBe(true);
    expect(s.sends).toEqual([]);
  });

  it("fails a run whose conversation cannot be created before any turn starts", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-14")], { register: async () => { throw new Error("convex down"); } });
    s.scheduler.retryDelaysMs = [];
    await s.scheduler.poll();
    expect(s.calls.failed).toHaveLength(1);
    expect(s.calls.failed[0].error).toContain("its prompt was not sent");
    expect(s.sends).toEqual([]);
    expect(none(f).some((x) => x.startsWith("register "))).toBe(false);
    expect(s.scheduler.running.size).toBe(0);
  });

  it("keeps the profile's home out of the trigger's log whichever step quoted it", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-14b")], { register: async () => { throw new Error(`cannot stat ${codexProfileHome("work")}/sessions`); } });
    s.scheduler.retryDelaysMs = [];
    await s.scheduler.poll();
    expect(s.calls.failed[0].error).toContain("cannot stat <home>/sessions");
    expect(s.calls.failed[0].error).not.toContain(codexProfileHome("work"));
  });

  it("fails a run whose prompt the server refused", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-15")], { reject: true });
    await s.scheduler.poll();
    expect(s.calls.failed[0].error).toContain("could not be queued");
    expect(isPinFailure(s.calls.failed[0].error)).toBe(true);
    expect(s.scheduler.running.size).toBe(0);
    expect(f.events.listenerCount("turnStarted")).toBe(0);
  });

  it("fails a daemon that cannot host it, and never falls back to a pane", async () => {
    const s = makeScheduler([profileTask("task-cp-16")], { claimResult: (t) => t });
    await s.scheduler.poll();
    expect(s.calls.failed).toHaveLength(1);
    expect(s.calls.failed[0].error).toContain("cannot start a Codex run");
    expect(s.scheduler.running.size).toBe(0);
  });
});

describe("a Codex profile run a restarted daemon finds", () => {
  const held = (record: any) => ({ taskId: "task-cp-20", tmuxSession: "", startedAt: Date.now(), maxRuntimeMs: 600_000, appServer: record });
  const record = (prompt: "created" | "queued") => ({ conversationId: "conv-run-1", threadId: "thread-run-1", profile: "work", prompt });

  it("only watches a run whose prompt is queued, and sends nothing", async () => {
    const f = fakeCodexRunHost();
    f.liveConversations.add("conv-run-1");
    const s = setup(f, []);
    s.scheduler.track(held(record("queued")));
    await pollUntil(() => f.events.listenerCount("turnCompleted") === 1, "the watch");
    f.turnStarted("thread-run-1", "turn-1");
    f.turnCompleted("thread-run-1", "turn-1", "completed");
    await settle(s, "task-cp-20");
    expect(s.calls.completed).toEqual(["task-cp-20"]);
    expect(s.sends).toEqual([]);
    s.scheduler.stop();
  });

  it("sends the prompt of a run that stopped before it was queued, once, under the same id", async () => {
    const { writeRunPrompt } = await import("./triggerRunFiles.js");
    writeRunPrompt("task-cp-20", "the kept prompt");
    const f = fakeCodexRunHost();
    f.liveConversations.add("conv-run-1");
    const s = setup(f, []);
    s.scheduler.track(held(record("created")));
    await pollUntil(() => s.sends.length === 1, "the prompt");
    expect(s.sends[0]).toMatchObject({ conv: "conv-run-1", text: "the kept prompt", clientId: "run-prompt:task-cp-20:thread-run-1", listening: 2 });
    await pollUntil(() => s.scheduler.running.get("task-cp-20")?.appServer?.prompt === "queued", "the record");
    expect(fs.existsSync(promptFile("task-cp-20"))).toBe(false);
    s.scheduler.stop();
  });

  it("fails, saying why, a run that stopped before its prompt was queued when the prompt is gone", async () => {
    const f = fakeCodexRunHost();
    f.liveConversations.add("conv-run-1");
    const s = setup(f, []);
    s.scheduler.track(held(record("created")));
    await pollUntil(() => f.events.listenerCount("turnCompleted") === 1, "the watch");
    await s.scheduler.checkTaskCompletion("task-cp-20");
    expect(s.calls.failed).toEqual([{ taskId: "task-cp-20", error: expect.stringContaining("could not tell whether it was") }]);
    expect(s.sends).toEqual([]);
    expect(s.scheduler.running.size).toBe(0);
  });
});
