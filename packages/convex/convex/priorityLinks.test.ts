// A priority's work path (lib/priorityLinks.ts): its linked tasks are its task
// refs and the tasks of its plan refs, and its mapped sessions count too, its
// own priority session aside. Once an item finished and none is in flight
// (tasks in progress or in review; sessions working, waiting on a person or
// parked) its work has stopped: done at the latest finish, or evaluating when
// its priority session runs it. Unstarted and dropped tasks, idle sessions and
// task tiers never hold it. Work back in flight puts it back. Every write that
// moves a linked task re-settles it, with no pass; the sweep picks up sessions.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { patchTask } from "./lib/taskWrite";
import { setTaskStatus } from "./orgInit";
import { createTaskAs } from "./tasks";
import { addRefs, movedDoneAt, settleStatus } from "./lib/priorityLinks";
import { internal } from "./_generated/api";
import { MILESTONES_GONE, pathStatus, personHeld } from "@codecast/shared/contracts/priorities";
import type { Id } from "./_generated/dataModel";
import { typedIn } from "./priorityPassRun.testkit";

setDefaultTimeout(60_000);

const TOKEN = "cc_test_priority_links_ada";
const H = 3_600_000;
const NOW = Date.now();

/**
 * Ada's personal workspace holds pri-1, linking ct-11 (high), ct-12 (medium)
 * and plan pl-1, whose tasks are ct-13 (urgent) and ct-14 (low). ct-15 (high)
 * is linked to nothing. No session links any of them: a task is found through
 * its owner.
 */
async function world({ features = { priorities: true } as Record<string, boolean> } = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const ada = await ctx.db.insert("users", { name: "Ada" } as any);
    await ctx.db.insert("api_tokens", { user_id: ada, token_hash: await hashToken(TOKEN), name: "cli", created_at: NOW, last_used_at: NOW } as any);
    const home = await ctx.db.insert("teams", { name: "Home", created_at: NOW, features } as any);
    await ctx.db.insert("team_memberships", { user_id: ada, team_id: home, role: "member", joined_at: 1 } as any);
    const ws = `user:${ada}`;
    const plan = await ctx.db.insert("plans", { user_id: ada, workspace: ws, short_id: "pl-1", title: "Plan", status: "active", source: "human", created_at: NOW, updated_at: NOW } as any);
    const task = (short_id: string, priority: string, fields: Record<string, unknown> = {}) => ctx.db.insert("tasks", {
      user_id: ada, workspace: ws, short_id, title: short_id, status: "open", task_type: "task", priority, source: "human",
      created_at: NOW, updated_at: NOW, ...fields,
    } as any);
    const ct1 = await task("ct-11", "high");
    const ct2 = await task("ct-12", "medium");
    const ct3 = await task("ct-13", "urgent", { plan_id: plan });
    const ct4 = await task("ct-14", "low", { plan_id: plan });
    const ct5 = await task("ct-15", "high");
    const p1 = await ctx.db.insert("priorities", {
      user_id: ada, workspace: ws, short_id: "pri-1", title: "Ship it", summary: "", status: "active", ai_rank: 3,
      refs: [{ kind: "task", id: "ct-11", by: "pass" }, { kind: "task", id: "ct-12", by: "pass" }, { kind: "plan", id: "pl-1", by: "pass" }],
      first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW, session_count: 0,
    } as any);
    return { ada, ws, plan, p1, ct1, ct2, ct3, ct4, ct5 };
  });
  return { t, ...ids };
}

const rowOf = (t: any, p: Id<"priorities">) => t.run((ctx: any) => ctx.db.get(p));
// A task write schedules the settle of the priorities linking it (priorityTaskSettle): run it, as the backend would.
const settled = async (t: any, write: Promise<unknown>) => {
  await write;
  await new Promise((started) => setTimeout(started, 0));
  await t.finishInProgressScheduledFunctions();
};
const update = (t: any, id: Id<"tasks">, patch: Record<string, unknown>) => settled(t, t.run(async (ctx: any) => patchTask(ctx, await ctx.db.get(id), patch)));
const close = (t: any, id: Id<"tasks">, at: number) => update(t, id, { status: "done", closed_at: at, updated_at: NOW });

