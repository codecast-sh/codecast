import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "fs";
import { dir, installSchedulerHarness, makeScheduler, spawnTask } from "./test-helpers/taskSchedulerHarness.js";
import { codexMachine, type CodexMachine } from "./test-helpers/codexProfileHomes.js";
import { fakeCodexRunHost, type FakeCodexRunHost } from "./test-helpers/codexRunHost.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { agentTempDir } from "./tempFiles.js";
import { FINISH_CONFIRM_MS } from "./taskScheduler.js";
import { profileRunPane } from "./triggerPane.js";
import { isTmuxSessionMissingError, tmuxRunAsync } from "./tmux.js";
import { codexProfileHome } from "./codexProfileInventory.js";
import { isPinFailure } from "@codecast/shared/contracts/triggerAgent";
import { noMemorySwitches } from "@codecast/shared/contracts/noMemoryLaunch";
import { NO_MEMORY_UNKNOWN_RUN_TEXT } from "./noMemoryLaunch.js";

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
function setup(f: FakeCodexRunHost, tasks: any[], opts: { register?: () => Promise<string | undefined>; reject?: boolean; send?: () => Promise<void>; host?: () => Promise<any> } = {}) {
  const registered: unknown[] = [];
  /** What the server was asked to withdraw, and what it says to it: `skipped` once the prompt is delivered. */
  const cancels = { asked: [] as string[], skipped: false, status: undefined as string | undefined, fails: false, error: "server down" };
  const sends: Array<{ conv: string; text: string; sender: string; clientId: string; listening: number }> = [];
  const h = makeScheduler(tasks, {
    claimResult: (t) => t,
    scheduler: {
      codexRunHost: opts.host ?? (async () => f.host),
      registerRun: async (run) => { registered.push(structuredClone(run)); return opts.register ? opts.register() : "conv-run-1"; },
    },
    sync: {
      cancelPendingMessage: async (id: string) => {
        cancels.asked.push(id);
        if (cancels.fails) throw new Error(cancels.error);
        return { skipped: cancels.skipped, status: cancels.status };
      },
      sendMessageToSession: async (conv: string, text: string, sender: string, clientId: string) => {
        await opts.send?.();
        sends.push({ conv, text, sender, clientId, listening: f.events.listenerCount("turnStarted") + f.events.listenerCount("turnCompleted") });
        return opts.reject ? null : `pending-${sends.length}`;
      },
    },
  });
  return { ...h, registered, sends, cancels };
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
    expect(s.scheduler.running.get("task-cp-1").appServer).toEqual({ conversationId: "conv-run-1", threadId: "thread-run-1", profile: "work", prompt: "queued", messageId: "pending-1" });
    expect(s.scheduler.running.get("task-cp-1").tmuxSession).toBe(profileRunPane("task-cp-1"));
    expect(fs.existsSync(promptFile("task-cp-1"))).toBe(false);
    s.scheduler.stop();
  });

  it("runs without memory when the session that set the trigger does, and does not start when that cannot be told", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-nm1", { created_by_conversation_id: "conv-nm-1" })]);
    Object.assign(s.syncService, { getProjectInfo: async (id: string) => ({ no_memory: id === "conv-nm-1" }) });
    await s.scheduler.poll();
    expect(f.starts).toEqual([expect.objectContaining({ config: expect.objectContaining(noMemorySwitches("codex").threadConfig ?? {}) })]);
    s.scheduler.stop();

    const g = fakeCodexRunHost();
    const u = setup(g, [profileTask("task-cp-nm2", { created_by_conversation_id: "conv-nm-2" })]);
    Object.assign(u.syncService, { getProjectInfo: async () => { throw new Error("server down"); } });
    await u.scheduler.poll();
    expect(g.starts).toEqual([]);
    expect(u.sends).toEqual([]);
    expect(JSON.stringify(u.calls.failed)).toContain(NO_MEMORY_UNKNOWN_RUN_TEXT);
    u.scheduler.stop();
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
    expect(s.cancels.asked).toEqual([]);
    expect(s.calls.failed).toEqual([{ taskId: "task-cp-5", error: "Exceeded max runtime (1min)" }]);
  });

  it("withdraws a prompt that never started a turn before it fails the run, so it is not delivered later", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-6")]);
    s.syncService.failTaskRun = async (taskId: string, _d: string, error: string) => { s.calls.failed.push({ taskId, error: `${error} after ${s.cancels.asked.length} cancel` }); };
    await s.scheduler.poll();
    skew += 3 * 60_000;
    await s.scheduler.checkTaskCompletion("task-cp-6");
    expect(s.cancels.asked).toEqual(["pending-1"]);
    expect(s.calls.failed).toEqual([{ taskId: "task-cp-6", error: expect.stringMatching(/first turn did not start.* after 1 cancel$/) }]);
  });

  it("goes on with a run whose prompt was delivered after all, and ends it with its turn", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-6b")]);
    s.cancels.skipped = true;
    await s.scheduler.poll();
    skew += 3 * 60_000;
    await s.scheduler.checkTaskCompletion("task-cp-6b");
    expect(s.cancels.asked).toEqual(["pending-1"]);
    expect(s.calls.failed).toEqual([]);
    expect(s.scheduler.running.size).toBe(1);
    f.turnStarted("thread-run-1", "turn-1");
    f.turnCompleted("thread-run-1", "turn-1", "completed");
    await settle(s, "task-cp-6b");
    expect(s.calls.completed).toEqual(["task-cp-6b"]);
    expect(s.calls.failed).toEqual([]);
  });

  it("does not fail a run while the server cannot say whether its prompt was withdrawn, and does once it can", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-6c")]);
    s.cancels.fails = true;
    await s.scheduler.poll();
    skew += 3 * 60_000;
    await s.scheduler.checkTaskCompletion("task-cp-6c");
    expect(s.calls.failed).toEqual([]);
    s.cancels.fails = false;
    await s.scheduler.checkTaskCompletion("task-cp-6c");
    expect(s.calls.failed).toHaveLength(1);
    expect(s.cancels.asked).toEqual(["pending-1", "pending-1"]);
  });

  it("ends a run whose thread is gone only after the grace from the loss, asks the server first, and touches no turn that comes after", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-7", { max_runtime_ms: 3_600_000 })]);
    await s.scheduler.poll();
    f.turnStarted("thread-run-1", "turn-1");
    skew += 20 * 60_000; // an old run
    f.liveConversations.clear();
    await s.scheduler.checkTaskCompletion("task-cp-7");
    expect(s.calls.failed).toEqual([]); // the loss is first seen now
    skew += 3 * 60_000;
    await s.scheduler.checkTaskCompletion("task-cp-7");
    expect(f.steps.filter((x) => x.startsWith("lastTurn"))).toEqual(["lastTurn conv-run-1"]);
    expect(s.calls.failed).toEqual([{ taskId: "task-cp-7", error: "Agent session ended" }]);
    expect(f.steps).toContain("settle conv-run-1");
    expect(f.steps.some((x) => x.startsWith("interrupt"))).toBe(false); // a thread that is not live is not resumed to be interrupted
    expect(s.cancels.asked).toEqual([]); // a turn ran: nothing is waiting to be delivered
    f.liveConversations.add("conv-run-1");
    f.turnStarted("thread-run-1", "turn-2"); // a person writes into the session afterwards
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.steps.some((x) => x.startsWith("interrupt"))).toBe(false);
  });

  it("interrupts a live turn of a run it fails, after the daemon's recovery of it is ended", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-7a", { max_runtime_ms: 60_000 })]);
    await s.scheduler.poll();
    f.turnStarted("thread-run-1", "turn-1");
    skew += 61_000;
    await s.scheduler.checkTaskCompletion("task-cp-7a");
    const order = f.steps.filter((x) => x.startsWith("settle") || x.startsWith("interrupt"));
    expect(order).toEqual(["settle conv-run-1", "interrupt thread-run-1 turn-1"]);
  });

  it("finishes a run whose turn ended while the daemon was down by asking the thread's server, and fails a thread it cannot ask", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-7c", { max_runtime_ms: 3_600_000 })]);
    await s.scheduler.poll();
    f.turnStarted("thread-run-1", "turn-1");
    f.liveConversations.clear();
    f.last = { status: "completed" };
    await s.scheduler.checkTaskCompletion("task-cp-7c");
    skew += 3 * 60_000;
    await s.scheduler.checkTaskCompletion("task-cp-7c");
    expect(s.calls.completed).toEqual(["task-cp-7c"]);
    expect(s.calls.failed).toEqual([]);
    const g = fakeCodexRunHost();
    const s2 = setup(g, [profileTask("task-cp-7d", { max_runtime_ms: 3_600_000 })]);
    await s2.scheduler.poll();
    g.turnStarted("thread-run-1", "turn-1");
    g.liveConversations.clear();
    await s2.scheduler.checkTaskCompletion("task-cp-7d");
    skew += 3 * 60_000;
    g.last = { status: "failed", message: "out of credit" };
    await s2.scheduler.checkTaskCompletion("task-cp-7d");
    expect(s2.calls.failed).toEqual([{ taskId: "task-cp-7d", error: "out of credit" }]);
  });

  it("does not fail a run for a thread that was gone for a moment and is back", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-7b", { max_runtime_ms: 3_600_000 })]);
    await s.scheduler.poll();
    f.turnStarted("thread-run-1", "turn-1");
    skew += 20 * 60_000;
    f.liveConversations.clear();
    await s.scheduler.checkTaskCompletion("task-cp-7b");
    f.liveConversations.add("conv-run-1");
    skew += 60_000;
    await s.scheduler.checkTaskCompletion("task-cp-7b");
    f.liveConversations.clear();
    skew += 90_000;
    await s.scheduler.checkTaskCompletion("task-cp-7b");
    expect(s.calls.failed).toEqual([]);
    expect(s.scheduler.running.size).toBe(1);
    s.scheduler.stop();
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

describe("a Codex profile run while it starts and as an older daemon would read its record", () => {
  it("keeps the firing's lease while the profile's server, the thread and the registration come first", async () => {
    const f = fakeCodexRunHost();
    const intervals: Array<() => void> = [];
    const real = globalThis.setInterval;
    const spy = spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => { if (ms === 60_000) intervals.push(fn); return (real as any)(fn, ms, ...rest); }) as any);
    const renewed: string[] = [];
    try {
      const s = setup(f, [profileTask("task-cp-30")], { register: async () => { for (const beat of intervals) beat(); return "conv-run-1"; } });
      (s.syncService as any).renewTaskLease = async (id: string) => { renewed.push(id); return true; };
      await s.scheduler.poll();
      expect(renewed).toEqual(["task-cp-30"]);
      expect(s.calls.failed).toEqual([]);
      s.scheduler.stop();
    } finally {
      spy.mockRestore();
    }
  });

  it("holds a run whose prompt went out without an answer, and sends it again under its id at the next beat", async () => {
    const f = fakeCodexRunHost();
    let down = true;
    const s = setup(f, [profileTask("task-cp-31")], { send: async () => { if (down) throw new Error("no answer"); } });
    s.scheduler.retryDelaysMs = [];
    await s.scheduler.poll();
    expect(s.calls.failed).toEqual([]);
    expect(s.scheduler.running.get("task-cp-31").appServer.prompt).toBe("created");
    expect(fs.existsSync(promptFile("task-cp-31"))).toBe(true);
    down = false;
    await s.scheduler.checkTaskCompletion("task-cp-31");
    expect(s.sends).toEqual([expect.objectContaining({ clientId: "run-prompt:task-cp-31:thread-run-1" })]);
    expect(s.scheduler.running.get("task-cp-31").appServer).toMatchObject({ prompt: "queued", messageId: "pending-1" });
    expect(fs.existsSync(promptFile("task-cp-31"))).toBe(false);
    s.scheduler.stop();
  });

  it("saves a name no pane has, so an older daemon that adopts the record asks tmux for nothing it has", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-32")]);
    await s.scheduler.poll();
    const saved = JSON.parse(fs.readFileSync(`${dir}/trigger-runs.json`, "utf8")).runs[0];
    expect(saved.taskId).toBe("task-cp-32");
    expect(saved.tmuxSession).toBe("codecast-cx-task-cp-32-no-pane");
    // What main's checkTaskCompletion asks of tmux for this record, with another session alive on the (private test) server.
    expect((await tmuxRunAsync(["new-session", "-d", "-s", "cx-other-session", "sleep 120"])).status).toBe(0);
    try {
      const asked = await tmuxRunAsync(["has-session", "-t", saved.tmuxSession]);
      expect(asked.status).not.toBe(0);
      expect(isTmuxSessionMissingError(asked)).toBe(true);
      expect((await tmuxRunAsync(["has-session", "-t", "cx-other-session"])).status).toBe(0);
    } finally {
      await tmuxRunAsync(["kill-session", "-t", "=cx-other-session"]);
      s.scheduler.stop();
    }
  });
});

