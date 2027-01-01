// A pause stops new firings, not the run under way: the lease on a paused row is that run's (firingUnderWay). Its daemon keeps
// beating and watches the run to its end, the run's report is taken as any report is, and only the pause survives it where there is
// something left to pause. Resuming while the run goes on puts the row back as running, with the firing as it is.
import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { pausedRunGoing } from "@codecast/shared/contracts/triggerAgent";
import { webListChanged } from "./triggerFeed";
import { api, internal } from "./_generated/api";
import { TOKEN, T0, H } from "./pinWorld.testkit";
import { THREAD, claim, parked, resetClock, running } from "./agentTasks.parkedOwner.testkit";
import { cancelTasksBoundToConversation, syncProjectTriggers } from "./lib/agentTaskRows";
import { heldByTrigger } from "./lib/recoveryParks";
import { holdsUnread } from "./lib/prWakeUnread";
import { refusesTakenSwitchContinue } from "./pendingMessageWrites";
import { olderRunReport } from "./lib/agentTaskRows";

setDefaultTimeout(60_000);
afterEach(resetClock);

type Agent = "claude" | "codex";
type By = "person" | "role" | "project";
const KINDS = {
  once: { schedule_type: "once", run_at: T0 },
  recurring: { schedule_type: "recurring", interval_ms: H, run_at: T0 + H },
  event: { schedule_type: "event", run_at: undefined, event_filter: { source: "github" }, pending_events: [{ event_type: "push", title: "pushed during the run", at: T0, after_claim: true }] },
} as const;
const resumes = { codex_parked_resume: true, device_id: "dev" };

const fail = (p: any, error: string, run = THREAD as string | undefined, daemon = "d1") => p.w.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id: p.id, daemon_id: daemon, error, run_session_uuid: run });
const complete = (p: any, extra: Record<string, unknown> = {}) => p.w.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: p.id, summary: "all done", run_session_uuid: THREAD, ...extra });
const beat = (p: any, daemon = "d1") => p.w.t.mutation(api.agentTasks.renewLease, { api_token: TOKEN, task_id: p.id, daemon_id: daemon });
const resume = (p: any) => p.w.t.mutation(api.agentTasks.resumeTask, { api_token: TOKEN, task_id: p.id });
const due = (p: any) => p.w.t.run((ctx: any) => ctx.db.patch(p.id, { run_at: Date.now() - 1 }));
const told = (p: any) => p.w.t.run(async (ctx: any) => ({
  creator: (await ctx.db.query("pending_messages").collect()).filter((m: any) => String(m.conversation_id) === String(p.creator)),
  bell: (await ctx.db.query("notifications").collect()).filter((n: any) => n.entity_id === String(p.id)),
}));

/** A firing under way: a Claude run, or a Codex profile run that took its parked thread up again. Its conversation shows no limit. */
async function underWay(o: { agent?: Agent; creator?: boolean; task?: Record<string, unknown>; limit?: boolean } = {}) {
  const task = { ...KINDS.recurring, ...o.task };
  let base: any;
  let creator: any;
  if (o.agent === "codex") {
    base = await parked("codex", { mode: "off", conv: { codex_profile: "work" }, task: { codex_profile: "work", ...task } });
    await claim(base.w, base.id, resumes);
    creator = base.owner;
  } else {
    base = await running("claude", { mode: "off", task });
    creator = await base.w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: base.w.ids.user, agent_type: "claude_code", session_id: "creator", status: "active", started_at: T0 - H, updated_at: T0, message_count: 1 }));
  }
  if (o.creator === false) creator = undefined;
  await base.w.t.run((ctx: any) => ctx.db.patch(base.id, { created_by_conversation_id: creator, wake_creator: creator ? true : undefined }));
  if (!o.limit) await base.w.t.run((ctx: any) => ctx.db.patch(base.conv, { pending_api_error: false, pending_api_error_kind: undefined, pending_api_error_at: undefined }));
  return { ...base, creator, stamp: {} as Record<string, unknown> };
}
type P = Awaited<ReturnType<typeof underWay>>;

/** Pause it the way a person, a role (its stamp) or a project (going quiet) does. */
async function pauseRow(p: P, by: By) {
  const { w, id } = p;
  if (by === "project") {
    const project = await w.t.run(async (ctx: any) => {
      const project = await ctx.db.insert("projects", { user_id: w.ids.user, title: "P", status: "active", created_at: 1, updated_at: 1 } as any);
      await ctx.db.patch(id, { project_id: project, project_spawn: true });
      await syncProjectTriggers(ctx, project, "active", "paused");
      await ctx.db.patch(project, { status: "paused" });
      return project;
    });
    p.stamp.paused_by_project_id = project;
  } else {
    expect(await w.t.mutation(api.agentTasks.pauseTask, { api_token: TOKEN, task_id: id })).toBe(true);
  }
  if (by === "role") {
    const role = await w.t.run(async (ctx: any) => ctx.db.insert("org_roles", { team_id: await ctx.db.insert("teams", { name: "T", created_at: 1, invite_code: "x" } as any), name: "Keeper", status: "paused", created_at: 1 } as any));
    await w.t.run((ctx: any) => ctx.db.patch(id, { paused_by_role_id: role }));
    p.stamp.paused_by_role_id = role;
  }
}

