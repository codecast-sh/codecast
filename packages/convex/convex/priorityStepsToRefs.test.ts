// The milestones-to-refs backfill (priorityStepsToRefs.ts, pl-1199): dry by
// default, writes refs from steps, maps unmapped step sessions, settles the
// critical path, clears step keys from sessions, and a second run is a no-op.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { internal } from "./_generated/api";
import { addRefs, settleStatus } from "./lib/priorityLinks";

setDefaultTimeout(60_000);

const NOW = Date.now();
const H = 3_600_000;
const run = (internal as any).priorityStepsToRefs.run;

const step = (key: string, refs: Array<{ kind: "task" | "pr" | "session"; id: string }>, fields: Record<string, unknown> = {}) =>
  ({ key, title: `Milestone ${key}`, tier: "critical", tier_set_by: "pass", refs, done: false, ...fields });

/** A conversation of `user_id` they typed in (lib/priorityPassSchedule personTyped), unless `typed` is false. */
async function insertConv(ctx: any, user_id: any, short_id: string, fields: Record<string, unknown> = {}, typed = true) {
  const id = await ctx.db.insert("conversations", {
    user_id, agent_type: "claude_code", session_id: `sess-${short_id}`, short_id, title: short_id, started_at: NOW, updated_at: NOW, message_count: 1, is_private: true, status: "active", ...fields,
  } as any);
  if (typed) {
    const message_id = await ctx.db.insert("messages", { conversation_id: id, role: "user", content: "x", timestamp: NOW } as any);
    await ctx.db.insert("user_sends", { user_id, conversation_id: id, message_id, timestamp: NOW, words: 1, text: "x", clipped: false });
  }
  return id;
}

/**
 * pri-1: s1 (pass) names ct-1 and session jx7a, s2 (the person re-tiered it)
 * names ct-2 and ct-1 again, s3 is dropped and names ct-9, s4 names ct-3 and
 * ct-4 of plan pl-1 (so the plan is attributed to it), and ct-1 is already a
 * ref. jx7a is on no priority; jx7b sits on pri-1 at step s1; jx7c, on no
 * priority, names pri-1 among those it is not part of. pri-2's only milestone
 * names jx7a and jx7c too.
 */
async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const ada = await ctx.db.insert("users", { name: "Ada" } as any);
    const ws = `user:${ada}`;
    const plan = await ctx.db.insert("plans", { user_id: ada, workspace: ws, short_id: "pl-1", title: "Plan", status: "active", source: "human", task_ids: [], progress: { total: 2, done: 0, in_progress: 0, open: 2 }, created_at: NOW, updated_at: NOW } as any);
    const task = (short_id: string, priority: string, fields: Record<string, unknown> = {}) => ctx.db.insert("tasks", {
      user_id: ada, workspace: ws, short_id, title: short_id, status: "done", closed_at: NOW - H, task_type: "task", priority, source: "human", created_at: NOW, updated_at: NOW, ...fields,
    } as any);
    await task("ct-1", "high");
    await task("ct-2", "medium");
    await task("ct-3", "urgent", { plan_id: plan, closed_at: NOW - 2 * H });
    await task("ct-4", "low", { plan_id: plan });
    await task("ct-9", "high", { status: "open", closed_at: undefined });
    const p1 = await ctx.db.insert("priorities", {
      user_id: ada, workspace: ws, short_id: "pri-1", title: "Ship it", summary: "", status: "active", ai_rank: 1,
      refs: [{ kind: "task", id: "ct-1", by: "link" }],
      steps: [
        step("s1", [{ kind: "task", id: "ct-1" }, { kind: "session", id: "jx7a" }]),
        step("s2", [{ kind: "task", id: "ct-2" }, { kind: "task", id: "ct-1" }], { tier_set_by: "person" }),
        step("s3", [{ kind: "task", id: "ct-9" }], { dropped: true }),
        step("s4", [{ kind: "task", id: "ct-3" }, { kind: "task", id: "ct-4" }, { kind: "session", id: "jx7c" }]),
      ],
      step_key_max: 4, first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW, session_count: 1,
    } as any);
    const conv = (short_id: string, fields: Record<string, unknown> = {}) => insertConv(ctx, ada, short_id, fields);
    const a = await conv("jx7a");
    const b = await conv("jx7b", { priority_id: p1, priority_step_key: "s1" });
    const c = await conv("jx7c", { priority_not: [p1] });
    const p2 = await ctx.db.insert("priorities", {
      user_id: ada, workspace: ws, short_id: "pri-2", title: "Other", summary: "", status: "active", ai_rank: 2,
      steps: [step("s1", [{ kind: "session", id: "jx7a" }, { kind: "session", id: "jx7c" }])],
      step_key_max: 1, first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW, session_count: 0,
    } as any);
    return { p1, p2, a, b, c };
  });
  return { t, ...ids };
}

