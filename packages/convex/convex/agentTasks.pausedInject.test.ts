// A trigger that runs in a session, paused between its claim and the message it sends there: the send is refused (triggerSendAdmission
// wants a running trigger), the daemon reports the injection failed and names no run. Nothing ran: the report takes the lease and
// records and tells nothing, and resuming sends the message again. A message the session took already has run (completeAcceptedInject).
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { api } from "./_generated/api";
import { TOKEN, world } from "./workQueue.testkit";

const NOW = Date.UTC(2030, 0, 7, 12);
beforeEach(() => setSystemTime(new Date(NOW)));
afterEach(() => setSystemTime());

async function setup(kind: "once" | "recurring") {
  const w = await world();
  const home = await w.conv("wake001", { message_count: 3 });
  const task = await w.t.run((ctx) => ctx.db.insert("agent_tasks", {
    user_id: w.user, originating_conversation_id: home, title: "Check", prompt: "Look", schedule_type: kind, run_at: NOW, mode: "apply", status: "scheduled",
    retry_count: 0, max_retries: 3, run_count: 0, created_at: NOW, ...(kind === "recurring" ? { interval_ms: 3_600_000 } : {}),
  }));
  const row = () => w.t.run((ctx) => ctx.db.get(task));
  const claim = (daemon = "d1") => w.t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: task, daemon_id: daemon, delivery_protocol: "claim-v1" as const });
  const send = (generation: number, daemon = "d1") => w.t.mutation(api.pendingMessages.sendMessageToSession, {
    api_token: TOKEN, conversation_id: home, origin: "scheduler", content: `<scheduled-task title="Check" task-id="${task}">Look</scheduled-task>`, trigger_claim: { task_id: task, generation, daemon_id: daemon },
  });
  const report = (error: string, generation: number) => w.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id: task, daemon_id: "d1", error, firing_generation: generation });
  const pause = () => w.t.mutation(api.agentTasks.pauseTask, { api_token: TOKEN, task_id: task });
  const resume = () => w.t.mutation(api.agentTasks.resumeTask, { api_token: TOKEN, task_id: task });
  const told = () => w.t.run(async (ctx) => ({
    messages: (await ctx.db.query("pending_messages").collect()).filter((m) => m.origin === "scheduler").length,
    bells: (await ctx.db.query("notifications").collect()).length,
  }));
  return { ...w, task, home, row, claim, send, report, pause, resume, told };
}

describe.each(["once", "recurring"] as const)("a %s trigger paused between its claim and its message", (kind) => {
  test("the refused send is no failure: the lease goes, nothing is recorded or told, and resuming sends the message again", async () => {
    const s = await setup(kind);
    const first = (await s.claim())!;
    expect(await s.pause()).toBe(true);
    expect(await s.send(first.firing_generation!)).toBeNull(); // the firing is over: its message goes nowhere
    expect(await s.report("Injection failed: the message was not accepted", first.firing_generation!)).toBe(true);
    const row = (await s.row())!;
    expect(row).toMatchObject({ status: "paused", run_count: 0, retry_count: 0 });
    expect(row.lease_holder).toBeUndefined();
    expect(row.last_run_summary).toBeUndefined();
    expect(row.last_run_failed).toBeUndefined();
    expect(await s.told()).toEqual({ messages: 0, bells: 0 });
    expect(await s.report("Injection failed: the message was not accepted", first.firing_generation!)).toBe(false); // once
    expect(await s.resume()).toBe(true);
    expect((await s.row())!.status).toBe("scheduled");
    const next = (await s.claim("d2"))!;
    expect(next.firing_generation).toBe(first.firing_generation! + 1);
    expect(await s.send(next.firing_generation!, "d2")).not.toBeNull();
    // The one-off is not lost: its message went in, and the firing ends as any does.
    await s.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: s.task, daemon_id: "d2", firing_generation: next.firing_generation });
    expect(await s.row()).toMatchObject({ run_count: 1, status: kind === "once" ? "completed" : "scheduled" });
  });

  test("a real reason the session cannot be taken up is recorded and told at the firing after the resume", async () => {
    const s = await setup(kind);
    const first = (await s.claim())!;
    await s.pause();
    await s.report("Injection failed: no session", first.firing_generation!);
    await s.resume();
    const next = (await s.claim("d1"))!;
    expect(await s.report("Injection failed: session not found", next.firing_generation!)).toBe(true);
    expect(await s.row()).toMatchObject({ last_run_failed: true, last_run_summary: "Failed: Injection failed: session not found", retry_count: 1 });
  });

  test("a message the session took before the pause has run: the report settles the firing, and the trigger stays paused unless it is a one-off", async () => {
    const s = await setup(kind);
    const first = (await s.claim())!;
    expect(await s.send(first.firing_generation!)).not.toBeNull();
    await s.pause();
    expect(await s.report("the reply was lost", first.firing_generation!)).toBe(true);
    expect(await s.row()).toMatchObject({ status: kind === "once" ? "completed" : "paused", run_count: 1 });
  });
});