/** Paused so, with its run under way: its daemon beats as it does, several times. */
async function pausedBy(p: P, by: By = "person", beats = 3) {
  await pauseRow(p, by);
  const row = await p.w.row(p.id);
  expect(row).toMatchObject({ status: "paused", lease_holder: "d1" });
  for (const [k, v] of Object.entries(p.stamp)) expect(String(row[k])).toBe(String(v));
  for (let i = 0; i < beats; i++) expect(await beat(p)).toBe(true);
  return p;
}
const resumeBy = async (by: By, p: P) => {
  if (by === "project") {
    await p.w.t.run(async (ctx: any) => {
      const id = p.stamp.paused_by_project_id as any;
      await ctx.db.patch(id, { status: "active" });
      await syncProjectTriggers(ctx, id, "paused", "active");
    });
  } else {
    if (by === "role") await p.w.t.run((ctx: any) => ctx.db.patch(p.stamp.paused_by_role_id as any, { status: "active" }));
    expect(await resume(p)).toBe(true);
  }
};

describe("the lease of a paused trigger's run", () => {
  test("is renewed by its daemon on every beat, and nothing is armed by it", async () => {
    const p = await pausedBy(await underWay(), "person", 0);
    const before = await p.w.row(p.id);
    let last = before.lease_expires_at;
    for (let i = 0; i < 4; i++) {
      await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { lease_expires_at: Date.now() + 1000 })); // the lease ran down, as it does between beats
      expect(await beat(p)).toBe(true);
      const row = await p.w.row(p.id);
      expect(row.lease_expires_at).toBeGreaterThan(Date.now() + 60_000);
      expect(row).toMatchObject({ status: "paused", lease_holder: "d1", run_at: before.run_at, firing_generation: before.firing_generation });
      last = row.lease_expires_at;
    }
    expect(last).toBeDefined();
    expect(await beat(p, "d2")).toBe(false); // another daemon's is no beat of this run
    expect((await p.w.row(p.id)).lease_holder).toBe("d1");
  });

  test("a trigger paused while it waited holds none: a beat finds no firing, and a run's end does not settle it", async () => {
    const p = await pausedBy(await underWay(), "person", 0);
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { lease_holder: undefined, lease_expires_at: undefined }));
    expect(await beat(p)).toBe(false);
    expect(await complete(p)).toBe(false);
  });

  test("the end of the run takes it, and the beats stop", async () => {
    const p = await pausedBy(await underWay());
    expect(await complete(p, { daemon_id: "d1" })).toBe(true);
    expect((await p.w.row(p.id)).lease_holder).toBeUndefined();
    expect(await beat(p)).toBe(false);
  });

  test.each(["person", "project"] as const)("a scheduled trigger's stale lease is not carried into a pause by a %s", async (by) => {
    const p = await underWay();
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { status: "scheduled" })); // left behind by a path that rearmed without clearing it
    await pauseRow(p, by);
    const row = await p.w.row(p.id);
    expect(row.status).toBe("paused");
    expect(row.lease_holder).toBeUndefined();
    expect(await beat(p)).toBe(false);
  });
});

describe.each(["claude", "codex"] as const)("a %s run whose trigger was paused while it ran", (agent) => {
  describe.each(["once", "recurring", "event"] as const)("of a %s trigger", (kind) => {
    const start = () => underWay({ agent, task: KINDS[kind] as any });

    test("completes: it is a run that happened, the next firing is the trigger's, and a one-off finished stays finished", async () => {
      const p = await pausedBy(await start());
      expect(await complete(p, { daemon_id: "d1", summary: undefined })).toBe(true); // the daemon's report of an exit
      const row = await p.w.row(p.id);
      expect(row).toMatchObject({ run_count: 1, last_run_failed: false, retry_count: 0, status: kind === "once" ? "completed" : "paused" });
      expect(row.lease_holder).toBeUndefined();
      expect(await complete(p, { daemon_id: "d1", summary: undefined })).toBe(false);
      expect((await p.w.row(p.id)).run_count).toBe(1);
      if (kind === "once") { expect(await resume(p)).toBe(false); expect(await claim(p.w, p.id, resumes)).toBeNull(); return; }
      expect(await resume(p)).toBe(true);
      await due(p);
      expect(await claim(p.w, p.id, resumes)).not.toBeNull();
      expect(await claim(p.w, p.id, { ...resumes, daemon_id: "d2" })).toBeNull();
    });

    test("fails: it is recorded and told, the trigger stays paused and is resumed into a new firing, and nothing is counted as run", async () => {
      const p = await pausedBy(await start());
      expect(await fail(p, "Exceeded max runtime (10min)", THREAD)).toBe(true);
      const row = await p.w.row(p.id);
      expect(row).toMatchObject({ status: "paused", last_run_failed: true, last_run_summary: "Failed: Exceeded max runtime (10min)", run_count: 0, retry_count: 0 });
      expect(row.lease_holder).toBeUndefined();
      expect((await told(p)).creator).toHaveLength(1);
      expect(await fail(p, "Exceeded max runtime (10min)", THREAD)).toBe(false);
      expect(await resume(p)).toBe(true);
      await due(p);
      expect(await claim(p.w, p.id, resumes)).not.toBeNull();
    });
  });
});

