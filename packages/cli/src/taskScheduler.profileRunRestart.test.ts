import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "fs";
import { dir, installSchedulerHarness } from "./test-helpers/taskSchedulerHarness.js";
import { codexMachine, type CodexMachine } from "./test-helpers/codexProfileHomes.js";
import { fakeCodexRunHost, type FakeCodexRunHost } from "./test-helpers/codexRunHost.js";
import { profileTask, setup } from "./test-helpers/profileRunScheduler.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { FINISH_CONFIRM_MS } from "./taskScheduler.js";

// What a restarted daemon does with a trigger's Codex profile run its predecessor left: a turn that ended meanwhile ends
// the run once, whichever way the daemon learns of it, so its prompt is never paid for twice.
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

const settle = async (s: ReturnType<typeof setup>, id: string) => { skew += FINISH_CONFIRM_MS + 1; await s.scheduler.checkTaskCompletion(id); };

describe("a Codex profile run a restarted daemon finds, with what the watch saved", () => {
  const FILE = () => `${dir}/trigger-runs.json`;
  const savedRun = () => JSON.parse(fs.readFileSync(FILE(), "utf8")).runs[0];
  /** The daemon restarts: a new scheduler, a new host, and the run its predecessor saved. */
  const restart = async (before: ReturnType<typeof setup>, f: FakeCodexRunHost, opts: Parameters<typeof setup>[2] = {}) => {
    const run = savedRun();
    before.scheduler.stop();
    const after = setup(f, [], opts);
    after.scheduler.adoptRun(run);
    await pollUntil(async () => { const w = (await after.scheduler.profileRuns()).watches.get(run.taskId); return !!(w?.host || w?.noHost) && !w.asking; }, "the adoption");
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

  it.each([
    ["completed", undefined], ["failed", "out of credit"], ["interrupted", undefined],
  ] as const)("ends a run whose turn the daemon's recovery found %s with its thread live again, at the next beat and once", async (status, message) => {
    const id = `task-cp-55${status}`;
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask(id, { max_runtime_ms: 3_600_000 })]);
    await s.scheduler.poll();
    f.turnStarted("thread-run-1", "turn-1"); // the daemon goes down with the turn running, and it ends meanwhile
    const g = fakeCodexRunHost();
    g.liveConversations.add("conv-run-1");
    const after = await restart(s, g);
    await after.scheduler.checkTaskCompletion(id);
    expect([after.calls.completed, after.calls.failed]).toEqual([[], []]); // the recovery has not said yet
    g.recoveredEnds.set("conv-run-1", { status, message });
    await after.scheduler.checkTaskCompletion(id);
    await after.scheduler.checkTaskCompletion(id);
    if (status === "completed") expect([after.calls.completed, after.calls.failed]).toEqual([[id], []]);
    else expect([after.calls.completed, after.calls.failed]).toEqual([[], [{ taskId: id, error: message ?? "The run was stopped before it finished" }]]);
    expect(g.steps.some((x) => x.startsWith("interrupt") || x.startsWith("lastTurn"))).toBe(false);
  });

  it("asks the thread's server before it fails a run for its cap after an outage longer than it", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-56", { max_runtime_ms: 60_000 })]);
    await s.scheduler.poll();
    f.turnStarted("thread-run-1", "turn-1");
    skew += 3_600_000;
    const g = fakeCodexRunHost();
    g.last = { status: "completed" };
    const after = await restart(s, g);
    await after.scheduler.checkTaskCompletion("task-cp-56");
    expect([after.calls.completed, after.calls.failed]).toEqual([["task-cp-56"], []]);
  });

  it("keeps asking for a host that is not ready, and follows the run once it is", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-57", { max_runtime_ms: 3_600_000 })]);
    await s.scheduler.poll();
    f.turnStarted("thread-run-1", "turn-1");
    const g = fakeCodexRunHost();
    let ready = false;
    const after = await restart(s, g, { host: async () => { if (!ready) throw new Error("no app-server"); return g.host; } });
    skew += 10 * 60_000;
    await after.scheduler.checkTaskCompletion("task-cp-57");
    expect(after.calls.failed).toEqual([]);
    ready = true;
    await pollUntil(async () => {
      await after.scheduler.checkTaskCompletion("task-cp-57");
      return !!(await after.scheduler.profileRuns()).watches.get("task-cp-57")?.host;
    }, "the host");
    g.liveConversations.add("conv-run-1");
    g.turnStarted("thread-run-1", "turn-2");
    g.turnCompleted("thread-run-1", "turn-2", "completed");
    await settle(after, "task-cp-57");
    expect([after.calls.completed, after.calls.failed]).toEqual([["task-cp-57"], []]);
  });

  it("fails a run whose host never comes at its cap, not before it was asked for a while: the prompt withdrawn and the recovery ended first", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-54", { max_runtime_ms: 60_000 })]);
    await s.scheduler.poll();
    skew += 3_600_000; // the cap passed while the daemon was down
    const g = fakeCodexRunHost();
    const after = await restart(s, g, { host: async () => { throw new Error("no app-server"); } });
    await after.scheduler.checkTaskCompletion("task-cp-54");
    expect(after.calls.failed).toEqual([]);
    skew += 3 * 60_000;
    await pollUntil(async () => { await after.scheduler.checkTaskCompletion("task-cp-54"); return after.calls.failed.length > 0; }, "the failure");
    expect(after.cancels.asked).toEqual(["pending-1"]);
    expect(g.steps).toContain("settle conv-run-1");
    expect(after.calls.failed).toEqual([{ taskId: "task-cp-54", error: expect.stringContaining("could not be picked up") }]);
  });

  it("does not listen for a run let go while its host was asked for", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-cp-58")]);
    await s.scheduler.poll();
    const run = savedRun();
    s.scheduler.stop();
    const g = fakeCodexRunHost();
    const gate = Promise.withResolvers<void>();
    let asked = false;
    const after = setup(g, [], { host: async () => { asked = true; await gate.promise; return g.host; } });
    after.scheduler.adoptRun(run);
    await pollUntil(async () => asked, "the ask");
    after.scheduler.stop();
    gate.resolve();
    await Bun.sleep(5);
    expect(g.events.listenerCount("turnStarted") + g.events.listenerCount("turnCompleted")).toBe(0);
  });
});

describe("a Codex profile run and a daemon that shuts down", () => {
  const FILE = () => `${dir}/trigger-runs.json`;
  const restartOn = async (before: ReturnType<typeof setup>, g: FakeCodexRunHost) => {
    const run = JSON.parse(fs.readFileSync(FILE(), "utf8")).runs[0];
    before.scheduler.stop();
    const after = setup(g, []);
    after.scheduler.adoptRun(run);
    await pollUntil(async () => { const w = (await after.scheduler.profileRuns()).watches.get(run.taskId); return !!(w?.host || w?.noHost); }, "the adoption");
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