describe("a Codex profile run and the end of its withdrawn prompt", () => {
  it("ends at once when the server refuses the withdrawal for good, and counts a prompt it says is already cancelled as withdrawn", async () => {
    for (const how of ["gone", "cancelled"]) {
      const f = fakeCodexRunHost();
      const s = setup(f, [profileTask(`task-cp-4${how}`)]);
      if (how === "gone") { s.cancels.fails = true; s.cancels.error = "Message not found"; } else { s.cancels.skipped = true; s.cancels.status = "cancelled"; }
      await s.scheduler.poll();
      skew += 3 * 60_000;
      await s.scheduler.checkTaskCompletion(`task-cp-4${how}`);
      expect(s.calls.failed).toHaveLength(1);
      expect(s.scheduler.running.size).toBe(0);
    }
  });

  it("tries an unanswered withdrawal again until the cap and its grace have passed, and then fails the run anyway", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-41", { max_runtime_ms: 60_000 })]);
    s.cancels.fails = true;
    await s.scheduler.poll();
    skew += 3 * 60_000;
    await s.scheduler.checkTaskCompletion("task-cp-41");
    skew += 60_000;
    await s.scheduler.checkTaskCompletion("task-cp-41");
    expect(s.calls.failed).toEqual([]);
    skew += 5 * 60_000;
    await s.scheduler.checkTaskCompletion("task-cp-41");
    expect(s.calls.failed).toHaveLength(1);
    expect(s.cancels.asked.length).toBe(3);
  });

  it("says what is true of a prompt it could not withdraw: that, and not that it was delivered", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-42")]);
    s.cancels.skipped = true;
    s.cancels.status = "delivered";
    await s.scheduler.poll();
    skew += 3 * 60_000;
    await s.scheduler.checkTaskCompletion("task-cp-42");
    skew += 3 * 60_000;
    await s.scheduler.checkTaskCompletion("task-cp-42");
    expect(s.calls.failed).toEqual([{ taskId: "task-cp-42", error: expect.stringContaining("could not be withdrawn") }]);
  });

  it("does not send a prompt again only to learn its message when it fails a run whose send was never answered", async () => {
    const f = fakeCodexRunHost();
    let attempts = 0;
    const s = setup(f, [profileTask("task-cp-43", { max_runtime_ms: 60_000 })], { send: async () => { attempts++; throw new Error("no answer"); } });
    s.scheduler.retryDelaysMs = [];
    await s.scheduler.poll();
    expect(attempts).toBe(1);
    skew += 61_000;
    await s.scheduler.checkTaskCompletion("task-cp-43");
    expect(attempts).toBe(2); // the beat's own try, and no more
    expect(s.cancels.asked).toEqual([]);
    expect(s.calls.failed).toEqual([{ taskId: "task-cp-43", error: "Exceeded max runtime (1min)" }]);
  });
});

