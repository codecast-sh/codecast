import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { governor } from "./loadGovernor";
import { api, internal } from "../../convex/convex/_generated/api";
import { precheckFingerprint } from "./precheckRunner";
import { TOKEN, world } from "../../convex/convex/workQueue.testkit";
import { dir, installSchedulerHarness, makeScheduler } from "./test-helpers/taskSchedulerHarness";

installSchedulerHarness();
afterEach(() => setSystemTime());

async function setup(initialGeneration?: number, legacy = false) {
  const w = await world();
  const home = await w.conv("claim-home", { message_count: 3 });
  const task = await w.t.run(ctx => ctx.db.insert("agent_tasks", {
    user_id: w.user, originating_conversation_id: home, title: "Check", prompt: "Look",
    project_path: dir, schedule_type: "once", run_at: Date.now() - 1, mode: "apply",
    status: "scheduled", retry_count: 0, max_retries: 3, run_count: 0, created_at: Date.now(),
    ...(initialGeneration === undefined ? {} : { firing_generation: initialGeneration }),
  }));
  const { scheduler, calls } = makeScheduler([]);
  const sync = scheduler.syncService;
  const polled: any[] = [], claimed: any[] = [];
  sync.getDueTasks = async () => {
    const rows = await w.t.query(api.agentTasks.getDueTasks, { api_token: TOKEN });
    polled.push(...structuredClone(rows));
    return rows;
  };
  sync.claimTask = async (task_id: any, daemon_id: string, underLoad?: boolean) => {
    const row = await w.t.mutation(api.agentTasks.claimTask, {
      api_token: TOKEN, task_id, daemon_id, ...(legacy ? {} : { delivery_protocol: "claim-v1" as const }),
      ...(underLoad ? { require_watch: true } : {}),
    });
    claimed.push(structuredClone(row));
    return row;
  };
  sync.getInjectFrame = (task_id: any) => w.t.query(api.agentTasks.injectFrame, { api_token: TOKEN, task_id });
  sync.sendMessageToSession = (conversation_id: any, content: string, origin: "scheduler", client_id: string | undefined, trigger_claim: any) =>
    w.t.mutation(api.pendingMessages.sendMessageToSession, {
      api_token: TOKEN, conversation_id, content, origin, client_id, ...(legacy ? {} : { trigger_claim }),
    });
  sync.completeTaskRun = (task_id: any, daemon_id: string, _summary: unknown, _home: unknown, _run: unknown, firing_generation: number) =>
    w.t.mutation(api.agentTasks.completeTaskRun, {
      api_token: TOKEN, task_id, daemon_id, ...(legacy ? {} : { firing_generation }),
    });
  sync.passTaskPrecheck = (task_id: any, daemon_id: string, gate: any, precheck_state: string, message: string) =>
    w.t.mutation(api.agentTasks.passTaskPrecheck, {
      api_token: TOKEN, task_id, daemon_id, command: gate.command, precheck_mode: gate.mode, precheck_state, message,
    });
  const messages = () => w.t.run(async ctx => (await ctx.db.query("pending_messages").collect()).filter(row => row.origin === "scheduler"));
  return { ...w, home, task, scheduler, sync, calls, polled, claimed, messages };
}

for (const generation of [undefined, 6]) {
  for (const legacy of [false, true]) {
    test(`poll, claim, send and complete use distinct rows at generation ${generation}, legacy ${legacy}`, async () => {
      const s = await setup(generation, legacy);
      await s.scheduler.poll();
      expect(s.polled[0].firing_generation).toBe(generation);
      expect(s.claimed[0].firing_generation).toBe((generation ?? 0) + 1);
      expect(s.polled[0]).not.toBe(s.claimed[0]);
      expect(await s.messages()).toHaveLength(1);
      const row = await s.t.run(ctx => ctx.db.get(s.task));
      expect(row?.status).toBe("completed");
      expect(row?.run_count).toBe(1);
      expect(s.calls.failed).toEqual([]);
    });
  }
}

