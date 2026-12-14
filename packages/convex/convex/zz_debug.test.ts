import { test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { classifyNamedWorkState } from "./conversations";
test("dbg", async () => {
  const t = convexTest(schema, allModules);
  await t.run(async (ctx: any) => {
    const now = Date.now(); const H = 3600_000;
    const ada = await ctx.db.insert("users", { name: "Ada" });
    for (const ago of [10 * 60_000, 3 * H]) {
      const c = await ctx.db.insert("conversations", { user_id: ada, agent_type: "claude_code", session_id: `s${ago}`, title: "d", started_at: 1, updated_at: now - ago, status: "active", message_count: 4, last_message_role: "assistant", thread_state_status: "dormant", thread_state_at: now - ago, armed_trigger_kind: "standing" } as any);
      await ctx.db.insert("managed_sessions", { user_id: ada, session_id: `s${ago}`, conversation_id: c, agent_status: "dormant", agent_status_updated_at: now - ago, last_heartbeat: now - 1000, pid: 1, started_at: 1 } as any);
      console.log(JSON.stringify(await classifyNamedWorkState(ctx, await ctx.db.get(c), now)));
    }
  });
});