describe("a priority leaves active once its work stops, without waiting for a pass", () => {
  test("a task closing with nothing else in flight marks it done at that close, keeping its place; a task back in flight reopens it", async () => {
    const { t, p1, ct1, ct3 } = await world();
    await update(t, ct1, { status: "in_progress" });
    await close(t, ct3, NOW - 5 * H);
    expect(await rowOf(t, p1)).toMatchObject({ status: "active", finished: 1, in_flight: 1 });
    await close(t, ct1, NOW - 3 * H);
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", done_at: NOW - 3 * H, ai_rank: 3, finished: 2, in_flight: 0 });
    await update(t, ct1, { status: "in_progress", closed_at: undefined });
    const reopened = await rowOf(t, p1);
    expect(reopened).toMatchObject({ status: "active", ai_rank: 3, finished: 1, in_flight: 1 });
    expect(reopened.done_at).toBeUndefined();
  });

  test("unstarted tasks and task tiers never hold it: a medium task closing finishes it while high ones sit unstarted", async () => {
    const { t, p1, ct2 } = await world();
    await close(t, ct2, NOW - H);
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", done_at: NOW - H, finished: 1, in_flight: 0, critical_done: 0, critical_total: 2 });
  });

  test("a task in review holds it, and a dropped one does not", async () => {
    const { t, p1, ct1, ct2, ct3 } = await world();
    await update(t, ct1, { status: "in_review" });
    await update(t, ct3, { status: "in_progress" });
    await close(t, ct2, NOW - H);
    expect(await rowOf(t, p1)).toMatchObject({ status: "active", in_flight: 2 });
    await update(t, ct3, { status: "dropped" });
    expect((await rowOf(t, p1)).status).toBe("active");
    await close(t, ct1, NOW - H / 2);
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", done_at: NOW - H / 2 });
  });

  test("raising or lowering a task's tier never moves it; the critical counts follow for display", async () => {
    const { t, p1, ct1, ct2, ct4 } = await world();
    await close(t, ct2, NOW - H);
    expect((await rowOf(t, p1)).status).toBe("done");
    await update(t, ct4, { priority: "urgent" });
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", critical_total: 3 });
    await update(t, ct1, { priority: "low" });
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", critical_total: 2 });
  });

  test("a task in flight joining a linked plan reopens it, and one leaving it can finish it", async () => {
    const { t, p1, plan, ct2, ct5 } = await world();
    await close(t, ct2, NOW - H);
    await update(t, ct5, { status: "in_progress" });
    expect((await rowOf(t, p1)).status).toBe("done");
    await update(t, ct5, { plan_id: plan });
    expect((await rowOf(t, p1)).status).toBe("active");
    await update(t, ct5, { plan_id: undefined });
    expect((await rowOf(t, p1)).status).toBe("done");
  });

  test("reopening one whose place the pass has since ended puts it after every active one", async () => {
    const { t, ada, ws, p1, ct2 } = await world();
    await t.run((ctx: any) => ctx.db.insert("priorities", {
      user_id: ada, workspace: ws, short_id: "pri-2", title: "Other", summary: "", status: "active", ai_rank: 5, refs: [],
      first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW, session_count: 0,
    } as any));
    await close(t, ct2, NOW - H);
    await t.run((ctx: any) => ctx.db.patch(p1, { ai_rank: undefined }));
    await update(t, ct2, { status: "in_progress", closed_at: undefined });
    expect(await rowOf(t, p1)).toMatchObject({ status: "active", ai_rank: 6 });
  });

  test("an org proposal's close (orgInit setTaskStatus) settles it the same way", async () => {
    const { t, p1, ct1 } = await world();
    await update(t, ct1, { status: "in_progress" });
    expect((await rowOf(t, p1)).status).toBe("active");
    await settled(t, t.run(async (ctx: any) => setTaskStatus(ctx, { team_id: null } as any, await ctx.db.get(ct1), "done", NOW)));
    expect((await rowOf(t, p1)).status).toBe("done");
  });

  test("the person's reopening holds until work finishes after it; a set-aside never moves", async () => {
    const { t, p1, ct1, ct2, ct3 } = await world();
    // Restored with two items already finished: those finish nothing.
    for (const id of [ct1, ct3]) await t.run((ctx: any) => ctx.db.patch(id, { status: "done", closed_at: NOW - 2 * H }));
    await t.run((ctx: any) => ctx.db.patch(p1, { status: "active", status_set_by: "person", reopened_total: 2, finished: 2, in_flight: 0 }));
    await t.run((ctx: any) => settleStatus(ctx, p1));
    expect((await rowOf(t, p1)).status).toBe("active");
    await close(t, ct2, NOW - H);
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", done_at: NOW - H });

    const aside = await world();
    await aside.t.run((ctx: any) => ctx.db.patch(aside.p1, { status: "set_aside" }));
    await close(aside.t, aside.ct2, NOW - H);
    expect((await rowOf(aside.t, aside.p1)).status).toBe("set_aside");
  });

  test("a restore from before the work path takes what finished at its first settle as its baseline", async () => {
    const { t, p1, ct1, ct2 } = await world();
    await t.run((ctx: any) => ctx.db.patch(ct1, { status: "done", closed_at: NOW - 2 * H }));
    // Restored under the old rule: reopened_total was its critical total, and no work path was stored.
    await t.run((ctx: any) => ctx.db.patch(p1, { status: "active", status_set_by: "person", reopened_total: 0 }));
    await t.run((ctx: any) => settleStatus(ctx, p1));
    expect(await rowOf(t, p1)).toMatchObject({ status: "active", reopened_total: 1, finished: 1 });
    await close(t, ct2, NOW - H);
    expect((await rowOf(t, p1)).status).toBe("done");
  });

  test("a done priority stays done as its work in flight shrinks, and reopens once more is in flight than it settled at", async () => {
    const { t, p1, ct1, ct3 } = await world();
    for (const id of [ct1, ct3]) await t.run((ctx: any) => ctx.db.patch(id, { status: "in_progress" }));
    // Done with ct-11 and ct-13 in flight (its person or an older rule left them): those are its baseline.
    await t.run((ctx: any) => ctx.db.patch(p1, { status: "done", done_at: NOW - H, finished: 0, in_flight: 2 }));
    await update(t, ct1, { status: "open" });
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", in_flight: 1 });
    await close(t, ct3, NOW - H);
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", finished: 1, in_flight: 0 });
    await update(t, ct3, { status: "in_progress", closed_at: undefined });
    expect(await rowOf(t, p1)).toMatchObject({ status: "active", in_flight: 1 });
  });

  test("a done priority that never stored its work path takes its first settle as the baseline: nothing reopens it then", async () => {
    const { t, p1, ct1, ct3 } = await world();
    await t.run((ctx: any) => ctx.db.patch(ct1, { status: "in_progress" }));
    await t.run((ctx: any) => ctx.db.patch(p1, { status: "done", done_at: NOW - H, critical_done: 0, critical_total: 2 }));
    await t.run((ctx: any) => settleStatus(ctx, p1));
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", in_flight: 1 });
    await update(t, ct3, { status: "in_progress" });
    expect((await rowOf(t, p1)).status).toBe("active");
  });

  test("a priority with nothing finished never leaves active, and one already done stays done", async () => {
    const { t, p1, ct1 } = await world();
    await update(t, ct1, { status: "in_progress" });
    await update(t, ct1, { status: "open" });
    expect(await rowOf(t, p1)).toMatchObject({ status: "active", finished: 0, in_flight: 0 });
    await t.run((ctx: any) => ctx.db.patch(p1, { status: "done", done_at: NOW - H }));
    await t.run((ctx: any) => settleStatus(ctx, p1));
    expect((await rowOf(t, p1)).status).toBe("done");
  });

  test("with priorities off in the task's workspace, a close settles nothing", async () => {
    const { t, p1, ct1, ct3 } = await world({ features: {} });
    await close(t, ct1, NOW - 2 * H);
    await close(t, ct3, NOW - H);
    expect((await rowOf(t, p1)).status).toBe("active");
  });
});