for (const legacy of [false, true]) {
test(`lease recovery delivers the changed fingerprint once with identical check output, legacy ${legacy}`, async () => {
  const s = await setup(undefined, legacy);
  await s.t.run(ctx => ctx.db.patch(s.task, {
    schedule_type: "recurring", interval_ms: 60_000, precheck: "printf changed", precheck_mode: "changes", precheck_state: precheckFingerprint("previous"),
  }));
  const send = s.sync.sendMessageToSession;
  s.sync.sendMessageToSession = async () => { throw new Error("lost before enqueue"); };
  await s.scheduler.poll();
  const passed = (await s.t.run(ctx => ctx.db.get(s.task)))!;
  expect(passed.precheck_delivery_pending).toBe(true);
  expect(passed.precheck_state).toBe(precheckFingerprint("changed"));
  expect(passed.precheck_message).toContain("changed");
  expect(await s.messages()).toHaveLength(0);
  setSystemTime(new Date(Date.now() + 360_000));
  await s.t.mutation(internal.agentTasks.reclaimStaleTasks, {});
  s.sync.sendMessageToSession = send;
  await s.scheduler.poll();
  expect(await s.messages()).toHaveLength(1);
  expect((await s.messages())[0].content).toContain("changed");
  const completed = (await s.t.run(ctx => ctx.db.get(s.task)))!;
  expect(completed.status).toBe("scheduled");
  expect(completed.run_count).toBe(1);
  expect(completed.precheck_state).toBe(passed.precheck_state);
  expect(completed.precheck_delivery_pending).toBeUndefined();
  expect(s.calls.skipped).toEqual([]);
  expect(s.calls.failed).toEqual([]);
}, 60_000);
}

/** Fails every send with `message`, and passes a failure report on to the server. */
async function refusing(message: string) {
  const s = await setup();
  s.sync.sendMessageToSession = async () => { throw new Error(message); };
  s.sync.failTaskRun = async (task_id: any, daemon_id: string, error: string, run_session_uuid: string | undefined, firing_generation: number) => {
    s.calls.failed.push({ taskId: task_id, error });
    return s.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id, daemon_id, error, run_session_uuid, firing_generation });
  };
  return { ...s, row: async () => (await s.t.run(ctx => ctx.db.get(s.task)))! };
}

test("a send the server refuses is a failed try, and the trigger ends once its tries are spent", async () => {
  const s = await refusing("[Request ID: 3f9a] Server Error\nUncaught Error: can only send messages to your own conversations");
  const start = Date.now();
  for (let attempt = 1; attempt <= 3; attempt++) {
    setSystemTime(new Date(start + attempt * 600_000));
    await s.scheduler.poll();
    const row = await s.row();
    expect(row.retry_count).toBe(attempt);
    expect(row.last_run_failed).toBe(true);
    expect(row.last_run_summary).toContain("your own conversations");
    expect(row.lease_holder).toBeUndefined();
  }
  expect((await s.row()).status).toBe("failed");
  expect(await s.messages()).toHaveLength(0);
}, 60_000);

for (const message of ["fetch failed", "[Request ID: 3f9a] Server Error\nToo many writes per second."]) {
  test(`a send with no verdict is left to lease recovery: ${message.split("\n").pop()}`, async () => {
    const s = await refusing(message);
    await s.scheduler.poll();
    expect(s.calls.failed).toEqual([]);
    const row = await s.row();
    expect([row.status, row.retry_count]).toEqual(["running", 0]);
  }, 60_000);
}

// On an overloaded machine every due trigger waited for room, one into an open session too: 8 to 16 minutes on the
// machine that reports test results, which all went out in the seconds after its load fell (2027-01-02).
describe("while the machine is over", () => {
  async function pollAtOver(edit: Record<string, unknown>, asleep = false) {
    const s = await setup();
    await s.t.run(ctx => ctx.db.patch(s.task, { run_at: Date.now() - 60_000, ...edit }));
    if (asleep) await s.t.run(async ctx => {
      const home = (await ctx.db.get(s.home))!;
      await ctx.db.insert("managed_sessions", { session_id: home.session_id, conversation_id: s.home, user_id: s.user, pid: 1, started_at: 1, last_heartbeat: 1, agent_status: "stopped", hibernated_at: 1 } as any);
    });
    const load = spyOn(governor, "admit").mockReturnValue(false);
    try { await s.scheduler.poll(); } finally { load.mockRestore(); }
    return { sent: (await s.messages()).length, status: (await s.t.run(ctx => ctx.db.get(s.task)))!.status };
  }

  for (const asleep of [false, true]) test(`a trigger into ${asleep ? "a sleeping" : "an open"} session goes out as any message to it does`, async () => {
    expect(await pollAtOver({}, asleep)).toMatchObject({ sent: 1, status: "completed" });
  });
  test("a recurring one and one a person asked for go out too", async () => {
    expect((await pollAtOver({ schedule_type: "recurring", interval_ms: 60_000 })).sent).toBe(1);
    expect((await pollAtOver({ precheck: "exit 1", requested_run_source: "manual" })).sent).toBe(1);
  });
  test("one that starts a fresh session waits", async () => {
    expect(await pollAtOver({ originating_conversation_id: undefined })).toEqual({ sent: 0, status: "scheduled" });
  });
  test("one that runs a precheck first waits", async () => {
    expect(await pollAtOver({ precheck: "exit 0" })).toMatchObject({ sent: 0, status: "scheduled" });
  });
});