describe.each(["person", "role", "project"] as const)("paused by a %s, while its run goes on", (by) => {
  test.each(["once", "recurring", "event"] as const)("a %s trigger: resumed before the run ends, it is the same firing, counted once and never doubled", async (kind) => {
    const p = await pausedBy(await underWay({ task: KINDS[kind] as any }), by);
    const before = await p.w.row(p.id);
    await resumeBy(by, p);
    const back = await p.w.row(p.id);
    expect(back).toMatchObject({ status: "running", lease_holder: "d1", firing_generation: before.firing_generation, firing_claimed_at: before.firing_claimed_at });
    expect(back.paused_by_role_id).toBeUndefined();
    expect(back.paused_by_project_id).toBeUndefined();
    await due(p);
    expect(await claim(p.w, p.id, { daemon_id: "d2" })).toBeNull(); // no second run beside the first
    expect(await beat(p)).toBe(true);
    expect(await complete(p, { daemon_id: "d1" })).toBe(true);
    expect((await p.w.row(p.id)).run_count).toBe(1);
    expect(await complete(p, { daemon_id: "d1" })).toBe(false);
    expect((await p.w.row(p.id)).run_count).toBe(1);
  });

  test.each(["once", "recurring", "event"] as const)("a %s trigger: its run ends while paused, and resuming runs it no more than the trigger's own schedule does", async (kind) => {
    const p = await pausedBy(await underWay({ task: KINDS[kind] as any }), by);
    const before = await p.w.row(p.id);
    expect(await complete(p)).toBe(true);
    const row = await p.w.row(p.id);
    expect(row).toMatchObject({ run_count: 1, last_run_summary: "all done", status: kind === "once" ? "completed" : "paused" });
    for (const [k, v] of Object.entries(p.stamp)) { expect(String(row[k])).toBe(String(before[k])); expect(String(row[k])).toBe(String(v)); } // the pause's own stamps are left as they were
    if (kind === "once") { expect(await claim(p.w, p.id)).toBeNull(); return; }
    if (kind === "recurring") expect(row.run_at).toBeGreaterThan(Date.now());
    if (kind === "event") expect(row.pending_events).toHaveLength(1); // what came during the run is still owed its run
    await resumeBy(by, p);
    const resumed = await p.w.row(p.id);
    expect(resumed).toMatchObject({ status: "scheduled", run_count: 1 });
    await due(p);
    expect(await claim(p.w, p.id)).not.toBeNull();
    expect(await claim(p.w, p.id, { daemon_id: "d2" })).toBeNull();
  });
});

describe("a paused trigger whose run is over, lost or cut short", () => {
  test.each(["once", "recurring", "event"] as const)("a %s trigger: its daemon died, then it was resumed: the reclaim of stale tasks takes the lapsed firing, and the next one is the trigger's", async (kind) => {
    const p = await pausedBy(await underWay({ task: KINDS[kind] as any }), "person", 1);
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { lease_expires_at: Date.now() - 1000 }));
    expect(await resume(p)).toBe(true);
    expect(await p.w.row(p.id)).toMatchObject({ status: "running", lease_holder: "d1" });
    expect(await p.w.t.mutation(internal.agentTasks.reclaimStaleTasks, {})).toBe(1);
    expect(await p.w.t.mutation(internal.agentTasks.reclaimStaleTasks, {})).toBe(0); // once
    const row = await p.w.row(p.id);
    expect(row.status).toBe("scheduled");
    expect(row.lease_holder).toBeUndefined();
    await due(p);
    expect(await claim(p.w, p.id, { daemon_id: "d2" })).not.toBeNull();
  });

  test("a cancel while paused in the middle of a Codex run gives up its park, as on a running row, and one paused while waiting keeps it", async () => {
    const mid = await pausedBy(await underWay({ agent: "codex" }));
    expect((await mid.w.row(mid.id)).parked_run_session_uuid).toBe(THREAD);
    await mid.w.t.mutation(api.agentTasks.cancelTask, { api_token: TOKEN, task_id: mid.id });
    expect((await mid.w.row(mid.id)).status).toBe("completed");
    expect((await mid.w.row(mid.id)).parked_run_session_uuid).toBeUndefined();

    const waiting = await parked("codex", { mode: "off", conv: { codex_profile: "work" }, task: { codex_profile: "work", ...KINDS.recurring } });
    await waiting.w.t.mutation(api.agentTasks.pauseTask, { api_token: TOKEN, task_id: waiting.id });
    await waiting.w.t.mutation(api.agentTasks.cancelTask, { api_token: TOKEN, task_id: waiting.id });
    expect(await waiting.w.row(waiting.id)).toMatchObject({ status: "completed", parked_run_session_uuid: THREAD });
  });

  test.each(["once", "recurring", "event"] as const)("run now on a paused %s trigger whose run goes on: that run is the one, and no second starts beside it", async (kind) => {
    const p = await pausedBy(await underWay({ task: KINDS[kind] }), "role");
    expect(await p.w.t.mutation(api.agentTasks.runTaskNow, { api_token: TOKEN, task_id: p.id })).toBe(true);
    const row = await p.w.row(p.id);
    expect(row).toMatchObject({ status: "running", lease_holder: "d1" });
    expect(row.paused_by_role_id).toBeUndefined();
    expect(await beat(p)).toBe(true);
    await due(p);
    expect(await claim(p.w, p.id, { daemon_id: "d2" })).toBeNull();
    expect(await complete(p)).toBe(true);
    expect(await p.w.row(p.id)).toMatchObject({ run_count: 1, last_run_summary: "all done" });
  });

  test("run now on a paused trigger whose run is lost starts a new one", async () => {
    const p = await pausedBy(await underWay());
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { lease_expires_at: Date.now() - 1 }));
    await p.w.t.mutation(api.agentTasks.runTaskNow, { api_token: TOKEN, task_id: p.id });
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", requested_run_source: "manual" });
  });
});