describe("a Codex profile run a restarted daemon finds, with what the watch saved", () => {
  const FILE = () => `${dir}/trigger-runs.json`;
  const savedRun = () => JSON.parse(fs.readFileSync(FILE(), "utf8")).runs[0];
  /** The daemon restarts: a new scheduler, a new host, and the run its predecessor saved. */
  const restart = async (before: ReturnType<typeof setup>, f: FakeCodexRunHost, opts: Parameters<typeof setup>[2] = {}) => {
    const run = savedRun();
    before.scheduler.stop();
    const after = setup(f, [], opts);
    after.scheduler.adoptRun(run);
    await pollUntil(async () => { const w = (await after.scheduler.profileRuns()).watches.get(run.taskId); return !!(w?.host || w?.failure) && !w.busy; }, "the adoption");
    return after;
  };

  it("keeps how the turn ended, so a restart inside the confirm time still ends the run as the turn did", async () => {
    for (const [status, message] of [["completed", undefined], ["failed", "out of credit"]] as const) {
      const id = `task-cp-5${status}`;
      const f = fakeCodexRunHost();
      const s = setup(f, [profileTask(id)]);
      await s.scheduler.poll();
      f.turnStarted("thread-run-1", "turn-1");
      f.turnCompleted("thread-run-1", "turn-1", status, message);
      expect(savedRun().appServer).toMatchObject({ seen: true, ended: { status } });
      const g = fakeCodexRunHost(); // the thread is not live in the new daemon: its turn is over and nothing resumes it
      const after = await restart(s, g);
      skew += FINISH_CONFIRM_MS + 1;
      await after.scheduler.checkTaskCompletion(id);
      if (status === "completed") expect(after.calls.completed).toEqual([id]);
      else expect(after.calls.failed).toEqual([{ taskId: id, error: "out of credit" }]);
      expect(g.steps.some((x) => x.startsWith("interrupt"))).toBe(false);
    }
  });

  it("takes the end back when a turn follows it, in the record too", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-51")]);
    await s.scheduler.poll();
    f.turnStarted("thread-run-1", "turn-1");
    f.turnCompleted("thread-run-1", "turn-1", "completed");
    f.turnStarted("thread-run-1", "turn-2");
    expect(savedRun().appServer.ended).toBeUndefined();
    expect(savedRun().appServer.seen).toBe(true);
    s.scheduler.stop();
  });

  it("finds a turn that ended while the daemon was down by asking the thread's server, and one it cannot ask fails with the cause", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-52", { max_runtime_ms: 3_600_000 })]);
    await s.scheduler.poll();
    f.turnStarted("thread-run-1", "turn-1"); // the daemon goes down with the turn running
    const g = fakeCodexRunHost();
    g.last = { status: "completed" };
    const after = await restart(s, g);
    await after.scheduler.checkTaskCompletion("task-cp-52");
    skew += 3 * 60_000;
    await after.scheduler.checkTaskCompletion("task-cp-52");
    expect(g.steps).toContain("lastTurn conv-run-1");
    expect(after.calls.completed).toEqual(["task-cp-52"]);
  });

  it("fails a queued run whose thread never comes back and whose server does not know it, withdrawing its prompt", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-53", { max_runtime_ms: 3_600_000 })]);
    await s.scheduler.poll();
    const g = fakeCodexRunHost(); // not live, and its server knows no turn
    const after = await restart(s, g);
    await after.scheduler.checkTaskCompletion("task-cp-53");
    skew += 3 * 60_000;
    await after.scheduler.checkTaskCompletion("task-cp-53");
    expect(after.cancels.asked).toEqual(["pending-1"]);
    expect(after.calls.failed).toEqual([{ taskId: "task-cp-53", error: "Agent session ended" }]);
  });

  it("sends a failure found at adoption through the same end: the prompt withdrawn first", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-54")]);
    await s.scheduler.poll();
    const after = await restart(s, f, { host: async () => { throw new Error("no app-server"); } });
    await after.scheduler.checkTaskCompletion("task-cp-54");
    expect(after.cancels.asked).toEqual(["pending-1"]);
    expect(after.calls.failed).toEqual([{ taskId: "task-cp-54", error: expect.stringContaining("could not be picked up") }]);
  });
});

