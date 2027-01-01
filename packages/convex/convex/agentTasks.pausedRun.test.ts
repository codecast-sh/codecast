// A trigger paused while its run goes: the run's failure or report is still found on the trigger, and the trigger stays paused.
// The daemon lets go of a paused run at its next lease beat (renewLease answers false), so what reaches the server is a report
// made before that beat, or by the agent itself (`cast trigger complete`, no daemon id). The lease the pause leaves on the row is
// the firing's, and the first report takes it.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { TOKEN, T0, H } from "./pinWorld.testkit";
import { THREAD, claim, resetClock, running } from "./agentTasks.parkedOwner.testkit";
import { syncProjectTriggers } from "./lib/agentTaskRows";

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
    expect(creator[0].content).toContain("The trigger stays paused and did not run again. It runs again only after it is resumed.");
    expect(creator[0].content).not.toMatch(/stopped|stays armed|yours|resume it/); // a reader that is an agent is not invited to undo the pause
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
  test("a second report finds no firing, and a trigger paused while it waited holds none", async () => {
    const p = await pausedMidRun();
    expect(await complete(p)).toBe(true);
    expect(await complete(p, { summary: "again" })).toBe(false);
    expect((await p.w.row(p.id)).last_run_summary).toBe("all done");
    const q = await pausedMidRun();
    await q.w.t.run((ctx: any) => ctx.db.patch(q.id, { lease_holder: undefined, lease_expires_at: undefined }));
    expect(await complete(q)).toBe(false);
    expect((await q.w.row(q.id)).last_run_summary).not.toBe("all done");
  });

  test("one the daemon reports gone at a usage limit is parked, and the trigger stays paused", async () => {
    const p = await pausedMidRun({ limit: true });
    expect(await complete(p, { daemon_id: "d1" })).toBe(true);
    expect(await p.w.row(p.id)).toMatchObject({ status: "paused", parked_run_session_uuid: THREAD });
    expect((await told(p)).creator).toEqual([]);
  });

  type By = "person" | "role" | "project";
  const KINDS = {
    once: { schedule_type: "once", run_at: T0 },
    recurring: { schedule_type: "recurring", interval_ms: H, run_at: T0 + H },
    event: { schedule_type: "event", run_at: undefined, event_filter: { source: "github" }, pending_events: [{ event_type: "push", title: "pushed during the run", at: T0, after_claim: true }] },
  } as const;

  /** Pause by a person, by a role (its stamp) or by a project (the project going quiet), the way each does it. */
  async function pausedBy(by: By, kind: keyof typeof KINDS) {
    const p = await pausedMidRun({ task: KINDS[kind] as any, creator: false });
    const { w, id } = p;
    const stamp: Record<string, unknown> = {};
    if (by === "role") {
      const role = await w.t.run(async (ctx: any) => {
        const team = await ctx.db.insert("teams", { name: "T", created_at: 1, invite_code: "x" } as any);
        return ctx.db.insert("org_roles", { team_id: team, name: "Keeper", status: "paused", created_at: 1 } as any);
      });
      await w.t.run((ctx: any) => ctx.db.patch(id, { paused_by_role_id: role }));
      stamp.paused_by_role_id = role;
    }
    if (by === "project") {
      const project = await w.t.run(async (ctx: any) => {
        const project = await ctx.db.insert("projects", { user_id: w.ids.user, title: "P", status: "active", created_at: 1, updated_at: 1 } as any);
        await ctx.db.patch(id, { project_id: project, project_spawn: true, status: "running" });
        await syncProjectTriggers(ctx, project, "active", "paused");
        await ctx.db.patch(project, { status: "paused" });
        return project;
      });
      stamp.paused_by_project_id = project;
    }
    const row = await w.row(id);
    expect(row.status).toBe("paused");
    expect(row.lease_holder).toBe("d1");
    for (const [k, v] of Object.entries(stamp)) expect(String(row[k])).toBe(String(v));
    return { ...p, stamp };
  }
  const resumeBy = async (by: By, p: Awaited<ReturnType<typeof pausedBy>>) => {
    if (by === "project") {
      await p.w.t.run(async (ctx: any) => {
        const id = p.stamp.paused_by_project_id as any;
        await ctx.db.patch(id, { status: "active" });
        await syncProjectTriggers(ctx, id, "paused", "active");
      });
    } else {
      if (by === "role") await p.w.t.run((ctx: any) => ctx.db.patch(p.stamp.paused_by_role_id as any, { status: "active" }));
      expect(await p.w.t.mutation(api.agentTasks.resumeTask, { api_token: TOKEN, task_id: p.id })).toBe(true);
    }
  };

  describe.each(["person", "role", "project"] as const)("paused by a %s", (by) => {
    test.each(["once", "recurring", "event"] as const)("a %s trigger's run that completes is a run that happened, and resuming runs nothing twice", async (kind) => {
      const p = await pausedBy(by, kind);
      expect(await complete(p)).toBe(true);
      const row = await p.w.row(p.id);
      expect(row).toMatchObject({ run_count: 1, last_run_summary: "all done", last_run_failed: false, retry_count: 0 });
      expect(row.last_run_at).toBeDefined();
      expect(row.lease_holder).toBeUndefined();
      expect(row.firing_claimed_at === undefined || row.status !== "running").toBe(true);
      for (const [k, v] of Object.entries(p.stamp)) expect(String(row[k])).toBe(String(v)); // the pause's own stamps are left as they were
      if (kind === "once") expect(row.status).toBe("completed"); // nothing is left to pause
      else expect(row.status).toBe("paused");
      expect(await complete(p, { summary: "again" })).toBe(false); // a second report changes nothing
      expect(await p.w.row(p.id)).toMatchObject({ run_count: 1, last_run_summary: "all done" });
      if (kind === "recurring") expect(row.run_at).toBeGreaterThan(Date.now()); // the next slot, worked out as a completion does
      if (kind === "event") expect(row.pending_events).toHaveLength(1); // what came during the run is still owed its run

      if (kind === "once") {
        expect(await p.w.t.mutation(api.agentTasks.resumeTask, { api_token: TOKEN, task_id: p.id })).toBe(false);
        expect(await claim(p.w, p.id)).toBeNull(); // the finished work does not run a second time
        return;
      }
      await resumeBy(by, p);
      const resumed = await p.w.row(p.id);
      expect(resumed).toMatchObject({ status: "scheduled", run_count: 1 });
      expect(resumed.paused_by_role_id).toBeUndefined();
      expect(resumed.paused_by_project_id).toBeUndefined();
      await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { run_at: Date.now() - 1 })); // its slot comes
      const firing = await claim(p.w, p.id);
      expect(firing).not.toBeNull();
      expect(await claim(p.w, p.id, { daemon_id: "d2" })).toBeNull(); // one new firing, not two
      if (kind === "event") expect((await p.w.row(p.id)).pending_events?.some((e: any) => e.after_claim)).toBeFalsy();
    });
  });

  test("one whose message the session took is a run that happened too: a paused recurring trigger stays paused, a one-off ends", async () => {
    for (const kind of ["recurring", "once"] as const) {
      const p = await pausedMidRun({ task: KINDS[kind] as any });
      await p.w.t.run(async (ctx: any) => {
        const message = await ctx.db.insert("pending_messages", { conversation_id: p.creator, from_user_id: p.w.ids.user, content: "go", status: "delivered", created_at: T0 });
        await ctx.db.patch(p.id, { originating_conversation_id: p.creator, firing_message_id: message, firing_claimed_at: T0 });
      });
      expect(await fail(p, "the reply was lost")).toBe(true);
      const row = await p.w.row(p.id);
      expect(row).toMatchObject({ status: kind === "once" ? "completed" : "paused", run_count: 1, retry_count: 0 });
      expect(row.lease_holder).toBeUndefined();
      expect(await fail(p, "again")).toBe(false);
      expect((await p.w.row(p.id)).run_count).toBe(1);
    }
  });
});
