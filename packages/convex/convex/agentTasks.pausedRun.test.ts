// A trigger paused while its run goes: the run's failure or report is still found on the trigger, and the trigger stays paused.
// The daemon lets go of a paused run at its next lease beat (renewLease answers false), so what reaches the server is a report
// made before that beat, or by the agent itself (`cast trigger complete`, no daemon id). The lease the pause leaves on the row is
// the firing's, and the first report takes it.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { TOKEN, T0, H } from "./pinWorld.testkit";
import { THREAD, claim, resetClock, running } from "./agentTasks.parkedOwner.testkit";

setDefaultTimeout(60_000);
afterEach(resetClock);

const fail = (p: any, error: string, daemon = "d1", run = THREAD) => p.w.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id: p.id, daemon_id: daemon, error, run_session_uuid: run });
const complete = (p: any, extra: Record<string, unknown> = {}) => p.w.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: p.id, summary: "all done", run_session_uuid: THREAD, ...extra });
const pause = (p: any) => p.w.t.mutation(api.agentTasks.pauseTask, { api_token: TOKEN, task_id: p.id });
const told = (p: any) => p.w.t.run(async (ctx: any) => ({
  creator: (await ctx.db.query("pending_messages").collect()).filter((m: any) => String(m.conversation_id) === String(p.creator)),
  bell: (await ctx.db.query("notifications").collect()).filter((n: any) => n.entity_id === String(p.id)),
}));

/** A run in flight whose trigger was set by `creator`. Its conversation shows no limit. */
async function pausedMidRun(o: { creator?: boolean; task?: Record<string, unknown>; limit?: boolean } = {}) {
  const base = await running("claude", { mode: "off", task: { schedule_type: "recurring", interval_ms: H, run_at: T0 + H, ...o.task } });
  const creator = o.creator === false ? undefined : await base.w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: base.w.ids.user, agent_type: "claude_code", session_id: "creator", status: "active", started_at: T0 - H, updated_at: T0, message_count: 1 }));
  await base.w.t.run((ctx: any) => ctx.db.patch(base.id, { created_by_conversation_id: creator, wake_creator: creator ? true : undefined }));
  if (!o.limit) await base.w.t.run((ctx: any) => ctx.db.patch(base.conv, { pending_api_error: false, pending_api_error_kind: undefined, pending_api_error_at: undefined }));
  const p = { ...base, creator };
  expect(await pause(p)).toBe(true);
  expect(await p.w.row(p.id)).toMatchObject({ status: "paused", lease_holder: "d1" });
  return p;
}