describe("its mapped sessions are on its work path; its own priority session is not", () => {
  /** A session mapped to pri-1 with a pin, and optionally a running process. */
  const session = (t: any, ada: Id<"users">, p1: Id<"priorities">, n: number, fields: Record<string, unknown>, agent_status?: string) => t.run(async (ctx: any) => {
    const id = await ctx.db.insert("conversations", {
      user_id: ada, agent_type: "claude_code", session_id: `sess-${n}`, short_id: `jx7ses${n}`, title: `s${n}`,
      started_at: NOW, updated_at: NOW - n * H, message_count: 4, is_private: true, status: "active", priority_id: p1, ...fields,
    } as any);
    if (agent_status) await ctx.db.insert("managed_sessions", { session_id: `sess-${n}`, conversation_id: id, user_id: ada, pid: 1, started_at: NOW, last_heartbeat: Date.now(), agent_status, agent_status_updated_at: Date.now() } as any);
    return id;
  });
  const pin = (status: string) => ({ thread_state: "x", thread_state_status: status, thread_state_at: NOW });
  /** One full sweep, each leg in turn (the backend chains them through the scheduler). */
  const sweep = async (t: any) => {
    for (const status of ["active", "evaluating", "done"]) await t.mutation((internal as any).priorityWorkSweep.sweep, { status });
  };

  test("a dormant, blocked or working session holds it; done, killed and idle ones do not, and a done or killed one finishes work", async () => {
    const { t, ada, p1 } = await world();
    await session(t, ada, p1, 1, pin("done"));
    const parked = await session(t, ada, p1, 2, pin("dormant"));
    await t.run((ctx: any) => settleStatus(ctx, p1));
    expect(await rowOf(t, p1)).toMatchObject({ status: "active", finished: 1, in_flight: 1 });
    await t.run((ctx: any) => ctx.db.patch(parked, { thread_state_status: "blocked" }));
    await t.run((ctx: any) => settleStatus(ctx, p1));
    expect((await rowOf(t, p1)).status).toBe("active");
    await t.run((ctx: any) => ctx.db.patch(parked, { inbox_killed_at: NOW - 2 * H }));
    await session(t, ada, p1, 3, {});
    await t.run((ctx: any) => settleStatus(ctx, p1));
    // Done when the last of them finished (the done pin's time, not the kill's); the idle one neither finished nor holds it.
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", finished: 2, in_flight: 0, done_at: NOW });
  });

  test("a closed session a machine woke is still in flight while its turn runs: the priority does not finish under it", async () => {
    const { t, ada, p1 } = await world();
    await session(t, ada, p1, 1, pin("done"));
    await session(t, ada, p1, 2, { inbox_closed_at: NOW, inbox_stashed_at: NOW, inbox_stash_hidden: true }, "working");
    await t.run((ctx: any) => settleStatus(ctx, p1));
    expect(await rowOf(t, p1)).toMatchObject({ status: "active", finished: 1, in_flight: 1 });
  });

  test("a turn longer than the status trust window stays working while its conversation moves", async () => {
    const { t, ada, p1, ct2 } = await world();
    await t.run((ctx: any) => ctx.db.patch(ct2, { status: "done", closed_at: NOW - H }));
    const s = await session(t, ada, p1, 1, {}, "working");
    // Working since 90 minutes ago, its last message a minute ago.
    await t.run(async (ctx: any) => {
      const m = await ctx.db.query("managed_sessions").first();
      await ctx.db.patch(m._id, { agent_status_updated_at: Date.now() - 90 * 60_000 });
      await ctx.db.patch(s, { updated_at: Date.now() - 60_000 });
    });
    await t.run((ctx: any) => settleStatus(ctx, p1));
    expect(await rowOf(t, p1)).toMatchObject({ status: "active", in_flight: 1 });
  });

  test("a session quiet for two weeks holds nothing, whatever stale flag it carries", async () => {
    const { t, ada, p1, ct2 } = await world();
    await t.run((ctx: any) => ctx.db.patch(ct2, { status: "done", closed_at: NOW - H }));
    await session(t, ada, p1, 1, { session_error: "old", armed_trigger_kind: "every", updated_at: NOW - 15 * 24 * H });
    // Pinned done with a monitor still armed: done.
    await session(t, ada, p1, 2, { ...pin("done"), armed_trigger_kind: "every" });
    await t.run((ctx: any) => settleStatus(ctx, p1));
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", in_flight: 0, finished: 2 });
  });

  test("a worker a session spawned holds it; a Task-tool subagent and a trigger run do not", async () => {
    const { t, ada, p1, ct2 } = await world();
    await t.run((ctx: any) => ctx.db.patch(ct2, { status: "done", closed_at: NOW - H }));
    const parent = await session(t, ada, p1, 1, pin("done"));
    await session(t, ada, p1, 2, { is_subagent: true, runs_in_parent: true, ...pin("dormant") });
    await session(t, ada, p1, 3, { agent_task_id: "tr-1", ...pin("dormant") });
    await t.run((ctx: any) => settleStatus(ctx, p1));
    expect((await rowOf(t, p1)).status).toBe("done");
    await t.run((ctx: any) => ctx.db.patch(p1, { status: "active", in_flight: 0 }));
    await session(t, ada, p1, 4, { parent_conversation_id: parent, is_subagent: true, runs_in_parent: false, ...pin("dormant") });
    await t.run((ctx: any) => settleStatus(ctx, p1));
    expect(await rowOf(t, p1)).toMatchObject({ status: "active", in_flight: 1 });
  });

  test("one the person put to sleep keeps its status until it wakes", async () => {
    const { t, p1, ct2 } = await world();
    await t.run((ctx: any) => ctx.db.patch(p1, { snoozed_until: Date.now() + 24 * H }));
    await close(t, ct2, NOW - H);
    expect(await rowOf(t, p1)).toMatchObject({ status: "active", finished: 1 });
    await t.run((ctx: any) => ctx.db.patch(p1, { snoozed_until: Date.now() - 1 }));
    await t.run((ctx: any) => settleStatus(ctx, p1));
    expect((await rowOf(t, p1)).status).toBe("done");
  });

  test("an unpinned session whose process is mid-turn is working; a permission prompt needs the person", async () => {
    const { t, ada, p1, ct2 } = await world();
    await t.run((ctx: any) => ctx.db.patch(ct2, { status: "done", closed_at: NOW - H }));
    await session(t, ada, p1, 1, {}, "working");
    await t.run((ctx: any) => settleStatus(ctx, p1));
    expect(await rowOf(t, p1)).toMatchObject({ status: "active", in_flight: 1 });
    await t.run(async (ctx: any) => {
      const m = await ctx.db.query("managed_sessions").first();
      await ctx.db.patch(m._id, { agent_status: "permission_blocked" });
    });
    await t.run((ctx: any) => settleStatus(ctx, p1));
    expect((await rowOf(t, p1)).status).toBe("active");
    await t.run(async (ctx: any) => {
      const m = await ctx.db.query("managed_sessions").first();
      await ctx.db.patch(m._id, { agent_status: "idle" });
    });
    await t.run((ctx: any) => settleStatus(ctx, p1));
    expect((await rowOf(t, p1)).status).toBe("done");
  });

  test("its own priority session never holds it, and a worker's never counts", async () => {
    const { t, ada, p1, ct2 } = await world();
    await t.run((ctx: any) => ctx.db.patch(ct2, { status: "done", closed_at: NOW - H }));
    const own = await session(t, ada, p1, 1, pin("dormant"));
    await session(t, ada, p1, 2, { ...pin("dormant"), is_subagent: true, runs_in_parent: true });
    await t.run((ctx: any) => ctx.db.patch(p1, { session_id: own }));
    await t.run((ctx: any) => settleStatus(ctx, p1));
    // Its work stopped, so its live session judges the goal.
    expect(await rowOf(t, p1)).toMatchObject({ status: "evaluating", in_flight: 0 });
  });

  test("the sweep settles open priorities a session's own move left behind", async () => {
    const { t, ada, p1, ct2 } = await world();
    await t.run((ctx: any) => ctx.db.patch(ct2, { status: "done", closed_at: NOW - H }));
    const s = await session(t, ada, p1, 1, pin("dormant"));
    await t.run((ctx: any) => settleStatus(ctx, p1));
    expect((await rowOf(t, p1)).status).toBe("active");
    // The session finishes: no task moved, so only the sweep sees it.
    await t.run((ctx: any) => ctx.db.patch(s, { thread_state_status: "done" }));
    await sweep(t);
    expect((await rowOf(t, p1)).status).toBe("done");
    // Working on it again through a session reopens it, on the next sweep.
    await t.run((ctx: any) => ctx.db.patch(s, { thread_state_status: "dormant", thread_state_at: Date.now() }));
    await sweep(t);
    expect(await rowOf(t, p1)).toMatchObject({ status: "active", in_flight: 1 });
  });

  test("the done leg keeps its window across pages, so a cursor is never asked of another range", async () => {
    const { t } = await world();
    const first = await t.mutation((internal as any).priorityWorkSweep.sweep, { status: "done", since: 123 });
    expect(first.next).toBeNull();
    // A page that is not the last carries its window on.
    await t.run(async (ctx: any) => {
      const p = await ctx.db.query("priorities").first();
      for (let i = 0; i < 5; i++) await ctx.db.insert("priorities", { ...p, _id: undefined, _creationTime: undefined, short_id: `pri-${10 + i}`, status: "done", done_at: NOW - i * H, finished: 1, in_flight: 0 });
    });
    const page = await t.mutation((internal as any).priorityWorkSweep.sweep, { status: "done", since: 123 });
    expect(page.next).toMatchObject({ status: "done", since: 123 });
  });

  test("the sweep leaves a done priority older than its reopen window alone", async () => {
    const { t, ada, p1 } = await world();
    await t.run((ctx: any) => ctx.db.patch(p1, { status: "done", done_at: NOW - 30 * 24 * H, finished: 1, in_flight: 0 }));
    await session(t, ada, p1, 1, pin("dormant"));
    await sweep(t);
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", in_flight: 0 });
  });
});

