// The foreign-trigger feed (webListForConversations) answers with armed
// triggers only. Its one reader keeps only those, and with a recurring
// role's finished history it was a 4 MB answer, sent again on every run,
// that every other query on the socket waited behind.
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";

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