describe("a trigger paused, then resumed, before the report of a run that never started", () => {
  test("the firing is retried in the same thread and not lost", async () => {
    const p = await pausedBy(await underWay({ agent: "codex" }), "person", 1);
    const generation = (await p.w.row(p.id)).firing_generation as number;
    expect(await resume(p)).toBe(true);
    expect(await fail(p, "The run's first turn did not start: its prompt was not delivered to the thread", "")).toBe(true); // names no run
    const row = await p.w.row(p.id);
    expect(row).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD, retry_count: 1 });
    await due(p);
    expect(await claim(p.w, p.id, resumes)).toMatchObject({ parked_run_session_uuid: THREAD });
    expect((await p.w.row(p.id)).firing_generation).toBe(generation + 1);
  });
});

describe("what the session that set the trigger reads of a paused trigger's run", () => {
  const readOf = async (p: P) => {
    const { creator } = await told(p);
    expect(creator).toHaveLength(1);
    return creator[0].content as string;
  };

  test("a failure: the trigger stays paused, and nothing asks for it to be resumed", async () => {
    const p = await pausedBy(await underWay());
    await fail(p, "Exceeded max runtime");
    const text = await readOf(p);
    expect(text).toContain("failed while the trigger was paused: Exceeded max runtime.");
    expect(text).toContain(" The trigger stays paused and did not run again. It runs again only after it is resumed.");
    expect(text).not.toMatch(/stopped|stays armed|yours|resume it|re-arm/);
  });

  test("an exit without a report of a recurring trigger: what to do with the result stays, the trigger stays paused, nothing about re-arming", async () => {
    const p = await pausedBy(await underWay());
    await complete(p, { daemon_id: "d1", summary: undefined });
    const text = await readOf(p);
    const read = text.match(/ Read it with cast read \S+\./)?.[0];
    expect(read).toBeDefined();
    expect(text).toContain(` ended without reporting.${read} If the work is done, use or file its result. The trigger stays paused.`);
    expect(text).not.toMatch(/re-arm|run died/);
  });

  test("an exit without a report of a one-off that ended: no pause is left, and still nothing about re-arming it", async () => {
    const p = await pausedBy(await underWay({ task: KINDS.once as any }));
    await complete(p, { daemon_id: "d1", summary: undefined });
    const text = await readOf(p);
    const read = text.match(/ Read it with cast read \S+\./)?.[0];
    expect(text).toContain(` ended without reporting.${read} If the work is done, use or file its result.`);
    expect(text).not.toMatch(/re-arm|run died|stays paused/);
  });

  test("a trigger that was not paused is told as it always was", async () => {
    const p = await underWay();
    await complete(p, { daemon_id: "d1", summary: undefined });
    const text = await readOf(p);
    expect(text).toMatch(/ ended without reporting\. Read it with cast read \S+\. If the work is done, use or file its result\. If the run died, re-arm the trigger\./);
  });

  test("its own report is a result, and a report that finds no firing tells nobody", async () => {
    const p = await pausedBy(await underWay());
    expect(await complete(p)).toBe(true);
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { lease_holder: undefined }));
    expect(await complete(p, { daemon_id: "d1" })).toBe(false);
    expect((await told(p)).bell).toEqual([]);
  });
});

describe("a run that stands at a usage limit when its paused trigger hears of it", () => {
  test("is parked as usual, stays paused, and tells nobody: resuming goes on in the run", async () => {
    const p = await pausedBy(await underWay({ limit: true }), "person", 1);
    expect(await fail(p, "hit a limit")).toBe(true);
    expect(await p.w.row(p.id)).toMatchObject({ status: "paused", parked_run_session_uuid: THREAD, last_run_failed: true });
    expect((await p.w.row(p.id)).last_run_summary).toContain("Parked at a usage limit");
    const { creator, bell } = await told(p);
    expect([creator, bell]).toEqual([[], []]);
    expect(await resume(p)).toBe(true);
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD });
    await due(p);
    expect((await claim(p.w, p.id)).parked_run_session_uuid).toBe(THREAD);
  });

  test("the daemon reporting the process gone is the same park", async () => {
    const p = await pausedBy(await underWay({ limit: true }), "person", 1);
    expect(await complete(p, { daemon_id: "d1" })).toBe(true);
    expect(await p.w.row(p.id)).toMatchObject({ status: "paused", parked_run_session_uuid: THREAD });
    expect((await told(p)).creator).toEqual([]);
  });
});