describe("a priority's own session holds its status, as the person does", () => {
  const stopped = { finished: 2, in_flight: 0, finished_at: NOW - H };
  const busy = { finished: 1, in_flight: 2, finished_at: null };

  test("pathStatus: a done its session set is never reopened, and an active one it set is never finished, by the path", () => {
    const sessionDone = { status: "done", status_set_by: "session", in_flight: 0 };
    expect(pathStatus(sessionDone, busy)).toBeNull();
    expect(pathStatus({ ...sessionDone, status_set_by: undefined }, busy)).toBe("active");
    expect(pathStatus({ status: "active", status_set_by: "session" }, stopped)).toBeNull();
  });

  test("pathStatus: with a priority session its stopped work makes it evaluating, never done; without one, done", () => {
    const active = { status: "active", in_flight: 1 };
    expect(pathStatus(active, stopped)).toBe("done");
    expect(pathStatus(active, stopped, { sessionRun: true })).toBe("evaluating");
    expect(pathStatus({ ...active, status_set_by: "person", reopened_total: 2 }, stopped, { sessionRun: true })).toBe("evaluating");
    // Work back in flight: active again; still stopped: stays.
    const evaluating = { status: "evaluating", in_flight: 0 };
    expect(pathStatus(evaluating, busy, { sessionRun: true })).toBe("active");
    expect(pathStatus(evaluating, stopped, { sessionRun: true })).toBeNull();
    // Nothing finished (only unstarted work, or none): never moves either way.
    const nothing = { finished: 0, in_flight: 0 };
    expect(pathStatus(active, nothing, { sessionRun: true })).toBeNull();
    expect(pathStatus(active, nothing)).toBeNull();
    // Its done, set aside or merged stand.
    const pathDone = { status: "done", in_flight: 0 };
    expect(pathStatus(pathDone, busy)).toBe("active");
    expect(pathStatus(pathDone, busy, { sessionRun: true })).toBeNull();
    for (const status of ["set_aside", "merged", "quiet"]) expect(pathStatus({ status }, stopped, { sessionRun: true })).toBeNull();
    // Its owner left priority sessions while it was evaluating: done or active by its path.
    expect(pathStatus(evaluating, busy)).toBe("active");
    expect(pathStatus(evaluating, stopped)).toBe("done");
  });

  test("personHeld: a done its session set is held; an active one is not", () => {
    expect(personHeld({ status: "done", status_set_by: "session" })).toBe(true);
    expect(personHeld({ status: "done", status_set_by: "pass" })).toBe(false);
    expect(personHeld({ status: "active", status_set_by: "session" })).toBe(false);
  });

  test("movedDoneAt: a done its session set keeps its own time", () => {
    expect(movedDoneAt({ status: "done", status_set_by: "session", done_at: NOW - 5 * H } as any, { finished_at: NOW - H })).toBeNull();
    expect(movedDoneAt({ status: "done", done_at: NOW - 5 * H, finished: 1 } as any, { finished_at: NOW - H })).toBe(NOW - H);
    // Never earlier, and never on a row the old rule finished.
    expect(movedDoneAt({ status: "done", done_at: NOW - H, finished: 1 } as any, { finished_at: NOW - 5 * H })).toBeNull();
    expect(movedDoneAt({ status: "done", done_at: NOW - 5 * H } as any, { finished_at: NOW - H })).toBeNull();
  });

  test("its own follow-up work never reopens a done its session marked, nor moves its date", async () => {
    const { t, p1, ct1, ct3, ct5, plan } = await world();
    await t.run((ctx: any) => ctx.db.patch(p1, { status: "done", status_set_by: "session", done_at: NOW - 4 * H, in_flight: 0 }));
    // A follow-up task joins its plan in flight, then the rest close later than its date.
    await t.run((ctx: any) => ctx.db.patch(ct5, { status: "in_progress" }));
    await update(t, ct5, { plan_id: plan });
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", status_set_by: "session", done_at: NOW - 4 * H, in_flight: 1 });
    for (const id of [ct1, ct3, ct5]) await close(t, id, NOW - H);
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", status_set_by: "session", done_at: NOW - 4 * H, critical_done: 3, critical_total: 3 });
  });
});

