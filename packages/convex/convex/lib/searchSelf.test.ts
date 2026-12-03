// Folding workflow subs under their primary reads each run once per pass: a
// search page full of one run's stations used to read the run once per
// station and ran out the query's read budget.
import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "../schema";
import { allModules } from "../testModules.testkit";
import { searchParentLookup } from "./searchSelf";

test("a run's stations share one read of the run", async () => {
  const t = convexTest(schema, allModules);
  await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "U", email: "u@x.com" } as any);
    const conv = (extra: Record<string, unknown>) =>
      ctx.db.insert("conversations", {
        user_id: user, agent_type: "claude_code", status: "active", message_count: 1,
        started_at: now, updated_at: now, ...extra,
      } as any);
    const primary = await conv({ title: "primary" });
    const run = await ctx.db.insert("workflow_runs", { user_id: user, status: "running", node_statuses: [], primary_conversation_id: primary } as any);
    const subs = [];
    for (let i = 0; i < 6; i++) subs.push(await ctx.db.get(await conv({ is_workflow_sub: true, workflow_run_id: run })));
    const subagent = await ctx.db.get(await conv({ parent_conversation_id: primary }));

    let runReads = 0;
    const db = new Proxy(ctx.db, {
      get(target, prop, receiver) {
        if (prop === "get") return (id: any) => { if (id === run) runReads++; return target.get(id); };
        return Reflect.get(target, prop, receiver);
      },
    });
    const parentOf = searchParentLookup({ ...ctx, db } as any);
    const parents = await Promise.all(subs.map((s) => parentOf(s!)));
    expect(parents).toEqual(subs.map(() => primary));
    expect(runReads).toBe(1);
    expect(await parentOf(subagent!)).toBe(primary);
    expect(await parentOf((await ctx.db.get(primary))!)).toBeUndefined();
  });
});
