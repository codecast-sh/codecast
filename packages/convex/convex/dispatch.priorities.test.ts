// The web's priority controls ride dispatch (web store/prioritiesSlice) to the
// API's own mutations (priorities.ts): a move, set aside and restore land as
// the person's, someone else's priority is refused, and a milestone verb an
// older tab still queues is refused with the reason (MILESTONES_GONE).
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api } from "./_generated/api";
import { MILESTONES_GONE } from "@codecast/shared/contracts/priorities";

setDefaultTimeout(60_000);

const NOW = Date.now();

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const ada = await ctx.db.insert("users", { name: "Ada" } as any);
    const bea = await ctx.db.insert("users", { name: "Bea" } as any);
    const acme = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, features: { priorities: true } } as any);
    for (const u of [ada, bea]) await ctx.db.insert("team_memberships", { user_id: u, team_id: acme, role: "member", joined_at: 1 } as any);
    const insert = (short_id: string, ai_rank: number, refs: any[] = []) => ctx.db.insert("priorities", {
      user_id: ada, workspace: `team:${acme}`, short_id, title: short_id, summary: "", status: "active", ai_rank,
      refs, first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW,
    } as any);
    const p1 = await insert("pri-1", 1, [{ kind: "task", id: "ct-1", by: "pass" }]);
    const p2 = await insert("pri-2", 2);
    // A teammate reads a priority through a session of it shared with the team.
    await ctx.db.insert("conversations", {
      user_id: ada, team_id: acme, agent_type: "claude_code", session_id: "shared", short_id: "jx7sh01", title: "shared",
      started_at: NOW, updated_at: NOW, message_count: 1, is_private: false, team_visibility: "full", status: "active", priority_id: p2,
    } as any);
    return { ada, bea, acme, p1, p2 };
  });
  return { t, ...ids };
}

const dispatch = (t: any, user: string, action: string, args: unknown[]) =>
  t.withIdentity({ subject: `${user}|session` }).mutation(api.dispatch.dispatch, { action, args });

