// The foreign-trigger feed (webListForConversations) answers with armed
// triggers only. Its one reader keeps only those, and with a recurring
// role's finished history it was a 4 MB answer, sent again on every run,
// that every other query on the socket waited behind.
import { afterEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { pausedRunGoing } from "@codecast/shared/contracts/triggerAgent";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { webListForConversations } from "./agentTasks";

setDefaultTimeout(120_000);
afterEach(() => setSystemTime());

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

// A trigger another account runs (a teammate's, a role's bot) reaches the viewer through these live queries, not through the
// changes feed that only carries the viewer's own rows. Such a query re-runs on any write to the row, so each beat of a paused
// trigger's run brings the fresh lease, and the mark goes when the lease lapses without one.
test("a paused trigger another account runs: its beats reach the viewer through the foreign feeds, and the mark goes at the lapse", async () => {
  const t = convexTest(schema, allModules);
  const MIN = 60_000;
  const start = Date.now();
  const { me, conv, task } = await t.run(async (ctx: any) => {
    const me = await ctx.db.insert("users", { name: "Ada", email: "ada@x.dev" });
    const other = await ctx.db.insert("users", { name: "Maya", email: "maya@x.dev" });
    const conv = await ctx.db.insert("conversations", { user_id: me, title: "Lead", status: "active", created_at: 1, updated_at: 1 });
    const task = await ctx.db.insert("agent_tasks", { user_id: other, originating_conversation_id: conv, title: "theirs", prompt: "p", status: "paused", schedule_type: "recurring", interval_ms: 3_600_000, run_at: start + 3_600_000, lease_holder: "dev-a", lease_expires_at: start + 5 * MIN, created_at: 1, updated_at: 1 });
    return { me, conv, task };
  });
  const asMe = t.withIdentity({ subject: `${me}|session` });
  const reads = async () => [
    (await asMe.query(api.agentTasks.webListForConversations, { conversation_ids: [conv] })).find((r: any) => String(r._id) === String(task)),
    (await asMe.query(api.agentTasks.webListForConversation, { conversation_id: conv })).find((r: any) => String(r._id) === String(task)),
  ];
  for (const row of await reads()) expect(pausedRunGoing(row, start + MIN)).toBe(true);
  for (let i = 1; i <= 8; i++) { // the daemon beats every minute, well past the first lease
    setSystemTime(new Date(start + i * MIN));
    await t.run((ctx: any) => ctx.db.patch(task, { lease_expires_at: Date.now() + 5 * MIN }));
    for (const row of await reads()) expect(pausedRunGoing(row, Date.now())).toBe(true);
  }
  setSystemTime(new Date(start + 20 * MIN)); // the daemon died: no more beats
  for (const row of await reads()) expect(pausedRunGoing(row, Date.now())).toBe(false);
});