describe("a failure of a paused trigger's run that reaches the server with no one to tell", () => {
  test("goes to the person, in words true for a paused trigger", async () => {
    const p = await pausedBy(await underWay({ creator: false }));
    await fail(p, "Exceeded max runtime");
    const { bell } = await told(p);
    expect(bell).toHaveLength(1);
    expect(bell[0]).toMatchObject({ type: "task_failed" });
    expect(bell[0].message).toContain("while the trigger was paused");
    expect(bell[0].message).toContain("Exceeded max runtime");
  });

  test("of a trigger that was stopped stays as the person left it", async () => {
    const p = await pausedBy(await underWay());
    await p.w.t.mutation(api.agentTasks.cancelTask, { api_token: TOKEN, task_id: p.id });
    expect(await fail(p, "boom")).toBe(false);
    expect(await p.w.row(p.id)).toMatchObject({ status: "completed" });
    expect((await told(p)).creator).toEqual([]);
  });

  test("one whose message the session took already has run: a paused recurring trigger stays paused, a one-off ends", async () => {
    for (const kind of ["recurring", "once"] as const) {
      const p = await pausedBy(await underWay({ task: KINDS[kind] as any }), "person", 1);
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

describe("every place that asks whether a trigger has a run under way counts a paused one that has", () => {
  test("a daemon's completion of an inject firing whose message was accepted: the row is the firing's, paused or not", async () => {
    const p = await pausedBy(await underWay(), "person", 1);
    await p.w.t.run(async (ctx: any) => {
      const message = await ctx.db.insert("pending_messages", { conversation_id: p.creator, from_user_id: p.w.ids.user, content: "go", status: "delivered", created_at: T0 });
      await ctx.db.patch(p.id, { originating_conversation_id: p.creator, firing_message_id: message, firing_claimed_at: T0 });
    });
    expect(await complete(p, { daemon_id: "d1", summary: undefined })).toBe(true);
    expect((await p.w.row(p.id)).run_count).toBe(1);
  });

  test("the report of a run the trigger let go is dropped while a newer firing is under way, paused or not", async () => {
    const p = await pausedBy(await underWay(), "person", 1);
    const OLD = "019e0000-aaaa-bbbb-cccc-0000000000ff";
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { let_go_runs: [{ uuid: OLD, at: T0, replaced: true }], last_run_session_uuid: OLD }));
    expect(await complete(p, { run_session_uuid: OLD })).toBe(false);
    expect((await p.w.row(p.id)).run_count).toBe(0);
  });

  test("the kill of the session a paused trigger is bound to, in the middle of its run, gives up the run's park", async () => {
    const p = await pausedBy(await underWay({ agent: "codex" }));
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { originating_conversation_id: p.creator }));
    await p.w.t.run((ctx: any) => cancelTasksBoundToConversation(ctx, p.w.ids.user, p.creator));
    const row = await p.w.row(p.id);
    expect(row.status).toBe("completed");
    expect(row.parked_run_session_uuid).toBeUndefined();
  });

  test("recovery leaves the run to its trigger, and a switch's continue that the trigger took is refused, as with a running one", async () => {
    const p = await pausedBy(await underWay({ agent: "codex", limit: true }));
    await p.w.t.run((ctx: any) => ctx.db.patch(p.conv, { agent_task_id: p.id }));
    const held = await p.w.t.run(async (ctx: any) => [...(await heldByTrigger(ctx, [await ctx.db.get(p.conv)]))]);
    expect(held).toEqual([String(p.conv)]);
    const row = await p.w.row(p.id);
    const id = "acct-revive-1";
    await p.w.t.run((ctx: any) => ctx.db.insert("daemon_commands", { user_id: p.w.ids.user, command: "switch_account", args: JSON.stringify({ client_ids: { [String(p.conv)]: id } }), created_at: row.firing_claimed_at - 10 }));
    expect(await p.w.t.run(async (ctx: any) => refusesTakenSwitchContinue(ctx, await ctx.db.get(p.conv), id))).toBe(true);
  });
});

describe("a run a paused trigger's failure names is given up, and a late report of it does not end the next firing", () => {
  test("its thread is let go as every other failure path lets one go", async () => {
    const p = await pausedBy(await underWay({ agent: "codex" }), "person", 1);
    expect(await fail(p, "Exceeded max runtime (10min)", THREAD)).toBe(true);
    const row = await p.w.row(p.id);
    expect(row.parked_run_session_uuid).toBeUndefined();
    expect(row.let_go_runs?.map((r: any) => r.uuid)).toEqual([THREAD]);
    expect(await resume(p)).toBe(true);
    await due(p);
    expect(await claim(p.w, p.id, resumes)).not.toBeNull(); // the next firing, on a new run
    expect(await complete(p, { run_session_uuid: THREAD })).toBe(false); // the late report of the old one
    expect(await p.w.row(p.id)).toMatchObject({ status: "running", run_count: 0 });
  });

  test("a run that parks while its trigger is paused promises no time: it goes on after the resume", async () => {
    const p = await pausedBy(await underWay({ limit: true }), "person", 1);
    expect(await fail(p, "hit a limit")).toBe(true);
    const summary = (await p.w.row(p.id)).last_run_summary as string;
    expect(summary).toBe("Parked at a usage limit; it goes on after the trigger is resumed");
    await resume(p);
    expect((await p.w.row(p.id)).last_run_summary).toBe(summary);
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { status: "scheduled" }));
    const unpaused = await underWay({ limit: true });
    await fail(unpaused, "hit a limit");
    expect((await unpaused.w.row(unpaused.id)).last_run_summary).toMatch(/^Parked at a usage limit; resumes 20\d\d-/);
  });
});

