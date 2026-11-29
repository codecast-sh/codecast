// The scoped trigger read an org template instance uses: the triggers armed
// from one session plus the ids it names, never the caller's whole history,
// and never another person's trigger it cannot see.
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { presentToken } from "@platform/auth/convex";

setDefaultTimeout(120_000);

test("a scoped list returns the session's triggers and the named ones, nothing else", async () => {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const me = await ctx.db.insert("users", { name: "Ada", email: "ada@x.dev" });
    const other = await ctx.db.insert("users", { name: "Bo", email: "bo@x.dev" });
    await ctx.db.insert("api_tokens", { user_id: me, token_hash: await hashToken("cli_secret"), name: "mac", created_at: 1, last_used_at: 1, device_id: "dev-1" });
    const standing = await ctx.db.insert("conversations", { user_id: me, title: "CMO", status: "active", created_at: 1, updated_at: 1 });
    const elsewhere = await ctx.db.insert("conversations", { user_id: me, title: "Other", status: "active", created_at: 1, updated_at: 1 });
    const theirs = await ctx.db.insert("conversations", { user_id: other, title: "Theirs", status: "active", created_at: 1, updated_at: 1 });
    const task = (user: any, conv: any, title: string, short_id: string) => ctx.db.insert("agent_tasks", { user_id: user, originating_conversation_id: conv, title, short_id, prompt: title, status: "scheduled", schedule_type: "once", run_at: 1, created_at: 1, updated_at: 1 });
    return {
      routine: await task(me, standing, "routine", "tr-1"),
      adopted: await task(me, elsewhere, "adopted", "tr-2"),
      unrelated: await task(me, elsewhere, "unrelated", "tr-3"),
      foreign: await task(other, theirs, "foreign", "tr-4"),
      standing,
    };
  });
  const api_token = presentToken("cli_secret", "dev-1");
  const all = await t.query(api.agentTasks.listTasks, { api_token });
  expect(all.map((r: any) => r.title).sort()).toEqual(["adopted", "routine", "unrelated"]);
  const scoped = await t.query(api.agentTasks.listTasks, { api_token, originating_conversation_id: String(ids.standing), refs: ["tr-2", String(ids.foreign)] });
  expect(scoped.map((r: any) => r.title).sort()).toEqual(["adopted", "routine"]);
});