describe("linking settles at once", () => {
  test("a task created into a linked plan leaves a done priority done while unstarted, and reopens it once started", async () => {
    const { t, ada, p1, ct2 } = await world();
    await close(t, ct2, NOW - H);
    expect((await rowOf(t, p1)).status).toBe("done");
    await settled(t, t.run((ctx: any) => createTaskAs(ctx, ada, { title: "Web follow-up", priority: "high", plan_id: "pl-1", workspace: "personal" })));
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", critical_total: 3 });
    const made = await t.run((ctx: any) => ctx.db.query("tasks").filter((q: any) => q.eq(q.field("title"), "Web follow-up")).first());
    await update(t, made._id, { status: "in_progress" });
    expect((await rowOf(t, p1)).status).toBe("active");
  });

  test("a teammate's task linked under someone else's priority settles it when the teammate closes it", async () => {
    const t = convexTest(schema, allModules);
    const { ashotTask, p } = await t.run(async (ctx: any) => {
      const team = await ctx.db.insert("teams", { name: "Codecast", created_at: NOW, features: { priorities: true } });
      const jason = await ctx.db.insert("users", { name: "Jason" });
      const ashot = await ctx.db.insert("users", { name: "Ashot" });
      for (const u of [jason, ashot]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: 1 });
      const ws = `team:${team}`;
      const ashotTask = await ctx.db.insert("tasks", {
        user_id: ashot, team_id: team, workspace: ws, short_id: "ct-77", title: "Ashot's", status: "in_progress", task_type: "task", priority: "urgent", source: "human", created_at: NOW, updated_at: NOW,
      });
      const p = await ctx.db.insert("priorities", {
        user_id: jason, workspace: ws, short_id: "pri-7", title: "Jason's", summary: "", status: "active", ai_rank: 1, refs: [{ kind: "task", id: "ct-77", by: "link" }],
        first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW, session_count: 0,
      });
      return { ashotTask, p };
    });
    // The close itself reads no priority: it schedules their settle (priorityTaskSettle).
    await t.run(async (ctx: any) => patchTask(ctx, await ctx.db.get(ashotTask), { status: "done", closed_at: NOW - H, updated_at: NOW }));
    expect((await rowOf(t, p)).status).toBe("active");
    await settled(t, Promise.resolve());
    expect(await rowOf(t, p)).toMatchObject({ status: "done", done_at: NOW - H, finished: 1, in_flight: 0 });
  });

  test("linking a task in flight to a done priority reopens it, an unstarted one does not; linking a task twice keeps one ref", async () => {
    const { t, ada, ws, p1, ct2 } = await world();
    await close(t, ct2, NOW - H);
    await t.run((ctx: any) => addRefs(ctx, p1, [{ kind: "task", id: "ct-15", by: "person" }]));
    expect((await rowOf(t, p1)).status).toBe("done");
    await t.run((ctx: any) => ctx.db.insert("tasks", {
      user_id: ada, workspace: ws, short_id: "ct-16", title: "ct-16", status: "in_progress", task_type: "task", priority: "low", source: "human", created_at: NOW, updated_at: NOW,
    } as any));
    await t.run((ctx: any) => addRefs(ctx, p1, [{ kind: "task", id: "ct-16", by: "person" }, { kind: "task", id: "ct-11", by: "person" }]));
    const row = await rowOf(t, p1);
    expect(row).toMatchObject({ status: "active", in_flight: 1 });
    expect(row.refs.filter((r: any) => r.id === "ct-11")).toEqual([{ kind: "task", id: "ct-11", by: "pass" }]);
  });

  test("linking a task closed later to a done priority moves its done to that close; a person's done keeps their time", async () => {
    const { t, p1, ct1, ct3, ct5 } = await world();
    await close(t, ct1, NOW - 3 * H);
    await close(t, ct3, NOW - 2 * H);
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", done_at: NOW - 2 * H });
    await t.run((ctx: any) => ctx.db.patch(ct5, { status: "done", closed_at: NOW - H }));
    await t.run((ctx: any) => addRefs(ctx, p1, [{ kind: "task", id: "ct-15", by: "pass" }]));
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", done_at: NOW - H, finished: 3, critical_done: 3, critical_total: 3 });
    await t.run((ctx: any) => ctx.db.patch(p1, { status_set_by: "person", done_at: 7 }));
    await t.run((ctx: any) => settleStatus(ctx, p1));
    expect((await rowOf(t, p1)).done_at).toBe(7);
  });

  test("`cast task create --under pri-N` links the new task by link; unstarted, it leaves a done priority done", async () => {
    const { t, p1, ct2 } = await world();
    await close(t, ct2, NOW - H);
    await settled(t, t.mutation(api.tasks.create, { api_token: TOKEN, title: "Follow-up", priority: "high", under_priority: "pri-1" } as any));
    const row = await rowOf(t, p1);
    const shortId = (await t.run((ctx: any) => ctx.db.query("tasks").filter((q: any) => q.eq(q.field("title"), "Follow-up")).first())).short_id;
    expect(row.refs).toContainEqual({ kind: "task", id: shortId, by: "link" });
    expect(row.status).toBe("done");
  });

  test("merging a priority with a task in flight into a finished one reopens the survivor and carries its refs", async () => {
    const { t, ada, ws, p1, ct2, ct5 } = await world();
    await close(t, ct2, NOW - H);
    expect((await rowOf(t, p1)).status).toBe("done");
    await t.run((ctx: any) => ctx.db.patch(ct5, { status: "in_progress" }));
    await t.run((ctx: any) => ctx.db.insert("priorities", {
      user_id: ada, workspace: ws, short_id: "pri-2", title: "Other", summary: "", status: "active", ai_rank: 2,
      refs: [{ kind: "task", id: "ct-15", by: "pass" }], first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW, session_count: 0,
    } as any));
    await t.mutation((api as any).priorities.cliMerge, { api_token: TOKEN, short_id: "pri-2", into: "pri-1" });
    const row = await rowOf(t, p1);
    expect(row.status).toBe("active");
    expect(row.refs).toContainEqual({ kind: "task", id: "ct-15", by: "pass" });
  });
});

