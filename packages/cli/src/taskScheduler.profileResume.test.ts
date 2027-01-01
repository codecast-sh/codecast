import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "fs";
import { dir, installSchedulerHarness } from "./test-helpers/taskSchedulerHarness.js";
import { codexMachine, type CodexMachine } from "./test-helpers/codexProfileHomes.js";
import { fakeCodexRunHost, type FakeCodexRunHost } from "./test-helpers/codexRunHost.js";
import { parkedProfileTask, profileTask, setup } from "./test-helpers/profileRunScheduler.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { FINISH_CONFIRM_MS } from "./taskScheduler.js";
import { isPinFailure, runSummaryForOthers } from "@codecast/shared/contracts/triggerAgent";
import { isTriggerFrameOf } from "@codecast/shared/contracts";

// A trigger's Codex run under a profile that stopped at a usage limit goes on in its own thread. A thread that cannot be
// taken up fails the firing with the reason and is left as it is: a run that did half its work would do it twice on a new one.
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
/** The daemon holds the parked thread, as it does one a restart left for its recovery. */
const withThread = () => { const f = fakeCodexRunHost({ threadId: "thread-parked" }); f.savedConversations.add("conv-parked"); return f; };
const FILE = () => `${dir}/trigger-runs.json`;
const savedRun = () => JSON.parse(fs.readFileSync(FILE(), "utf8")).runs[0];
const RESUME_ID = "run-resume:task-pr-1:thread-parked:3";

describe("a Codex profile run parked at a usage limit, claimed again", () => {
  it("goes on in its own thread: no thread is started, no conversation is made, and its frame is queued once under the firing's id, listening first", async () => {
    const f = withThread();
    const s = setup(f, [parkedProfileTask("task-pr-1")]);
    await s.scheduler.poll();
    expect(s.calls.failed).toEqual([]);
    expect(f.starts).toEqual([]);
    expect(s.registered).toEqual([]);
    expect(f.steps).toContain("ready conv-parked");
    expect(s.sends).toEqual([{ conv: "conv-parked", text: expect.stringContaining("do the thing"), sender: "scheduler", clientId: RESUME_ID, listening: 2 }]);
    expect(s.scheduler.running.get("task-pr-1").appServer).toEqual({ conversationId: "conv-parked", threadId: "thread-parked", profile: "work", prompt: "queued", messageId: "pending-1", resumed: true, clientId: RESUME_ID });
    s.scheduler.stop();
  });

  it("sends the frame the server knows as this trigger's own, so its look at the thread never takes it for another driver's continue", async () => {
    const f = withThread();
    const s = setup(f, [parkedProfileTask("task-pr-1")]);
    await s.scheduler.poll();
    expect(isTriggerFrameOf(s.sends[0].text, "task-pr-1")).toBe(true);
    expect(isTriggerFrameOf(s.sends[0].text, "task-pr-2")).toBe(false);
    s.scheduler.stop();
  });

  it("a frame the server refuses after the resume was recorded fails the firing without naming the thread, so the retry goes on in it", async () => {
    const f = withThread();
    const s = setup(f, [parkedProfileTask("task-pr-1")], { reject: true });
    await s.scheduler.poll();
    expect(s.failedWith).toEqual([{ taskId: "task-pr-1", thread: undefined }]);
    expect(s.calls.failed[0].error).toContain("could not be queued");
    expect(f.starts).toEqual([]);
    expect(s.scheduler.running.size).toBe(0);
  });

  it("is not ended by the turn that hit the limit: the recovery's word on the old turn is not the run's end", async () => {
    const f = withThread();
    f.recoveredEnds.set("conv-parked", { status: "failed", message: "You've hit your usage limit" });
    f.last = { status: "failed", message: "You've hit your usage limit" };
    const s = setup(f, [parkedProfileTask("task-pr-1", { max_runtime_ms: 60_000 })]);
    await s.scheduler.poll();
    await settle(s, "task-pr-1");
    expect([s.calls.completed, s.calls.failed]).toEqual([[], []]);
    f.recoveredEnds.delete("conv-parked"); // a turn that starts wipes the recovery's word, as the daemon's record does
    f.turnStarted("thread-parked", "turn-9");
    f.turnCompleted("thread-parked", "turn-9", "completed");
    await settle(s, "task-pr-1");
    expect([s.calls.completed, s.calls.failed]).toEqual([["task-pr-1"], []]);
    s.scheduler.stop();
  });

  it("does not take the old turn's end from the thread's server when the run is lost past its cap, before its own turn was seen", async () => {
    const f = withThread();
    f.last = { status: "completed" };
    const s = setup(f, [parkedProfileTask("task-pr-1", { max_runtime_ms: 60_000 })]);
    await s.scheduler.poll();
    skew += 3_600_000;
    await s.scheduler.checkTaskCompletion("task-pr-1");
    expect(s.calls.completed).toEqual([]);
    expect(s.calls.failed).toEqual([{ taskId: "task-pr-1", error: expect.stringContaining("Exceeded max runtime") }]);
    expect(f.steps.some((x) => x.startsWith("lastTurn"))).toBe(false);
  });

  it("fails with its own turn's error, naming the thread, once a turn of the resume was seen", async () => {
    const f = withThread();
    const s = setup(f, [parkedProfileTask("task-pr-1")]);
    await s.scheduler.poll();
    f.turnStarted("thread-parked", "turn-9");
    f.turnCompleted("thread-parked", "turn-9", "failed", "boom");
    await settle(s, "task-pr-1");
    expect(s.calls.failed).toEqual([{ taskId: "task-pr-1", error: "boom" }]);
    expect(s.failedWith).toEqual([{ taskId: "task-pr-1", thread: "thread-parked" }]);
  });

  it("withdraws a frame that never started a turn and fails without naming the thread, so the retry goes on in it", async () => {
    const f = withThread();
    const s = setup(f, [parkedProfileTask("task-pr-1")]);
    await s.scheduler.poll();
    skew += 3 * 60_000;
    await s.scheduler.checkTaskCompletion("task-pr-1");
    expect(s.cancels.asked).toEqual(["pending-1"]);
    expect(s.calls.failed).toEqual([{ taskId: "task-pr-1", error: expect.stringContaining("first turn did not start") }]);
    expect(s.failedWith).toEqual([{ taskId: "task-pr-1", thread: undefined }]);
  });

  it("names no thread either when the frame could not be withdrawn, since it may have landed and no turn was seen", async () => {
    const f = withThread();
    const s = setup(f, [parkedProfileTask("task-pr-1")]);
    s.cancels.skipped = true; // delivered after all
    await s.scheduler.poll();
    skew += 3 * 60_000;
    await s.scheduler.checkTaskCompletion("task-pr-1");
    expect(s.calls.failed).toEqual([]);
    skew += 3 * 60_000;
    await s.scheduler.checkTaskCompletion("task-pr-1");
    expect(s.calls.failed).toEqual([{ taskId: "task-pr-1", error: expect.stringContaining("could not be withdrawn") }]);
    expect(s.failedWith).toEqual([{ taskId: "task-pr-1", thread: undefined }]);
  });

  it("a first run that never got its turn still names its thread: only a resume leaves its thread for the retry", async () => {
    const f = fakeCodexRunHost();
    const s = setup(f, [profileTask("task-pr-2")]);
    await s.scheduler.poll();
    skew += 3 * 60_000;
    await s.scheduler.checkTaskCompletion("task-pr-2");
    expect(s.failedWith).toEqual([{ taskId: "task-pr-2", thread: "thread-run-1" }]);
  });
});

