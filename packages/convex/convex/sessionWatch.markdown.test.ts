// ct-106840: an "every message" notification carries the agent's reply as
// plain text. The bell row and the phone push both draw it as a plain string,
// so markdown syntax in the reply (bold, code, links, headings) must not reach
// them as literal characters.
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(120_000);

async function flushReply(content: string) {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const { ben, conv } = await t.run(async (ctx) => {
    const ana = await ctx.db.insert("users", { name: "Ana", notifications_enabled: true, push_token: "ExponentPushToken[ana]" } as any);
    const ben = await ctx.db.insert("users", { name: "Ben", notifications_enabled: true, push_token: "ExponentPushToken[ben]" } as any);
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: ana, team_id: team, role: "admin", joined_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: ben, team_id: team, role: "member", joined_at: 2 } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: ana, agent_type: "claude_code", session_id: "sess-md", started_at: now - 600_000, updated_at: now - 70_000,
      message_count: 1, is_private: false, status: "active", team_id: team, title: "Intros", project_path: "/repo/intros",
    } as any);
    return { ana, ben, conv };
  });
  await t.withIdentity({ subject: `${ben}|session` }).mutation(api.sessionWatch.setLevel, { conversation_id: conv, level: "all" });
  await t.run(async (ctx) => {
    await ctx.db.insert("messages", { conversation_id: conv, role: "assistant", content, timestamp: now - 1_000 } as any);
    await ctx.db.patch(conv, { watch_flushed_at: now - 3_000 });
  });
  await t.mutation(internal.sessionWatch.flushWatchedActivity, { conversation_id: conv });
  const bell = (await t.run((ctx) => ctx.db.query("notifications").collect())).find((n) => n.recipient_user_id === ben);
  const push = (await t.run((ctx) => ctx.db.query("push_outbox").collect())).find((p) => p.user_id === ben);
  return { bell: bell?.message, push: push?.body };
}

test("bold around a name reaches the bell and the push as the bare name (the rp-37058 case)", async () => {
  const { bell, push } = await flushReply("**Bindi Patel at Piedmont** said yes to meeting Ryan at Castle.");
  expect(bell).toBe("Bindi Patel at Piedmont said yes to meeting Ryan at Castle.");
  expect(push).toBe("Bindi Patel at Piedmont said yes to meeting Ryan at Castle.");
});

test("headings, inline code, links and emphasis leave no markup characters", async () => {
  const { bell, push } = await flushReply(
    "## Summary\n\nFixed `roundCents` in [the invoice code](https://example.com/x) — *all* tests pass.",
  );
  for (const text of [bell, push]) {
    expect(text).toBeDefined();
    expect(text).not.toMatch(/\*|`|^#|\]\(|https:\/\//);
    expect(text).toContain("Summary");
    expect(text).toContain("roundCents");
    expect(text).toContain("the invoice code");
  }
});