describe("a Codex profile run and a daemon that shuts down", () => {
  const FILE = () => `${dir}/trigger-runs.json`;
  const restartOn = async (before: ReturnType<typeof setup>, g: FakeCodexRunHost) => {
    const run = JSON.parse(fs.readFileSync(FILE(), "utf8")).runs[0];
    before.scheduler.stop();
    const after = setup(g, []);
    after.scheduler.adoptRun(run);
    await pollUntil(async () => { const w = (await after.scheduler.profileRuns()).watches.get(run.taskId); return !!(w?.host || w?.failure); }, "the adoption");
    return after;
  };

  it("does not take a turn the shutdown interrupted for the run's end: the recovery's turn after the restart finishes it", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-70", { max_runtime_ms: 3_600_000 })]);
    await s.scheduler.poll();
    f.turnStarted("thread-run-1", "turn-1");
    f.shuttingDown = true;
    f.turnCompleted("thread-run-1", "turn-1", "interrupted");
    expect(JSON.parse(fs.readFileSync(FILE(), "utf8")).runs[0].appServer).toMatchObject({ seen: true });
    expect(JSON.parse(fs.readFileSync(FILE(), "utf8")).runs[0].appServer.ended).toBeUndefined();
    const g = fakeCodexRunHost();
    const after = await restartOn(s, g);
    skew += FINISH_CONFIRM_MS + 1;
    await after.scheduler.checkTaskCompletion("task-cp-70");
    expect(after.calls.failed).toEqual([]);
    expect(after.scheduler.running.size).toBe(1);
    g.liveConversations.add("conv-run-1"); // the daemon's recovery resumes the thread, and continues the turn a little later
    g.turnStarted("thread-run-1", "turn-2");
    g.turnCompleted("thread-run-1", "turn-2", "completed");
    skew += FINISH_CONFIRM_MS + 1;
    await after.scheduler.checkTaskCompletion("task-cp-70");
    expect(after.calls.completed).toEqual(["task-cp-70"]);
    expect(after.calls.failed).toEqual([]);
  });

  it("still ends the run for a turn a person stopped while the daemon was up", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-71")]);
    await s.scheduler.poll();
    f.turnStarted("thread-run-1", "turn-1");
    f.turnCompleted("thread-run-1", "turn-1", "interrupted");
    await settle(s, "task-cp-71");
    expect(s.calls.failed).toEqual([{ taskId: "task-cp-71", error: "The run was stopped before it finished" }]);
  });

  it("leaves an interrupted end it finds at adoption to the recovery and the server: a kill can come before the shutdown flag", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-72", { max_runtime_ms: 3_600_000 })]);
    await s.scheduler.poll();
    f.turnStarted("thread-run-1", "turn-1");
    f.turnCompleted("thread-run-1", "turn-1", "interrupted"); // saved as the end: the flag was not set yet
    expect(JSON.parse(fs.readFileSync(FILE(), "utf8")).runs[0].appServer.ended.status).toBe("interrupted");
    const g = fakeCodexRunHost();
    g.liveConversations.add("conv-run-1");
    const after = await restartOn(s, g);
    skew += FINISH_CONFIRM_MS + 1;
    await after.scheduler.checkTaskCompletion("task-cp-72");
    expect(after.calls.failed).toEqual([]);
    g.turnStarted("thread-run-1", "turn-2");
    g.turnCompleted("thread-run-1", "turn-2", "completed");
    skew += FINISH_CONFIRM_MS + 1;
    await after.scheduler.checkTaskCompletion("task-cp-72");
    expect(after.calls.completed).toEqual(["task-cp-72"]);
  });
});