describe("priority controls ride dispatch", () => {
  test("a move (to a position, up or down), set aside and restore land as the owner's", async () => {
    const { t, ada, p1, p2 } = await world();
    await dispatch(t, ada, "movePriority", ["pri-2", 1]);
    let [one, two] = await t.run(async (ctx: any) => [await ctx.db.get(p1), await ctx.db.get(p2)]);
    expect([one.person_pos, two.person_pos]).toEqual([undefined, 0]);
    await dispatch(t, ada, "movePriority", ["pri-1", "up"]);
    [one] = await t.run(async (ctx: any) => [await ctx.db.get(p1)]);
    expect(one.person_pos).toBe(-1);
    await dispatch(t, ada, "movePriority", ["pri-1", "down"]);
    [one] = await t.run(async (ctx: any) => [await ctx.db.get(p1)]);
    expect(one.person_pos).toBe(1);
    await dispatch(t, ada, "setPriorityAside", ["pri-1"]);
    [one] = await t.run(async (ctx: any) => [await ctx.db.get(p1)]);
    expect(one.status).toBe("set_aside");
    await dispatch(t, ada, "restorePriority", ["pri-1"]);
    [one] = await t.run(async (ctx: any) => [await ctx.db.get(p1)]);
    expect(one.status).toBe("active");
  });

  test("a priority's rename, done and merge land as the owner's; a merge carries its links to the survivor", async () => {
    const { t, ada, p1, p2 } = await world();
    await dispatch(t, ada, "renamePriorityTitle", ["pri-1", "Grader in prod"]);
    const one = await t.run(async (ctx: any) => ctx.db.get(p1));
    expect([one.title, one.title_set_by]).toEqual(["Grader in prod", "person"]);
    await dispatch(t, ada, "mergePriority", ["pri-1", "pri-2"]);
    const [merged, two] = await t.run(async (ctx: any) => [await ctx.db.get(p1), await ctx.db.get(p2)]);
    expect([merged.status, merged.status_set_by, String(merged.merged_into)]).toEqual(["merged", "person", String(p2)]);
    expect(two.refs).toEqual([{ kind: "task", id: "ct-1", by: "pass" }]);
    await dispatch(t, ada, "markPriorityDone", ["pri-2"]);
    const done = await t.run(async (ctx: any) => ctx.db.get(p2));
    expect([done.status, done.status_set_by]).toEqual(["done", "person"]);
  });

  test("a pass sent the way the web sends it (the teammate whole, as the row paints them) makes the priority theirs", async () => {
    const { t, ada, bea, p1 } = await world();
    await dispatch(t, ada, "passPriority", ["pri-1", { id: String(bea), name: "Bea", image: null }]);
    const passed = await t.run(async (ctx: any) => ctx.db.get(p1));
    expect(String(passed.user_id)).toBe(String(bea));
  });

  test("undoing a priority's done puts back what it replaced: it keeps its place", async () => {
    const { t, ada, p2 } = await world();
    // pri-2 placed first by the person, marked done, then undone: first again, its place kept.
    await dispatch(t, ada, "movePriority", ["pri-2", 1]);
    const placed = await t.run(async (ctx: any) => ctx.db.get(p2));
    await dispatch(t, ada, "markPriorityDone", ["pri-2"]);
    const row = await dispatch(t, ada, "undoPriorityDone", ["pri-2", { status: "active", person_pos: placed.person_pos }]);
    const two = await t.run(async (ctx: any) => ctx.db.get(p2));
    expect([two.status, two.status_set_by, two.done_at, two.person_pos, two.ai_rank]).toEqual(["active", undefined, undefined, placed.person_pos, undefined]);
    expect(row).toMatchObject({ short_id: "pri-2", status: "active", rank: 1 });
    await expect(dispatch(t, ada, "undoPriorityDone", ["pri-2", { status: "active" }])).rejects.toThrow("pri-2 is no longer marked done by you");
  });

  test("a session's move and not-this, a correction and its delete land as the owner's", async () => {
    const { t, ada, acme, p1, p2 } = await world();
    const conv = await t.run(async (ctx: any) => ctx.db.insert("conversations", {
      user_id: ada, team_id: acme, agent_type: "claude_code", session_id: "own", short_id: "jx7own1", title: "own",
      started_at: NOW, updated_at: NOW, message_count: 1, is_private: false, team_visibility: "full", status: "active", priority_id: p2, priority_step_key: "s9",
    } as any));
    // A running tab still sends a milestone key as the fourth argument: ignored, and the move clears an old one.
    await dispatch(t, ada, "movePrioritySession", ["jx7own1", "pri-2", "pri-1", "s1"]);
    let c = await t.run(async (ctx: any) => ctx.db.get(conv));
    expect([String(c.priority_id), c.priority_step_key, c.priority_set_by]).toEqual([String(p1), undefined, "person"]);
    await dispatch(t, ada, "prioritySessionNotThis", ["jx7own1", "pri-1"]);
    c = await t.run(async (ctx: any) => ctx.db.get(conv));
    expect([c.priority_id ?? null, (c.priority_not ?? []).map(String)]).toEqual([null, [String(p1)]]);
    // Must-deliver: the outbox re-drives the same write until it is acknowledged, and its client key stores it once.
    // A tab from before pl-1199 sends a milestone key third and the client key fourth.
    await dispatch(t, ada, "correctPriority", ["pri-1", "Calibration belongs here", "s1", "ck-1"]);
    await dispatch(t, ada, "correctPriority", ["pri-1", "Calibration belongs here", "s1", "ck-1"]);
    const rows = await t.run(async (ctx: any) => ctx.db.query("priority_corrections").collect());
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect([row.text, row.step_key, row.status, row.client_key]).toEqual(["Calibration belongs here", undefined, "pending", "ck-1"]);
    // A new key is a new correction; web sends no milestone slot, its client key third.
    await dispatch(t, ada, "correctPriority", ["pri-1", "A second one", "ck-2"]);
    await dispatch(t, ada, "correctPriority", ["pri-1", "A second one", "ck-2"]);
    expect(await t.run(async (ctx: any) => (await ctx.db.query("priority_corrections").collect()).length)).toBe(2);
    await t.run(async (ctx: any) => { for (const c of await ctx.db.query("priority_corrections").collect()) if (c.client_key === "ck-2") await ctx.db.delete(c._id); });
    await dispatch(t, ada, "deletePriorityCorrection", [String(row._id)]);
    // Deleted is hidden, not erased (an applied one stays an eval case).
    expect((await t.run(async (ctx: any) => ctx.db.query("priority_corrections").collect())).map((c: any) => !!c.deleted_at)).toEqual([true]);
    await t.run(async (ctx: any) => { for (const j of await ctx.db.system.query("_scheduled_functions").collect()) await ctx.scheduler.cancel(j._id); });
  });

  test("a task's move links it to the chosen priority as the person's and takes it off their other one", async () => {
    const { t, ada, bea, acme, p1, p2 } = await world();
    await t.run(async (ctx: any) => {
      for (const id of ["ct-1", "ct-2"]) await ctx.db.insert("tasks", { short_id: id, title: id, status: "open", task_type: "task", priority: "medium", source: "human", user_id: ada, team_id: acme, workspace: `team:${acme}`, created_at: 1, updated_at: 1 } as any);
    });
    const refs = async () => t.run(async (ctx: any) => [(await ctx.db.get(p1)).refs ?? [], (await ctx.db.get(p2)).refs ?? []]);
    await dispatch(t, ada, "movePriorityTask", ["ct-1", "pri-1", "pri-2"]);
    expect(await refs()).toEqual([[], [{ kind: "task", id: "ct-1", by: "person" }]]);
    // Onto a priority the pass already linked it to: the link becomes the person's.
    await t.run(async (ctx: any) => ctx.db.patch(p1, { refs: [{ kind: "task", id: "ct-2", by: "pass" }] }));
    await dispatch(t, ada, "movePriorityTask", ["ct-2", "", "pri-1"]);
    expect((await refs())[0]).toEqual([{ kind: "task", id: "ct-2", by: "person" }]);
    // Someone else's priority, and a plan, are refused.
    await expect(dispatch(t, bea, "movePriorityTask", ["ct-1", "pri-2", "pri-1"])).rejects.toThrow();
    await expect(dispatch(t, ada, "movePriorityTask", ["pl-1", "", "pri-1"])).rejects.toThrow("is not a task");
    await t.run(async (ctx: any) => { for (const j of await ctx.db.system.query("_scheduled_functions").collect()) await ctx.scheduler.cancel(j._id); });
  });

  test("a milestone verb an older tab still queues is refused with the reason and changes nothing", async () => {
    const { t, ada, p1 } = await world();
    const before = await t.run(async (ctx: any) => ctx.db.get(p1));
    const verbs: Array<[string, unknown[]]> = [
      ["setPriorityStepTier", ["pri-1", "s1", "polish"]],
      ["setPriorityStepDone", ["pri-1", "s1", true]],
      ["renamePriorityStep", ["pri-1", "s1", "Ship it"]],
      ["dropPriorityStep", ["pri-1", "s1"]],
      ["undoPriorityStepDone", ["pri-1", "s1", null]],
    ];
    for (const [action, args] of verbs) await expect(dispatch(t, ada, action, args)).rejects.toThrow(MILESTONES_GONE);
    expect(await t.run(async (ctx: any) => ctx.db.get(p1))).toEqual(before);
  });

  test("Run now schedules one pass for the presser in the workspace", async () => {
    const { t, ada, acme } = await world();
    await dispatch(t, ada, "runPriorities", [`team:${acme}`]);
    const jobs = await t.run(async (ctx: any) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((j: any) => j.name.includes("priorityPassRun")));
    expect(jobs.map((j: any) => [j.name, j.args[0]])).toEqual([["priorityPassRun:runNow", { user_id: ada, workspace: `team:${acme}` }]]);
    await t.run(async (ctx: any) => { for (const j of jobs) await ctx.scheduler.cancel(j._id); });
  });

  test("a teammate's press is refused and changes nothing", async () => {
    const { t, bea, p2 } = await world();
    await expect(dispatch(t, bea, "movePriority", ["pri-2", 1])).rejects.toThrow(/only they can change it/);
    const two = await t.run(async (ctx: any) => ctx.db.get(p2));
    expect([two.person_pos, two.ai_rank]).toEqual([undefined, 2]);
  });
});