describe("milestones are gone, for clients still running", () => {
  test("the milestone verbs answer with what replaced them and change nothing", async () => {
    const { t, p1 } = await world();
    const before = await rowOf(t, p1);
    expect(await t.mutation((api as any).priorities.cliMilestone, { api_token: TOKEN, short_id: "pri-1", step_key: "s1", done: true })).toEqual({ error: MILESTONES_GONE });
    expect(await t.mutation((api as any).priorities.cliSetStepTier, { api_token: TOKEN, short_id: "pri-1", step_key: "s1", tier: "polish" })).toEqual({ error: MILESTONES_GONE });
    expect(await rowOf(t, p1)).toEqual(before);
  });

  test("an older CLI's pin serving pri-N/sK is the hint pri-N: it files nothing and closes nothing", async () => {
    const { t, ada, p1 } = await world();
    const conv = await t.run(async (ctx: any) => {
      const id = await ctx.db.insert("conversations", {
        user_id: ada, agent_type: "claude_code", session_id: "sess-pin", short_id: "jx7pin1", title: "pin",
        started_at: NOW, updated_at: NOW, message_count: 1, is_private: true, status: "active",
      } as any);
      await typedIn(ctx, id);
      return id;
    });
    await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7pin1", text: "Shipped", status: "done", serves: "pri-1/s3" } as any);
    expect((await t.run((ctx: any) => ctx.db.get(conv))).priority_id).toBeUndefined();
    const event = await t.run((ctx: any) => ctx.db.query("thread_state_events").withIndex("by_conversation_at", (q: any) => q.eq("conversation_id", conv)).first());
    expect(event.serves).toBe("pri-1");
    expect((await rowOf(t, p1)).status).toBe("active");
  });
});
