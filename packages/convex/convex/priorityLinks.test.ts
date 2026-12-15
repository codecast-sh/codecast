// A priority's critical path (lib/priorityLinks.ts, pl-1199): its linked
// tasks are its task refs and the tasks of its plan refs; the high and urgent
// ones not dropped are critical. Once there is one and every one is done the
// priority is done, at the latest close; a reopened or newly critical task puts
// it back. Every write that moves a linked task re-settles it, with no pass.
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

describe("a finished critical path finishes its priority at once, without waiting for a pass", () => {
  test("its last critical task closing marks it done at the latest close, keeping its place; reopening one puts it back", async () => {
    const { t, p1, ct1, ct3 } = await world();
    await close(t, ct3, NOW - 5 * H);
    expect(await rowOf(t, p1)).toMatchObject({ status: "active", critical_done: 1, critical_total: 2 });
    await close(t, ct1, NOW - 3 * H);
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", done_at: NOW - 3 * H, ai_rank: 3, critical_done: 2, critical_total: 2 });
    await update(t, ct1, { status: "in_progress", closed_at: undefined });
    const reopened = await rowOf(t, p1);
    expect(reopened).toMatchObject({ status: "active", ai_rank: 3, critical_done: 1 });
    expect(reopened.done_at).toBeUndefined();
  });

  test("medium and low tasks never hold it, and a dropped critical task does not count", async () => {
    const { t, p1, ct1, ct3 } = await world();
    await close(t, ct1, NOW - H);
    await update(t, ct3, { status: "dropped" });
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", done_at: NOW - H, critical_done: 1, critical_total: 1 });
  });

  test("raising an open task to high reopens it; lowering the last open critical task finishes it", async () => {
    const { t, p1, ct1, ct2, ct3 } = await world();
    await close(t, ct1, NOW - 2 * H);
    await close(t, ct3, NOW - H);
    expect((await rowOf(t, p1)).status).toBe("done");
    await update(t, ct2, { priority: "urgent" });
    expect(await rowOf(t, p1)).toMatchObject({ status: "active", critical_total: 3 });
    await update(t, ct2, { priority: "low" });
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", critical_total: 2 });
  });

  test("a critical task joining a linked plan reopens it, and one leaving it can finish it", async () => {
    const { t, p1, plan, ct1, ct3, ct5 } = await world();
    await close(t, ct1, NOW - 2 * H);
    await close(t, ct3, NOW - H);
    expect((await rowOf(t, p1)).status).toBe("done");
    await update(t, ct5, { plan_id: plan });
    expect((await rowOf(t, p1)).status).toBe("active");
    await update(t, ct5, { plan_id: undefined });
    expect((await rowOf(t, p1)).status).toBe("done");
  });

  test("reopening one whose place the pass has since ended puts it after every active one", async () => {
    const { t, ada, ws, p1, ct1, ct3 } = await world();
    await t.run((ctx: any) => ctx.db.insert("priorities", {
      user_id: ada, workspace: ws, short_id: "pri-2", title: "Other", summary: "", status: "active", ai_rank: 5, refs: [],
      first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW, session_count: 0,
    } as any));
    await close(t, ct1, NOW - 2 * H);
    await close(t, ct3, NOW - H);
    await t.run((ctx: any) => ctx.db.patch(p1, { ai_rank: undefined }));
    await update(t, ct1, { status: "in_progress", closed_at: undefined });
    expect(await rowOf(t, p1)).toMatchObject({ status: "active", ai_rank: 6 });
  });

  test("an org proposal's close (orgInit setTaskStatus) settles it the same way", async () => {
    const { t, p1, ct1, ct3 } = await world();
    await close(t, ct3, NOW - H);
    await settled(t, t.run(async (ctx: any) => setTaskStatus(ctx, { team_id: null } as any, await ctx.db.get(ct1), "done", NOW)));
    expect((await rowOf(t, p1)).status).toBe("done");
  });

  test("a status the person holds (their reopening, its two critical tasks already there), or a set-aside, never moves", async () => {
    for (const fields of [{ status: "active", status_set_by: "person", reopened_total: 2 }, { status: "set_aside" }]) {
      const { t, p1, ct1, ct3 } = await world();
      await t.run((ctx: any) => ctx.db.patch(p1, fields));
      await close(t, ct1, NOW - 2 * H);
      await close(t, ct3, NOW - H);
      expect((await rowOf(t, p1)).status).toBe(fields.status);
    }
  });

  test("a done priority whose open critical work it settled at shrinks stays done; one reopening a critical task reopens it", async () => {
    const { t, p1, ct1, ct3 } = await world();
    // Done with ct-11 and ct-13 open, as the milestone rules left some: those are its baseline.
    await t.run((ctx: any) => ctx.db.patch(p1, { status: "done", done_at: NOW - H, critical_done: 0, critical_total: 2 }));
    // Tiering one down and closing the other only shrink its open work.
    await update(t, ct1, { priority: "medium", updated_at: NOW });
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", critical_done: 0, critical_total: 1 });
    await close(t, ct3, NOW - H);
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", critical_done: 1, critical_total: 1 });
    // ct-13 reopened: more open than it settled at.
    await update(t, ct3, { status: "open", updated_at: NOW });
    expect(await rowOf(t, p1)).toMatchObject({ status: "active", critical_done: 0, critical_total: 1 });
  });

  test("a priority with no critical task is never finished by it, and one already done stays done", async () => {
    const { t, p1, ct1, ct3 } = await world();
    await update(t, ct1, { priority: "medium" });
    await update(t, ct3, { priority: "medium" });
    expect(await rowOf(t, p1)).toMatchObject({ status: "active", critical_total: 0 });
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

describe("a priority's own session holds its status, as the person does", () => {
  const complete = { done: 2, total: 2, done_at: NOW - H };
  const worse = { done: 1, total: 3, done_at: null };

  test("pathStatus: a done its session set is never reopened, and an active one it set is never finished, by the path", () => {
    const sessionDone = { status: "done", status_set_by: "session", critical_done: 2, critical_total: 2 };
    expect(pathStatus(sessionDone, worse)).toBeNull();
    expect(pathStatus({ ...sessionDone, status_set_by: undefined }, worse)).toBe("active");
    expect(pathStatus({ status: "active", status_set_by: "session" }, complete)).toBeNull();
  });

  test("pathStatus: a session-run priority (owner flagged, session started) is never done by its path; it moves between active and evaluating", () => {
    const active = { status: "active", critical_done: 1, critical_total: 2 };
    expect(pathStatus(active, complete)).toBe("done");
    // Path complete: evaluating, whoever set its status.
    expect(pathStatus(active, complete, { sessionRun: true })).toBe("evaluating");
    expect(pathStatus({ ...active, status_set_by: "person", reopened_total: 2 }, complete, { sessionRun: true })).toBe("evaluating");
    // Path reopened: active again; still complete: stays.
    const evaluating = { status: "evaluating", critical_done: 2, critical_total: 2 };
    expect(pathStatus(evaluating, worse, { sessionRun: true })).toBe("active");
    expect(pathStatus(evaluating, complete, { sessionRun: true })).toBeNull();
    // No critical task (0/0): never moves either way.
    const empty = { done: 0, total: 0 };
    expect(pathStatus(active, empty, { sessionRun: true })).toBeNull();
    expect(pathStatus({ status: "active", critical_done: 0, critical_total: 0 }, empty, { sessionRun: true })).toBeNull();
    // Its done, set aside or merged stand.
    const pathDone = { status: "done", critical_done: 2, critical_total: 2 };
    expect(pathStatus(pathDone, worse)).toBe("active");
    expect(pathStatus(pathDone, worse, { sessionRun: true })).toBeNull();
    for (const status of ["set_aside", "merged", "quiet"]) expect(pathStatus({ status }, complete, { sessionRun: true })).toBeNull();
    // Not session-run: never evaluating.
    expect(pathStatus(active, complete)).not.toBe("evaluating");
    // Its owner left priority sessions while it was evaluating: the plain rule, as an active one.
    expect(pathStatus(evaluating, worse)).toBe("active");
    expect(pathStatus(evaluating, complete)).toBe("done");
  });

  test("personHeld: a done its session set is held; an active one is not", () => {
    expect(personHeld({ status: "done", status_set_by: "session" })).toBe(true);
    expect(personHeld({ status: "done", status_set_by: "pass" })).toBe(false);
    expect(personHeld({ status: "active", status_set_by: "session" })).toBe(false);
  });

  test("movedDoneAt: a done its session set keeps its own time", () => {
    expect(movedDoneAt({ status: "done", status_set_by: "session", done_at: NOW - 5 * H } as any, { done_at: NOW - H })).toBeNull();
    expect(movedDoneAt({ status: "done", done_at: NOW - 5 * H } as any, { done_at: NOW - H })).toBe(NOW - H);
  });

  test("its own follow-up work never reopens a done its session marked, nor moves its date", async () => {
    const { t, p1, ct1, ct3, ct5, plan } = await world();
    await t.run((ctx: any) => ctx.db.patch(p1, { status: "done", status_set_by: "session", done_at: NOW - 4 * H, critical_done: 0, critical_total: 2 }));
    // A follow-up critical task joins its plan open, then the rest close later than its date.
    await update(t, ct5, { plan_id: plan });
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", status_set_by: "session", done_at: NOW - 4 * H, critical_total: 3 });
    for (const id of [ct1, ct3, ct5]) await close(t, id, NOW - H);
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", status_set_by: "session", done_at: NOW - 4 * H, critical_done: 3, critical_total: 3 });
  });
});

describe("linking settles at once", () => {
  test("a high task created into a linked plan from the web reopens a done priority", async () => {
    const { t, ada, p1, ct1, ct3 } = await world();
    await close(t, ct1, NOW - 2 * H);
    await close(t, ct3, NOW - H);
    expect((await rowOf(t, p1)).status).toBe("done");
    await settled(t, t.run((ctx: any) => createTaskAs(ctx, ada, { title: "Web follow-up", priority: "high", plan_id: "pl-1", workspace: "personal" })));
    expect(await rowOf(t, p1)).toMatchObject({ status: "active", critical_total: 3 });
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
        user_id: ashot, team_id: team, workspace: ws, short_id: "ct-77", title: "Ashot's", status: "open", task_type: "task", priority: "urgent", source: "human", created_at: NOW, updated_at: NOW,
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
    expect(await rowOf(t, p)).toMatchObject({ status: "done", done_at: NOW - H, critical_done: 1, critical_total: 1 });
  });

  test("linking an open critical task to a done priority reopens it; linking a task twice keeps one ref", async () => {
    const { t, p1, ct1, ct3 } = await world();
    await close(t, ct1, NOW - 2 * H);
    await close(t, ct3, NOW - H);
    expect((await rowOf(t, p1)).status).toBe("done");
    await t.run((ctx: any) => addRefs(ctx, p1, [{ kind: "task", id: "ct-15", by: "person" }, { kind: "task", id: "ct-11", by: "person" }]));
    const row = await rowOf(t, p1);
    expect(row).toMatchObject({ status: "active", critical_total: 3 });
    expect(row.refs.filter((r: any) => r.id === "ct-11")).toEqual([{ kind: "task", id: "ct-11", by: "pass" }]);
  });

  test("linking a critical task closed later to a done priority moves its done to that close; a person's done keeps their time", async () => {
    const { t, p1, ct1, ct3, ct5 } = await world();
    await close(t, ct1, NOW - 3 * H);
    await close(t, ct3, NOW - 2 * H);
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", done_at: NOW - 2 * H });
    await t.run((ctx: any) => ctx.db.patch(ct5, { status: "done", closed_at: NOW - H }));
    await t.run((ctx: any) => addRefs(ctx, p1, [{ kind: "task", id: "ct-15", by: "pass" }]));
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", done_at: NOW - H, critical_done: 3, critical_total: 3 });
    await t.run((ctx: any) => ctx.db.patch(p1, { status_set_by: "person", done_at: 7 }));
    await t.run((ctx: any) => settleStatus(ctx, p1));
    expect((await rowOf(t, p1)).done_at).toBe(7);
  });

  test("`cast task create --under pri-N` links the new task by link, and a new high task reopens a done priority", async () => {
    const { t, p1, ct1, ct3 } = await world();
    await close(t, ct1, NOW - 2 * H);
    await close(t, ct3, NOW - H);
    await settled(t, t.mutation(api.tasks.create, { api_token: TOKEN, title: "Follow-up", priority: "high", under_priority: "pri-1" } as any));
    const row = await rowOf(t, p1);
    const shortId = (await t.run((ctx: any) => ctx.db.query("tasks").filter((q: any) => q.eq(q.field("title"), "Follow-up")).first())).short_id;
    expect(row.refs).toContainEqual({ kind: "task", id: shortId, by: "link" });
    expect(row.status).toBe("active");
  });

  test("merging a priority with an open critical task into a finished one reopens the survivor and carries its refs", async () => {
    const { t, ada, ws, p1, ct1, ct3 } = await world();
    await close(t, ct1, NOW - 2 * H);
    await close(t, ct3, NOW - H);
    expect((await rowOf(t, p1)).status).toBe("done");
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