describe("a Codex profile run the scheduler let go", () => {
  it("is not taken up by the scheduler when its hold comes for a task it is neither running nor starting", async () => {
    const s = setup(fakeCodexRunHost(), []);
    (await s.scheduler.profileRuns()).d.hold({ taskId: "task-cp-79", startedAt: Date.now(), maxRuntimeMs: 1000, appServer: { conversationId: "c", threadId: "t", profile: "work", prompt: "queued" } });
    expect(s.scheduler.running.size).toBe(0);
  });

  it("is not held again by an answer that comes late, and stopping the scheduler stops its watches", async () => {
    const f = fakeCodexRunHost();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const s = setup(f, [profileTask("task-cp-80"), profileTask("task-cp-81")], { send: () => gate });
    const polled = s.scheduler.poll();
    await pollUntil(() => s.scheduler.running.size === 2, "both runs held");
    s.scheduler.cleanupTask("task-cp-80"); // its lease was lost
    expect(s.scheduler.running.has("task-cp-80")).toBe(false);
    release();
    await polled;
    await pollUntil(() => s.sends.length === 2, "both sends answered");
    expect(s.scheduler.running.has("task-cp-80")).toBe(false);
    expect(s.scheduler.running.has("task-cp-81")).toBe(true);
    s.scheduler.stop();
    await pollUntil(() => f.events.listenerCount("turnStarted") === 0, "the watches to stop");
    expect(f.events.listenerCount("turnCompleted")).toBe(0);
  });
});