describe("a run that fails after its trigger was paused", () => {
  test("is recorded on the trigger, which stays paused with no retry booked or counted, and the run is linked", async () => {
    const p = await pausedMidRun();
    expect(await fail(p, "Failed to spawn tmux session")).toBe(true);
    const row = await p.w.row(p.id);
    expect(row).toMatchObject({ status: "paused", last_run_failed: true, last_run_summary: "Failed: Failed to spawn tmux session", last_run_session_uuid: THREAD, retry_count: 0, run_count: 0 });
    expect(row.lease_holder).toBeUndefined();
    expect(row.run_at).toBe(T0 + H); // nothing armed or moved
    expect(await p.w.row(p.conv)).toMatchObject({ agent_task_id: p.id });
  });

  test("is told once, to the session that set the trigger, in words true for a paused one", async () => {
    const p = await pausedMidRun();
    await fail(p, "Exceeded max runtime");
    const { creator, bell } = await told(p);
    expect(creator).toHaveLength(1);
    expect(creator[0].content).toContain("failed while the trigger was paused");
    expect(creator[0].content).toContain("stays paused");
    expect(creator[0].content).not.toMatch(/stopped|stays armed/);
    expect(bell).toEqual([]);
  });

  test("is told to the person when nobody set the trigger", async () => {
    const p = await pausedMidRun({ creator: false });
    await fail(p, "Exceeded max runtime");
    const { bell } = await told(p);
    expect(bell).toHaveLength(1);
    expect(bell[0]).toMatchObject({ type: "task_failed" });
    expect(bell[0].message).toContain("while the trigger was paused");
    expect(bell[0].message).toContain("Exceeded max runtime");
  });

  test("a report that comes twice is taken once and told once", async () => {
    const p = await pausedMidRun();
    expect(await fail(p, "boom")).toBe(true);
    expect(await fail(p, "boom")).toBe(false);
    const { creator } = await told(p);
    expect(creator).toHaveLength(1);
    expect((await p.w.row(p.id)).status).toBe("paused");
  });

  test("one that reaches the server after the trigger was resumed, or taken by another daemon, changes nothing", async () => {
    const p = await pausedMidRun();
    await p.w.t.mutation(api.agentTasks.resumeTask, { api_token: TOKEN, task_id: p.id });
    expect(await fail(p, "late")).toBe(false); // scheduled again: no firing in flight
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", retry_count: 0 });
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { run_at: Date.now() - 1 }));
    expect(await claim(p.w, p.id, { daemon_id: "d2" })).not.toBeNull();
    expect(await fail(p, "late, from the daemon that had let go", "d1")).toBe(false);
    expect(await p.w.row(p.id)).toMatchObject({ status: "running", lease_holder: "d2", retry_count: 0 });
  });

  test("one whose message the session took already has run: it is completed and the trigger stays paused", async () => {
    const p = await pausedMidRun();
    await p.w.t.run(async (ctx: any) => {
      const message = await ctx.db.insert("pending_messages", { conversation_id: p.creator, from_user_id: p.w.ids.user, content: "go", status: "delivered", created_at: T0 });
      await ctx.db.patch(p.id, { originating_conversation_id: p.creator, firing_message_id: message, firing_claimed_at: T0 });
    });
    expect(await fail(p, "the reply was lost")).toBe(true);
    const row = await p.w.row(p.id);
    expect(row).toMatchObject({ status: "paused", retry_count: 0 });
    expect(row.last_run_failed).not.toBe(true);
    expect(row.lease_holder).toBeUndefined();
  });

  test("a role's or a project's pause is the same", async () => {
    const p = await pausedMidRun();
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { paused_by_role_id: undefined, paused_by_project_id: undefined, status: "paused" }));
    expect(await fail(p, "boom")).toBe(true);
    expect(await p.w.row(p.id)).toMatchObject({ status: "paused", last_run_failed: true });
  });

  test("a trigger that was stopped stays as the person left it", async () => {
    const p = await pausedMidRun();
    await p.w.t.mutation(api.agentTasks.cancelTask, { api_token: TOKEN, task_id: p.id });
    expect(await fail(p, "boom")).toBe(false);
    expect(await p.w.row(p.id)).toMatchObject({ status: "completed" });
    expect((await told(p)).creator).toEqual([]);
  });

  test("one that stands at a usage limit is parked as usual, stays paused, and tells nobody: resuming goes on in it", async () => {
    const p = await pausedMidRun({ limit: true });
    expect(await fail(p, "hit a limit")).toBe(true);
    expect(await p.w.row(p.id)).toMatchObject({ status: "paused", parked_run_session_uuid: THREAD, last_run_failed: true });
    expect((await p.w.row(p.id)).last_run_summary).toContain("Parked at a usage limit");
    const { creator, bell } = await told(p);
    expect([creator, bell]).toEqual([[], []]);
    await p.w.t.mutation(api.agentTasks.resumeTask, { api_token: TOKEN, task_id: p.id });
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD });
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { run_at: Date.now() - 1 }));
    expect((await claim(p.w, p.id)).parked_run_session_uuid).toBe(THREAD);
  });
});

describe("a run that reports after its trigger was paused", () => {
  test("is recorded, and the trigger stays paused, with nothing counted or armed", async () => {
    const p = await pausedMidRun();
    expect(await complete(p)).toBe(true);
    const row = await p.w.row(p.id);
    expect(row).toMatchObject({ status: "paused", last_run_summary: "all done", last_run_failed: false, run_count: 0 });
    expect(row.lease_holder).toBeUndefined();
  });

  test("once: a second report finds no firing", async () => {
    const p = await pausedMidRun();
    expect(await complete(p)).toBe(true);
    expect(await complete(p, { summary: "again" })).toBe(false);
    expect((await p.w.row(p.id)).last_run_summary).toBe("all done");
  });

  test("a trigger paused while it waited holds no firing: a report is no more taken than before", async () => {
    const p = await pausedMidRun();
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { lease_holder: undefined, lease_expires_at: undefined }));
    expect(await complete(p)).toBe(false);
    expect((await p.w.row(p.id)).last_run_summary).not.toBe("all done");
  });

  test("one the daemon reports gone at a usage limit is parked, and the trigger stays paused", async () => {
    const p = await pausedMidRun({ limit: true });
    expect(await complete(p, { daemon_id: "d1" })).toBe(true);
    expect(await p.w.row(p.id)).toMatchObject({ status: "paused", parked_run_session_uuid: THREAD });
    expect((await told(p)).creator).toEqual([]);
  });
});
