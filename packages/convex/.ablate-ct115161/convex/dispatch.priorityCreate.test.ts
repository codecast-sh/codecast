// The web's New priority (dispatch createPriority → priorities.create,
// priorityCreate doWebCreate): a priority of the presser's own made from a
// task, which it then holds alone among theirs, or from a call's action item,
// which it then takes up; a re-driven send makes no second row; a workspace
// the presser does not hold is refused.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api } from "./_generated/api";

setDefaultTimeout(60_000);

const NOW = Date.now();

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const ada = await ctx.db.insert("users", { name: "Ada" } as any);
    const cy = await ctx.db.insert("users", { name: "Cy" } as any);
    const acme = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, features: { priorities: true, calls: true } } as any);
    await ctx.db.insert("team_memberships", { user_id: ada, team_id: acme, role: "member", joined_at: 1 } as any);
    const p1 = await ctx.db.insert("priorities", {
      user_id: ada, workspace: `team:${acme}`, short_id: "pri-50", title: "Old home", summary: "", status: "active", ai_rank: 1,
      refs: [{ kind: "task", id: "ct-1", by: "pass" }], first_seen_at: NOW, last_active_at: NOW, created_at: NOW, updated_at: NOW,
    } as any);
    await ctx.db.insert("tasks", { short_id: "ct-1", title: "Ship the board", status: "open", task_type: "task", priority: "medium", source: "human", user_id: ada, team_id: acme, workspace: `team:${acme}`, created_at: 1, updated_at: 1 } as any);
    const call = await ctx.db.insert("transcripts", { room_key: "acme-room", team_id: acme, started_by: ada, status: "ended", started_at: NOW - 60_000, routes: [], last_seq: 0, short_id: "cl-1" } as any);
    return { ada, cy, acme, p1, call };
  });
  return { t, ...ids };
}

const dispatch = (t: any, user: string, action: string, args: unknown[]) =>
  t.withIdentity({ subject: `${user}|session` }).mutation(api.dispatch.dispatch, { action, args });

const cancelScheduled = (t: any) => t.run(async (ctx: any) => { for (const j of await ctx.db.system.query("_scheduled_functions").collect()) await ctx.scheduler.cancel(j._id); });

describe("New priority rides dispatch", () => {
  test("from a task: a priority of the presser's own, holding the task, which leaves their other one", async () => {
    const { t, ada, acme, p1 } = await world();
    await dispatch(t, ada, "createPriority", ["key-1", { workspace: `team:${acme}`, title: "Ship the board", task: "ct-1", from: "pri-50" }]);
    const rows = await t.run(async (ctx: any) => ctx.db.query("priorities").collect());
    const made = rows.find((r: any) => r.client_key === "key-1");
    expect(made).toMatchObject({ user_id: ada, workspace: `team:${acme}`, title: "Ship the board", status: "active", refs: [{ kind: "task", id: "ct-1", by: "person" }] });
    expect(made.ai_rank).toBeGreaterThan(1);
    expect(rows.find((r: any) => r._id === p1).refs).toEqual([]);
    // A re-driven send (the outbox after a lost acknowledgement) finds the row it made.
    await dispatch(t, ada, "createPriority", ["key-1", { workspace: `team:${acme}`, title: "Ship the board", task: "ct-1" }]);
    expect((await t.run(async (ctx: any) => ctx.db.query("priorities").collect())).filter((r: any) => r.client_key === "key-1")).toHaveLength(1);
    // The list row carries the key, so the web's painted row is superseded by it.
    const list: any = (await t.withIdentity({ subject: `${ada}|session` }).query(api.priorities.list, { workspace: `team:${acme}` }));
    expect(list.priorities.find((r: any) => r.short_id === made.short_id)?.client_key).toBe("key-1");
    await cancelScheduled(t);
  });

  test("from a call's action item: the priority takes that ask up", async () => {
    const { t, ada, acme, call } = await world();
    await dispatch(t, ada, "createPriority", ["key-2", { workspace: `team:${acme}`, title: "Hire a designer", from_call: String(call), call_item: "Ada: hire a designer by March" }]);
    const made = (await t.run(async (ctx: any) => ctx.db.query("priorities").collect())).find((r: any) => r.client_key === "key-2");
    expect(made.from_call).toBe(call);
    expect(made.call_items.map((c: any) => [c.call, c.item])).toEqual([[call, "Ada: hire a designer by March"]]);
    await cancelScheduled(t);
  });

  test("a workspace the presser does not hold, and a task the presser cannot move, are refused and make nothing", async () => {
    const { t, cy, ada, acme } = await world();
    await expect(dispatch(t, cy, "createPriority", ["key-3", { workspace: `team:${acme}`, title: "Not mine" }])).rejects.toThrow("not a member");
    await expect(dispatch(t, ada, "createPriority", ["key-4", { workspace: `team:${acme}`, title: "A plan", task: "pl-9" }])).rejects.toThrow("is not a task");
    const keys = (await t.run(async (ctx: any) => ctx.db.query("priorities").collect())).map((r: any) => r.client_key);
    expect(keys).not.toContain("key-3");
    expect(keys).not.toContain("key-4");
    await cancelScheduled(t);
  });
});