describe("a Codex profile run whose firing is taken back while it starts", () => {
  it("sends no prompt and lets the run go, without failing the firing that is no longer its own", async () => {
    const f = fakeCodexRunHost();
    const intervals: Array<() => void> = [];
    const real = globalThis.setInterval;
    const spy = spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => { if (ms === 60_000) intervals.push(fn); return (real as any)(fn, ms, ...rest); }) as any);
    try {
      const s = setup(f, [profileTask("task-cp-60")], { register: async () => { for (const beat of intervals) beat(); await new Promise((resolve) => setTimeout(resolve, 10)); return "conv-run-1"; } });
      (s.syncService as any).renewTaskLease = async () => false;
      await s.scheduler.poll();
      expect(s.sends).toEqual([]);
      expect(s.calls.failed).toEqual([]);
      expect(s.scheduler.running.size).toBe(0);
      expect(fs.existsSync(promptFile("task-cp-60"))).toBe(false);
    } finally {
      spy.mockRestore();
    }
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
    s.scheduler.adoptRun(held(record("queued")));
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
    s.scheduler.adoptRun(held(record("created")));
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
    s.scheduler.adoptRun(held(record("created")));
    await pollUntil(() => f.events.listenerCount("turnCompleted") === 1, "the watch");
    await s.scheduler.checkTaskCompletion("task-cp-20");
    expect(s.calls.failed).toEqual([{ taskId: "task-cp-20", error: expect.stringContaining("could not tell whether it was") }]);
    expect(s.sends).toEqual([]);
    expect(s.scheduler.running.size).toBe(0);
  });
});