describe("a paused row whose lease nobody keeps any more", () => {
  const live = () => Date.now() + 120_000;
  const lapsed = () => Date.now() - 1000;
  const paused = async (leaseAt: () => number, agent: Agent = "codex") => {
    const p = await pausedBy(await underWay({ agent, limit: agent === "codex" }), "person", 0);
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { lease_expires_at: leaseAt() }));
    return p;
  };

  test("recovery's hold: a run its trigger drives holds it, one nobody drives does not, and a running row holds it whatever its lease", async () => {
    const heldOf = async (p: any) => p.w.t.run(async (ctx: any) => { await ctx.db.patch(p.conv, { agent_task_id: p.id }); return [...(await heldByTrigger(ctx, [await ctx.db.get(p.conv)]))]; });
    expect(await heldOf(await paused(live))).toHaveLength(1);
    expect(await heldOf(await paused(lapsed))).toEqual([]);
    const running = await underWay({ agent: "codex", limit: true });
    await running.w.t.run((ctx: any) => ctx.db.patch(running.id, { lease_expires_at: lapsed() }));
    expect(await heldOf(running)).toHaveLength(1);
  });

  test("an unread wake: a run driven reads it, one nobody drives leaves it unread", async () => {
    const pr = { shepherd_last_wake_at: T0 };
    const task = (status: string, at: number) => ({ status, lease_holder: "d1", lease_expires_at: at, last_run_at: undefined }) as any;
    expect(holdsUnread(pr, task("paused", live()))).toBe(false);
    expect(holdsUnread(pr, task("paused", lapsed()))).toBe(true);
    expect(holdsUnread(pr, task("running", lapsed()))).toBe(false);
  });

  test("the report of a run the trigger let go: dropped while a firing is driven, taken as any when nobody drives it", () => {
    const task = (status: string, at: number) => ({ status, lease_holder: "d1", lease_expires_at: at, let_go_runs: [{ uuid: "old", at: T0, replaced: true }], last_run_session_uuid: "old" }) as any;
    expect(olderRunReport(task("paused", live()), "old")).toBe("drop");
    expect(olderRunReport(task("paused", lapsed()), "old")).toBeUndefined();
    expect(olderRunReport(task("running", lapsed()), "old")).toBe("drop");
  });

  test("a switch's continue that the trigger took: refused while its firing is driven, and not once nobody drives it", async () => {
    const refused = async (p: any) => {
      await p.w.t.run((ctx: any) => ctx.db.patch(p.conv, { agent_task_id: p.id }));
      const row = await p.w.row(p.id);
      const id = "acct-revive-1";
      await p.w.t.run((ctx: any) => ctx.db.insert("daemon_commands", { user_id: p.w.ids.user, command: "switch_account", args: JSON.stringify({ client_ids: { [String(p.conv)]: id } }), created_at: row.firing_claimed_at - 10 }));
      return p.w.t.run(async (ctx: any) => refusesTakenSwitchContinue(ctx, await ctx.db.get(p.conv), id));
    };
    expect(await refused(await paused(live))).toBe(true);
    expect(await refused(await paused(lapsed))).toBe(false);
  });

  test("a resume of it goes to running, and the reclaim takes it once", async () => {
    const p = await paused(lapsed, "claude");
    expect(await resume(p)).toBe(true);
    expect(await p.w.row(p.id)).toMatchObject({ status: "running", lease_holder: "d1" });
    expect(await p.w.t.mutation(internal.agentTasks.reclaimStaleTasks, {})).toBe(1);
    expect(await p.w.t.mutation(internal.agentTasks.reclaimStaleTasks, {})).toBe(0);
  });

  test("a machine that slept beats on it, and a daemon's hand-back or precheck skip takes its lease off and records nothing", async () => {
    const slept = await paused(lapsed, "claude");
    expect(await beat(slept)).toBe(true);
    expect((await slept.w.row(slept.id)).lease_expires_at).toBeGreaterThan(Date.now());
    const skipped = await paused(live, "claude");
    const before = await skipped.w.row(skipped.id);
    expect(await skipped.w.t.mutation(api.agentTasks.skipTaskRun, { api_token: TOKEN, task_id: skipped.id, daemon_id: "d1", command: "true", timed_out: false, duration_ms: 1, reason: "nothing to do" })).toBe(true);
    const after = await skipped.w.row(skipped.id);
    expect(after.lease_holder).toBeUndefined();
    expect(after.status).toBe("paused");
    for (const k of ["run_count", "last_run_summary", "last_run_failed", "run_at", "retry_count"] as const) expect(after[k]).toBe(before[k]); // nothing recorded, nothing armed
    const back = await paused(live, "claude");
    const claimedAt = (await back.w.row(back.id)).firing_claimed_at;
    await back.w.t.mutation(api.agentTasks.handBackFirings, { api_token: TOKEN, daemon_id: "d1", firings: [{ task_id: back.id, claimed_at: claimedAt - 1 }] });
    expect((await back.w.row(back.id)).lease_holder).toBe("d1"); // an earlier claim's hand-back is not this firing's
    expect(await back.w.t.mutation(api.agentTasks.handBackFirings, { api_token: TOKEN, daemon_id: "d1", firings: [{ task_id: back.id, claimed_at: (await back.w.row(back.id)).firing_claimed_at }] })).toBe(0);
    expect(await back.w.row(back.id)).toMatchObject({ status: "paused" });
    expect((await back.w.row(back.id)).lease_holder).toBeUndefined();
    expect(await resume(back)).toBe(true);
    expect((await back.w.row(back.id)).status).toBe("scheduled");
    const other = await paused(live, "claude");
    expect(await other.w.t.mutation(api.agentTasks.skipTaskRun, { api_token: TOKEN, task_id: other.id, daemon_id: "d2", command: "true", timed_out: false, duration_ms: 1, reason: "x" })).toBe(false); // not its daemon's
    expect((await other.w.row(other.id)).lease_holder).toBe("d1");
  });
});

