// A session whose lead was told, and that is still asking, stays needs_input.
// The told fact ends only a statusless grok's quiet hold. Laying the owner
// fields on the placement doc, or handing them to classifyWorkState, filed
// this Claude as done: a merged PR could close it, and a live retire could
// pass the done gate. session_owners is on and the role sits on the doc.
// owners_model is not stored, so the bug only appears when those fields are
// computed and then fed to placement.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { deriveConversationVerdict } from "./lib/conversationVerdict";
import { workRefusal } from "./prSessionClear";
import { liveRetireRefusal } from "./retireOnLive";

const NOW = 1_700_000_000_000;

describe("a told session that still asks", () => {
  test("stays needs_input for the close, the retire, and the verdict", async () => {
    const t = convexTest(schema, allModules);
    const ids = await t.run(async (ctx) => {
      const user = await ctx.db.insert("users", { name: "Riley" } as any);
      const team = await ctx.db.insert("teams", {
        name: "Acme", created_at: 1, features: { session_owners: true },
      } as any);
      await ctx.db.insert("team_memberships", { team_id: team, user_id: user, role: "member", joined_at: 1 } as any);
      const role = await ctx.db.insert("org_roles", {
        name: "Deploys", handle: "deploys", host_user_id: user, scope_user_id: user,
        scope: { project_ids: [], plan_ids: [] }, status: "active", created_at: 1, updated_at: 1,
      } as any);
      const updated = NOW - 10 * 60_000;
      const conv = await ctx.db.insert("conversations", {
        short_id: "jx7ask", user_id: user, team_id: team, is_private: true,
        agent_type: "claude_code", status: "active", session_id: "s-ask",
        started_at: updated, updated_at: updated, message_count: 4,
        last_message_role: "assistant", title: "Which to ship",
        org_role_id: role, hand_wake_notified_key: "4:role",
        settle_verdict: "needs_input", settle_verdict_at: updated,
        settle_ask: { text: "Which of the two should I ship?" },
        last_turn_at: updated,
      } as any);
      const session = await ctx.db.insert("managed_sessions", {
        session_id: "s-ask", conversation_id: conv, user_id: user, last_heartbeat: NOW - 5_000,
      } as any);
      return { conv, session };
    });
    await t.run(async (ctx) => {
      const conv = (await ctx.db.get(ids.conv))!;
      const session = await ctx.db.get(ids.session);
      expect((await deriveConversationVerdict(ctx, conv, session, NOW)).state).toBe("needs_input");
      expect((await workRefusal(ctx, conv, NOW, [])).refusal?.why).toBe("it is not finished (needs_input)");
      expect(await liveRetireRefusal(ctx, conv, NOW)).toBe("it is not done (needs_input)");
    });
  });
});