describe("a parked Codex profile run whose thread cannot be taken up", () => {
  const cases: Array<[string, (f: FakeCodexRunHost) => void, Record<string, unknown>, string]> = [
    ["the thread is not on this machine", () => {}, {}, "thread is not on this machine"],
    ["the profile's server is not ready", (f) => { f.fail.noServer = true; }, {}, "could not be brought up"],
    ["the daemon's recovery does not bring the saved thread back", (f) => { f.fail.staysSaved = true; }, {}, "could not be resumed"],
    ["the server refuses it (the run's thread moved to another profile or machine)", () => {}, { parked_run_refusal: "The run's thread is on another machine, so it was not continued and nothing was started in its place. The run was not started on another account: a pin is a choice about who pays" }, "another machine"],
    ["the server did not name the session", () => {}, { parked_run_conversation_id: undefined }, "did not say which session"],
  ];
  it.each(cases)("fails the firing with the reason when %s, and starts, creates and sends nothing", async (_name, arrange, extra, reason) => {
    const f = fakeCodexRunHost({ threadId: "thread-parked" });
    if (!_name.startsWith("the thread is not")) f.savedConversations.add("conv-parked");
    arrange(f);
    const s = setup(f, [parkedProfileTask("task-pr-3", extra)]);
    await s.scheduler.poll();
    expect(s.failedWith).toEqual([{ taskId: "task-pr-3", thread: undefined }]);
    expect(s.calls.failed[0].error).toContain(reason);
    expect(s.calls.failed[0].error).toContain("nothing was started in its place");
    // Where the thread is, not whose: no pin failure, so every reader gets the true reason as it stands.
    expect(isPinFailure(s.calls.failed[0].error)).toBe(false);
    expect(runSummaryForOthers(s.calls.failed[0].error, { codex_profile: "work", last_run_failed: true })).toBe(s.calls.failed[0].error);
    expect(s.calls.failed[0].error).not.toContain("work");
    expect(f.starts).toEqual([]);
    expect(s.registered).toEqual([]);
    expect(s.sends).toEqual([]);
    expect(f.steps.some((x) => x.startsWith("interrupt") || x.startsWith("settle"))).toBe(false);
    expect(s.scheduler.running.size).toBe(0);
    expect(fs.existsSync(FILE()) ? JSON.parse(fs.readFileSync(FILE(), "utf8")).runs : []).toEqual([]);
  });

  it("a retry of the firing finds the thread once it came back, and resumes it then", async () => {
    const f = withThread();
    f.fail.staysSaved = true;
    const s = setup(f, [parkedProfileTask("task-pr-3")]);
    await s.scheduler.poll();
    expect(s.failedWith).toEqual([{ taskId: "task-pr-3", thread: undefined }]);
    expect(s.sends).toEqual([]);
    expect(fs.existsSync(FILE()) ? JSON.parse(fs.readFileSync(FILE(), "utf8")).runs : []).toEqual([]);
    f.fail.staysSaved = false; // the recovery's next try worked
    await s.scheduler.poll();
    expect(s.failedWith).toHaveLength(1);
    expect(s.sends).toEqual([expect.objectContaining({ conv: "conv-parked", clientId: "run-resume:task-pr-3:thread-parked:3" })]);
    s.scheduler.stop();
  });

  it("fails a profile the machine no longer has, the same way", async () => {
    const f = withThread();
    const s = setup(f, [parkedProfileTask("task-pr-3", { codex_profile: "gone" })]);
    await s.scheduler.poll();
    expect(s.failedWith).toEqual([{ taskId: "task-pr-3", thread: undefined }]);
    expect(isPinFailure(s.calls.failed[0].error)).toBe(true); // this one names the profile: only its owner reads it
    expect(f.starts).toEqual([]);
    expect(s.sends).toEqual([]);
  });
});