describe("an edit of a paused trigger whose run goes on", () => {
  const edit = (p: any, fields: Record<string, unknown>) => p.w.t.mutation(api.agentTasks.updateTask, { api_token: TOKEN, task_id: p.id, ...fields } as any);
  const tomorrow = T0 + 24 * H;

  test.each([
    ["the time of a one-off", "claude", KINDS.once, { schedule_type: "once", run_at: tomorrow }],
    ["the agent", "claude", KINDS.recurring, { agent_type: "codex" }],
    ["the account", "claude", KINDS.recurring, { cc_account: "fleet" }],
    ["the model", "codex", KINDS.recurring, { model: "another" }],
  ] as const)("%s is refused as on a running one, and the run's report is taken", async (_what, agent, task, fields) => {
    const p = await pausedBy(await underWay({ agent, task }));
    const before = await p.w.row(p.id);
    expect(await edit(p, fields)).toEqual({ ok: false, changed: [], status: "running" });
    expect(await p.w.row(p.id)).toEqual(before);
    expect(await complete(p)).toBe(true);
    expect(await p.w.row(p.id)).toMatchObject({ run_count: 1, last_run_summary: "all done" });
  });

  test("the prompt is taken, and the run goes on", async () => {
    const p = await pausedBy(await underWay());
    expect(await edit(p, { prompt: "look twice" })).toMatchObject({ ok: true, changed: ["prompt"] });
    expect(await p.w.row(p.id)).toMatchObject({ status: "paused", lease_holder: "d1", prompt: "look twice" });
    expect(await beat(p)).toBe(true);
  });

  test("once its daemon is gone every edit is taken, and the firing it replaces is over: the new time holds after the resume", async () => {
    const p = await pausedBy(await underWay({ task: KINDS.once }));
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { lease_expires_at: Date.now() - 1 }));
    expect(await edit(p, { schedule_type: "once", run_at: tomorrow })).toMatchObject({ ok: true });
    expect(await resume(p)).toBe(true);
    await p.w.t.mutation(internal.agentTasks.reclaimStaleTasks, {});
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", run_at: tomorrow, retry_count: 0 });
  });
});

describe("an event trigger paused with its project, with a time of its own to run at", () => {
  const noEvents = { ...KINDS.event, pending_events: undefined };
  const more = [{ event_type: "push", title: "pushed since", at: T0 }];

  test.each([["no event waits", undefined], ["an event waits too", more]] as const)("the look again its run asked for holds after the project resumes, when %s", async (_what, pending_events) => {
    const p = await pausedBy(await underWay({ task: noEvents }), "project");
    const at = Date.now() + H;
    expect(await complete(p, { rearm_at: at })).toBe(true);
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { pending_events }));
    expect(await p.w.row(p.id)).toMatchObject({ status: "paused", run_at: at });
    await resumeBy("project", p);
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", run_at: at });
  });

  test.each([["no event waits", undefined], ["an event waits too", more]] as const)("its run parked at a usage limit is taken up at the reset, when %s", async (_what, pending_events) => {
    const p = await pausedBy(await underWay({ task: { ...noEvents, pending_events }, limit: true }), "project");
    expect(await fail(p, "limit")).toBe(true);
    const { run_at } = await p.w.row(p.id);
    expect(run_at).toBeGreaterThan(Date.now());
    await resumeBy("project", p);
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", run_at, parked_run_session_uuid: THREAD });
    await due(p);
    expect(await claim(p.w, p.id)).toMatchObject({ parked_run_session_uuid: THREAD });
  });

  test("one with nothing to run for stays disarmed, and a time that has passed means now", async () => {
    const p = await pausedBy(await underWay({ task: noEvents }), "project");
    await complete(p);
    await resumeBy("project", p);
    expect((await p.w.row(p.id)).run_at).toBeUndefined();
    const q = await pausedBy(await underWay({ task: noEvents }), "project");
    await complete(q, { rearm_at: Date.now() + H });
    await due(q);
    await resumeBy("project", q);
    expect((await q.w.row(q.id)).run_at).toBeGreaterThanOrEqual(Date.now() - 1000);
  });
});

