// The foreign-trigger feed (webListForConversations) answers with armed
// triggers only. Its one reader keeps only those, and with a recurring
// role's finished history it was a 4 MB answer, sent again on every run,
// that every other query on the socket waited behind.
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { webListForConversations } from "./agentTasks";

setDefaultTimeout(120_000);

test("the foreign feed sends armed triggers; the header strip keeps history", async () => {
  const t = convexTest(schema, allModules);
  const { me, conv } = await t.run(async (ctx: any) => {
    const me = await ctx.db.insert("users", { name: "Ada", email: "ada@x.dev" });
    const conv = await ctx.db.insert("conversations", { user_id: me, title: "Lead", status: "active", created_at: 1, updated_at: 1 });
    const task = (status: string, title: string) => ctx.db.insert("agent_tasks", { user_id: me, originating_conversation_id: conv, title, prompt: title, status, schedule_type: "recurring", run_at: 1, created_at: 1, updated_at: 1 });
    await task("scheduled", "armed");
    await task("paused", "paused");
    await task("completed", "done");
    await task("failed", "broke");
    return { me, conv };
  });
  const asMe = t.withIdentity({ subject: `${me}|session` });
  const feed = await asMe.query(api.agentTasks.webListForConversations, { conversation_ids: [conv] });
  expect(feed.map((r: any) => r.title).sort()).toEqual(["armed", "paused"]);
  const strip = await asMe.query(api.agentTasks.webListForConversation, { conversation_id: conv });
  expect(strip.map((r: any) => r.title).sort()).toEqual(["armed", "broke", "done", "paused"]);
});

// A role's session had 10,500 finished triggers read on every run of any of
// them, for a handful of armed ones (Dec 2026).
test("the foreign feed loads no finished trigger, whichever way it is anchored", async () => {
  const t = convexTest(schema, allModules);
  await t.run(async (ctx: any) => {
    const me = await ctx.db.insert("users", { name: "Ada", email: "ada@x.dev" });
    const conv = await ctx.db.insert("conversations", { user_id: me, title: "Lead", status: "active", created_at: 1, updated_at: 1 });
    for (const link of ["originating_conversation_id", "created_by_conversation_id"]) {
      for (const status of ["scheduled", "running", "paused", "completed", "failed", "cancelled"]) {
        await ctx.db.insert("agent_tasks", { user_id: me, [link]: conv, title: `${link} ${status}`, prompt: "p", status, schedule_type: "once", run_at: 1, created_at: 1, updated_at: 1 });
      }
    }
    const loaded: string[] = [];
    const db = new Proxy(ctx.db, { get: (target, key) => {
      if (key !== "query") { const v = target[key]; return typeof v === "function" ? v.bind(target) : v; }
      return (table: string) => table !== "agent_tasks" ? target.query(table) : { withIndex: (...a: any[]) => ({ collect: async () => {
        const rows = await target.query(table).withIndex(...a).collect();
        loaded.push(...rows.map((r: any) => r.status));
        return rows;
      } }) };
    } });
    const auth = { getUserIdentity: async () => ({ subject: `${me}|session` }) };
    const feed = await (webListForConversations as any)._handler({ ...ctx, db, auth }, { conversation_ids: [conv] });
    expect(feed).toHaveLength(6);
    expect(loaded.sort()).toEqual(["paused", "paused", "running", "running", "scheduled", "scheduled"]);
  });
});