describe("a resumed Codex profile run and a daemon restart, at each step", () => {
  /** The daemon restarts: a new scheduler on a new host, and the run its predecessor saved. */
  const restart = async (before: ReturnType<typeof setup>, g: FakeCodexRunHost, opts: Parameters<typeof setup>[2] = {}) => {
    const run = savedRun();
    before.scheduler.stop();
    const after = setup(g, [], opts);
    after.scheduler.adoptRun(run);
    await pollUntil(async () => { const w = (await after.scheduler.profileRuns()).watches.get(run.taskId); return !!(w?.host || w?.noHost) && !w.asking; }, "the adoption");
    return after;
  };

  it("saved as created, the frame is sent by the next daemon under the same id, once", async () => {
    const f = withThread();
    let down = true;
    const s = setup(f, [parkedProfileTask("task-pr-1")], { send: async () => { if (down) throw new Error("no answer"); } });
    s.scheduler.retryDelaysMs = [];
    await s.scheduler.poll();
    expect(savedRun().appServer).toMatchObject({ prompt: "created", resumed: true, clientId: RESUME_ID });
    down = false;
    const g = withThread();
    const after = await restart(s, g);
    await pollUntil(() => after.sends.length === 1, "the frame");
    expect(after.sends[0]).toMatchObject({ conv: "conv-parked", clientId: RESUME_ID, listening: 2 });
    await pollUntil(() => after.scheduler.running.get("task-pr-1")?.appServer?.prompt === "queued", "the record");
    await after.scheduler.checkTaskCompletion("task-pr-1");
    await after.scheduler.checkTaskCompletion("task-pr-1");
    expect(after.sends).toHaveLength(1);
    expect(g.starts).toEqual([]);
    after.scheduler.stop();
  });

  it("saved as queued, the next daemon sends nothing and watches the thread", async () => {
    const f = withThread();
    const s = setup(f, [parkedProfileTask("task-pr-1", { max_runtime_ms: 3_600_000 })]);
    await s.scheduler.poll();
    expect(savedRun().appServer.prompt).toBe("queued");
    const g = withThread();
    const after = await restart(s, g);
    g.liveConversations.add("conv-parked");
    g.turnStarted("thread-parked", "turn-9");
    g.turnCompleted("thread-parked", "turn-9", "completed");
    await settle(after, "task-pr-1");
    expect(after.sends).toEqual([]);
    expect(after.calls.completed).toEqual(["task-pr-1"]);
    expect(g.starts).toEqual([]);
  });

  it("went down after the frame was sent and before its record: the next daemon sends it again under the same id, which the server answers with the first", async () => {
    const f = withThread();
    const s = setup(f, [parkedProfileTask("task-pr-1")], { send: async () => { throw new Error("no answer"); } });
    s.scheduler.retryDelaysMs = [];
    await s.scheduler.poll();
    expect(savedRun().appServer.prompt).toBe("created");
    const after = await restart(s, withThread());
    await pollUntil(() => after.sends.length === 1, "the frame");
    expect(after.sends[0].clientId).toBe(RESUME_ID);
    after.scheduler.stop();
  });

  it("withdraws the frame of a resume it adopted that started no turn, and fails it without the thread", async () => {
    const f = withThread();
    const s = setup(f, [parkedProfileTask("task-pr-1", { max_runtime_ms: 3_600_000 })]);
    await s.scheduler.poll();
    const g = withThread();
    g.liveConversations.add("conv-parked");
    const after = await restart(s, g);
    await after.scheduler.checkTaskCompletion("task-pr-1");
    skew += 3 * 60_000;
    await after.scheduler.checkTaskCompletion("task-pr-1");
    expect(after.cancels.asked).toEqual(["pending-1"]);
    expect(after.failedWith).toEqual([{ taskId: "task-pr-1", thread: undefined }]);
  });
});
