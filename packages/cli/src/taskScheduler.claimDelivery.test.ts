import { afterEach, expect, setSystemTime, test } from "bun:test";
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
  sync.claimTask = async (task_id: any, daemon_id: string) => {
    const row = await w.t.mutation(api.agentTasks.claimTask, {
      api_token: TOKEN, task_id, daemon_id, ...(legacy ? {} : { delivery_protocol: "claim-v1" as const }),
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