describe("activating a paused routine whose run goes on", () => {
  const activate = (p: any) => p.w.t.mutation((api as any).orgTemplates.activateRoutine, { api_token: TOKEN, task_id: p.id });

  test("leaves the run its firing: its daemon keeps beating, its report is counted once, and the next run is the schedule's", async () => {
    const p = await pausedBy(await underWay({ task: { precheck: "exit 1" } }), "role");
    const { run_at } = await p.w.row(p.id);
    expect(await activate(p)).toBe(true);
    const row = await p.w.row(p.id);
    expect(row).toMatchObject({ status: "running", lease_holder: "d1", run_at });
    expect(row.precheck).toBeUndefined(); // the gate a template install left is lifted all the same
    expect(row.paused_by_role_id).toBeUndefined();
    expect(await beat(p)).toBe(true);
    expect(await complete(p)).toBe(true);
    const after = await p.w.row(p.id);
    expect(after).toMatchObject({ status: "scheduled", run_count: 1, last_run_summary: "all done" });
    expect(after.run_at).toBeGreaterThan(Date.now());
    expect(after.lease_holder).toBeUndefined();
  });

  test("once its daemon is gone it arms the first run one interval out, as for any paused routine", async () => {
    const p = await pausedBy(await underWay());
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { lease_expires_at: Date.now() - 1 }));
    expect(await activate(p)).toBe(true);
    const row = await p.w.row(p.id);
    expect(row.status).toBe("scheduled");
    expect(row.run_at).toBeGreaterThan(Date.now() + H - 60_000);
  });
});

describe("the mark a paused trigger's run wears in the apps", () => {
  const MIN = 60_000;
  /** What the web's changes feed sends this account past the cursor, read as the browser's store would. */
  const feed = (p: P, since: number) => p.w.t.run((ctx: any) => (webListChanged as any)._handler({ db: ctx.db, auth: { getUserIdentity: async () => ({ subject: `${p.w.ids.user}|session` }) } }, { since }));
  const sent = async (p: P, since: number) => (await feed(p, since)).rows.find((r: any) => String(r._id) === String(p.id));
  const at = (ms: number) => setSystemTime(new Date(ms));

  test("a beat more than five minutes after the pause reaches the feed with its fresh lease, and the row still reads as going", async () => {
    const p = await pausedBy(await underWay(), "person", 0);
    const pausedAt = Date.now();
    for (let i = 1; i <= 6; i++) {
      at(pausedAt + i * MIN);
      expect(await beat(p)).toBe(true);
    }
    const now = pausedAt + 6 * MIN;
    const row = await sent(p, pausedAt + 5 * MIN); // the cursor a window holds: past the pause and the claim
    expect(row).toBeDefined(); // red without the paused beat's touched_at: the feed would hold the lease as it was at the pause
    expect(row.lease_expires_at).toBeGreaterThan(now + MIN);
    expect(pausedRunGoing(row, now)).toBe(true);
  });

  test("the run's end takes the mark at once, with the row in the feed", async () => {
    const p = await pausedBy(await underWay(), "person", 2);
    const before = Date.now();
    at(before + MIN);
    expect(await complete(p, { daemon_id: "d1" })).toBe(true);
    const row = await sent(p, before);
    expect(row).toMatchObject({ status: "paused" });
    expect(row.lease_holder).toBeUndefined();
    expect(pausedRunGoing(row, Date.now())).toBe(false);
  });

  test("a daemon that died takes it when the lease lapses, by the clock, with nothing written", async () => {
    const p = await pausedBy(await underWay(), "person", 0);
    const pausedAt = Date.now();
    at(pausedAt + MIN);
    expect(await beat(p)).toBe(true);
    const last = await p.w.row(p.id);
    expect(pausedRunGoing(last, pausedAt + 2 * MIN)).toBe(true);
    at(pausedAt + 20 * MIN);
    const after = await p.w.row(p.id);
    expect(after).toEqual(last); // no server write: reclaim looks at no paused row
    expect(pausedRunGoing(after, Date.now())).toBe(false);
    expect(after.lease_holder).toBe("d1"); // still the firing's (resume and the reports ask firingUnderWay), only nobody's drive
  });

  test("a row that is not paused, or that holds no lease, is never the mark", async () => {
    const p = await pausedBy(await underWay(), "person", 0);
    const row = await p.w.row(p.id);
    expect(pausedRunGoing({ ...row, status: "running" }, Date.now())).toBe(false);
    expect(pausedRunGoing({ ...row, lease_holder: undefined }, Date.now())).toBe(false);
  });
});