const get = (t: any, id: any) => t.run((ctx: any) => ctx.db.get(id));

async function runAll(t: any, dryRun: boolean) {
  const out = [];
  for (const kind of ["priorities", "conversations"] as const) {
    let cursor: string | null = null;
    for (;;) {
      const page: any = await t.mutation(run, { dryRun, kind, cursor });
      out.push(page);
      if (page.done) break;
      cursor = page.cursor;
    }
  }
  return out;
}

describe("priorityStepsToRefs", () => {
  test("a dry run counts what it would write and writes nothing", async () => {
    const { t, p1, a, b } = await world();
    const before = await get(t, p1);
    const [pri, convs] = await runAll(t, true);
    // jx7a counts once though two priorities name it; jx7c maps to pri-2 only, never the pri-1 it rejected.
    expect(pri).toMatchObject({ dryRun: true, priorities_written: 2, task_refs: 3, plan_refs: 1, sessions_mapped: 2, finishes: 1 });
    expect(convs).toMatchObject({ dryRun: true, keys_cleared: 1 });
    expect(await get(t, p1)).toEqual(before);
    expect((await get(t, a)).priority_id).toBeUndefined();
    expect((await get(t, b)).priority_step_key).toBe("s1");
  });

  test("a real run moves the live milestones' tasks and attributed plans into refs, maps the unmapped session, settles, and clears step keys", async () => {
    const { t, p1, p2, a, b, c } = await world();
    await runAll(t, false);
    const row = await get(t, p1);
    expect(row.refs).toEqual([
      { kind: "task", id: "ct-1", by: "link" },
      { kind: "task", id: "ct-2", by: "person" },
      { kind: "task", id: "ct-3", by: "pass" },
      { kind: "task", id: "ct-4", by: "pass" },
      { kind: "plan", id: "pl-1", by: "pass" },
    ]);
    expect(row.steps).toBeUndefined();
    expect(row.step_key_max).toBeUndefined();
    // ct-1 (high) and ct-3 (urgent) are its critical tasks, both done: done at the later close.
    expect(row).toMatchObject({ status: "done", done_at: NOW - H, critical_done: 2, critical_total: 2, session_count: 2 });
    expect((await get(t, a)).priority_id).toEqual(p1);
    expect((await get(t, c)).priority_id).toEqual(p2);
    expect((await get(t, b)).priority_step_key).toBeUndefined();
    expect((await get(t, b)).priority_id).toEqual(p1);
  });

  test("a session in another workspace, or named by a merged priority's milestone, is mapped nowhere", async () => {
    const t = convexTest(schema, allModules);
    const { team, other, merged } = await t.run(async (ctx) => {
      const ada = await ctx.db.insert("users", { name: "Ada" } as any);
      const acme = await ctx.db.insert("teams", { name: "Acme", created_at: NOW } as any);
      await ctx.db.insert("team_memberships", { user_id: ada, team_id: acme, role: "member", joined_at: 1 } as any);
      const conv = (short_id: string, fields: Record<string, unknown> = {}) => insertConv(ctx, ada, short_id, fields);
      const team = await conv("jx7t", { team_id: acme, is_private: false, team_visibility: "full" });
      const other = await conv("jx7m");
      const pri = (short_id: string, status: string, steps: unknown[]) => ctx.db.insert("priorities", {
        user_id: ada, workspace: `user:${ada}`, short_id, title: short_id, summary: "", status, steps, step_key_max: 1,
        first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW, session_count: 0,
      } as any);
      await pri("pri-1", "active", [step("s1", [{ kind: "session", id: "jx7t" }])]);
      const merged = await pri("pri-2", "merged", [step("s1", [{ kind: "session", id: "jx7m" }])]);
      return { team, other, merged };
    });
    expect(await runAll(t, false)).toContainEqual(expect.objectContaining({ kind: "priorities", sessions_mapped: 0 }));
    expect((await get(t, team)).priority_id).toBeUndefined();
    expect((await get(t, other)).priority_id).toBeUndefined();
    expect((await get(t, merged)).session_count).toBe(0);
  });

  test("a second run changes nothing", async () => {
    const { t, p1 } = await world();
    await runAll(t, false);
    const after = await get(t, p1);
    const [pri, convs] = await runAll(t, false);
    expect(pri).toMatchObject({ priorities_written: 0, task_refs: 0, plan_refs: 0, sessions_mapped: 0 });
    expect(convs).toMatchObject({ keys_cleared: 0 });
    expect(await get(t, p1)).toEqual(after);
  });

  test("a priority the old rules marked done stays done through the backfill and every later settle; only work that makes its path worse reopens it", async () => {
    const t = convexTest(schema, allModules);
    const { p, legacy, ct7 } = await t.run(async (ctx) => {
      const ada = await ctx.db.insert("users", { name: "Ada" } as any);
      const ws = `user:${ada}`;
      const task = (short_id: string) => ctx.db.insert("tasks", { user_id: ada, workspace: ws, short_id, title: short_id, status: "open", task_type: "task", priority: "high", source: "agent", created_at: NOW, updated_at: NOW } as any);
      const ct7 = await task("ct-7");
      await task("ct-8");
      await ctx.db.patch(await task("ct-9"), { status: "in_progress" } as any);
      const done = (short_id: string, refs: Array<{ kind: "task"; id: string }>) => ctx.db.insert("priorities", {
        user_id: ada, workspace: ws, short_id, title: short_id, summary: "", status: "done", done_at: NOW - H,
        steps: [step("s1", refs)], step_key_max: 1,
        first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW, session_count: 0,
      } as any);
      // pri-1's milestone names two open high tasks; pri-2's names none (a 0/0 path).
      return { p: await done("pri-1", [{ kind: "task", id: "ct-7" }, { kind: "task", id: "ct-8" }]), legacy: await done("pri-2", []), ct7 };
    });
    // The dry run says what the real run does: it reopens neither.
    const [dry] = await runAll(t, true);
    expect(dry).toMatchObject({ priorities_written: 2, finishes: 0, would_reopen: 0 });
    const [real] = await runAll(t, false);
    expect(real).toMatchObject({ finishes: 0, would_reopen: 0 });
    expect(await get(t, p)).toMatchObject({ status: "done", done_at: NOW - H, critical_done: 0, critical_total: 2 });
    expect(await get(t, legacy)).toMatchObject({ status: "done", critical_done: 0, critical_total: 0 });

    // One of its open critical tasks closes: a later settle, without the backfill, leaves it done.
    await t.run((ctx) => ctx.db.patch(ct7, { status: "done", closed_at: NOW }));
    await t.mutation((internal as any).priorityTaskSettle.settleLinkedTask, { taskId: ct7, planIds: [] });
    expect(await get(t, p)).toMatchObject({ status: "done", critical_done: 1, critical_total: 2 });

    // A task in flight linked: more is in flight than it settled at, so it reopens.
    await t.run((ctx) => addRefs(ctx, p, [{ kind: "task", id: "ct-9", by: "link" }]));
    const reopened = await get(t, p);
    expect([reopened.status, reopened.critical_done, reopened.critical_total, reopened.done_at]).toEqual(["active", 1, 3, undefined]);

    // The 0/0 one settles again and stays done.
    await t.run((ctx) => settleStatus(ctx, legacy));
    expect((await get(t, legacy)).status).toBe("done");
  });

  test("a milestone's task, or the plan it holds, outside the priority's workspace is never linked: a task in a team the owner left", async () => {
    const t = convexTest(schema, allModules);
    const p = await t.run(async (ctx) => {
      const ada = await ctx.db.insert("users", { name: "Ada" } as any);
      const gone = await ctx.db.insert("teams", { name: "Gone", created_at: NOW } as any);
      const away = `team:${gone}`;
      const plan = await ctx.db.insert("plans", { user_id: ada, workspace: away, short_id: "pl-9", title: "Theirs", status: "active", source: "human", task_ids: [], progress: { total: 2, done: 0, in_progress: 0, open: 2 }, created_at: NOW, updated_at: NOW } as any);
      for (const short_id of ["ct-8", "ct-9"]) await ctx.db.insert("tasks", { user_id: ada, team_id: gone, workspace: away, short_id, title: short_id, status: "open", task_type: "task", priority: "high", source: "human", plan_id: plan, created_at: NOW, updated_at: NOW } as any);
      return ctx.db.insert("priorities", {
        user_id: ada, workspace: `user:${ada}`, short_id: "pri-1", title: "Mine", summary: "", status: "active", ai_rank: 1,
        steps: [step("s1", [{ kind: "task", id: "ct-8" }, { kind: "task", id: "ct-9" }])], step_key_max: 1,
        first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW, session_count: 0,
      } as any);
    });
    const [dry] = await runAll(t, true);
    expect(dry).toMatchObject({ priorities_written: 1, task_refs: 0, plan_refs: 0 });
    await runAll(t, false);
    expect((await get(t, p)).refs).toEqual([]);
  });

  test("pageSize sets how many priorities a page reads, and a real run counts what its settle did as a dry run counts what it would", async () => {
    const { t } = await world();
    const first: any = await t.mutation(run, { kind: "priorities", pageSize: 1 });
    expect(first).toMatchObject({ priorities_read: 1, done: false });
    const [dry] = await runAll(t, true);
    const [real] = await runAll(t, false);
    const tallies = ({ priorities_written, finishes, would_reopen }: any) => ({ priorities_written, finishes, would_reopen });
    expect(tallies(real)).toEqual(tallies(dry));
    expect(real).toMatchObject({ finishes: 1 });
  });

  test("a milestone's session the lists hide or nobody typed in is mapped nowhere: a subagent, a spawned worker, a role's seat, an untyped one", async () => {
    const t = convexTest(schema, allModules);
    const { p, ids } = await t.run(async (ctx) => {
      const ada = await ctx.db.insert("users", { name: "Ada" } as any);
      const parent = await insertConv(ctx, ada, "jx7par");
      const ids = {
        typed: await insertConv(ctx, ada, "jx7yes"),
        subagent: await insertConv(ctx, ada, "jx7sub", { is_subagent: true, parent_conversation_id: parent }),
        worker: await insertConv(ctx, ada, "jx7wrk", { parent_conversation_id: parent }),
        untyped: await insertConv(ctx, ada, "jx7qut", {}, false),
      };
      const sessions = ["jx7yes", "jx7sub", "jx7wrk", "jx7qut"].map((id) => ({ kind: "session" as const, id }));
      const p = await ctx.db.insert("priorities", {
        user_id: ada, workspace: `user:${ada}`, short_id: "pri-1", title: "Mine", summary: "", status: "active", ai_rank: 1,
        steps: [step("s1", sessions)], step_key_max: 1,
        first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW, session_count: 0,
      } as any);
      return { p, ids };
    });
    const [dry] = await runAll(t, true);
    expect(dry).toMatchObject({ sessions_mapped: 1 });
    await runAll(t, false);
    expect((await get(t, ids.typed)).priority_id).toEqual(p);
    for (const id of [ids.subagent, ids.worker, ids.untyped]) expect((await get(t, id)).priority_id).toBeUndefined();
    expect((await get(t, p)).session_count).toBe(1);
  });

  test("the dry run counts the active rows a restore marked the person's with no baseline, steps or not", async () => {
    const t = convexTest(schema, allModules);
    await t.run(async (ctx) => {
      const ada = await ctx.db.insert("users", { name: "Ada" } as any);
      const row = (short_id: string, fields: Record<string, unknown>) => ctx.db.insert("priorities", {
        user_id: ada, workspace: `user:${ada}`, short_id, title: short_id, summary: "", status: "active", ai_rank: 1,
        first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW, session_count: 0, ...fields,
      } as any);
      await row("pri-1", { status_set_by: "person" });
      await row("pri-2", { status_set_by: "person", steps: [step("s1", [])], step_key_max: 1 });
      await row("pri-3", { status_set_by: "person", reopened_total: 2 });
      await row("pri-4", { status: "done", status_set_by: "person" });
      await row("pri-5", {});
    });
    const [dry] = await runAll(t, true);
    expect(dry).toMatchObject({ legacy_person_active: 2 });
  });

  test("done_at_moved counts the done rows whose finish the settle moves to a task that closed later; the real run moves just those", async () => {
    const t = convexTest(schema, allModules);
    const { later, held } = await t.run(async (ctx) => {
      const ada = await ctx.db.insert("users", { name: "Ada" } as any);
      const ws = `user:${ada}`;
      await ctx.db.insert("tasks", { user_id: ada, workspace: ws, short_id: "ct-1", title: "ct-1", status: "done", closed_at: NOW - H, task_type: "task", priority: "high", source: "human", created_at: NOW, updated_at: NOW } as any);
      const row = (short_id: string, fields: Record<string, unknown>) => ctx.db.insert("priorities", {
        user_id: ada, workspace: ws, short_id, title: short_id, summary: "", status: "done", done_at: NOW - 5 * H, finished: 1, in_flight: 0,
        steps: [step("s1", [{ kind: "task", id: "ct-1" }])], step_key_max: 1,
        first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW, session_count: 0, ...fields,
      } as any);
      return { later: await row("pri-1", {}), held: await row("pri-2", { status_set_by: "person" }) };
    });
    const [dry] = await runAll(t, true);
    expect(dry).toMatchObject({ done_at_moved: 1, finishes: 0, would_reopen: 0 });
    const [real] = await runAll(t, false);
    expect(real).toMatchObject({ done_at_moved: 1 });
    expect([(await get(t, later)).done_at, (await get(t, held)).done_at]).toEqual([NOW - H, NOW - 5 * H]);
  });

  test("a milestone's unfiled session is mapped onto no priority the person holds, and the skip is counted", async () => {
    const t = convexTest(schema, allModules);
    const ids = await t.run(async (ctx) => {
      const ada = await ctx.db.insert("users", { name: "Ada" } as any);
      const row = (short_id: string, fields: Record<string, unknown>, session: string) => ctx.db.insert("priorities", {
        user_id: ada, workspace: `user:${ada}`, short_id, title: short_id, summary: "", status: "active",
        steps: [step("s1", [{ kind: "session", id: session }])], step_key_max: 1,
        first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW, session_count: 0, ...fields,
      } as any);
      await row("pri-1", { status: "set_aside" }, "jx7one");
      await row("pri-2", { status: "done", status_set_by: "person", done_at: NOW }, "jx7two");
      await row("pri-3", { status: "done", archived: true, done_at: NOW }, "jx7thr");
      const open = await row("pri-4", { ai_rank: 1 }, "jx7four");
      return { open, one: await insertConv(ctx, ada, "jx7one"), two: await insertConv(ctx, ada, "jx7two"), three: await insertConv(ctx, ada, "jx7thr"), four: await insertConv(ctx, ada, "jx7four") };
    });
    const [dry] = await runAll(t, true);
    expect(dry).toMatchObject({ sessions_mapped: 1, sessions_held_skipped: 3 });
    const [real] = await runAll(t, false);
    expect(real).toMatchObject({ sessions_mapped: 1, sessions_held_skipped: 3 });
    for (const id of [ids.one, ids.two, ids.three]) expect((await get(t, id)).priority_id).toBeUndefined();
    expect((await get(t, ids.four)).priority_id).toEqual(ids.open);
  });
});
