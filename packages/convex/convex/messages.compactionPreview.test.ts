// A session's card preview (last_message_preview, the CLI's last_user_message)
// is its last real prompt. A compaction's summary is a user-role row nobody
// wrote; after an idle compaction it replaced the preview with "This session
// is being continued from a previous conversation…" (9 done sessions on
// 2026-11-28).
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(120_000);

const SUMMARY = "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary: …";

async function setup() {
  const t = convexTest(schema, allModules);
  const { user, conversation } = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Ada", email: "ada@line.dev" } as any);
    const conversation = await ctx.db.insert("conversations", {
      user_id: user, agent_type: "claude_code", session_id: crypto.randomUUID(), owner_device_id: "laptop",
      started_at: 1, updated_at: 1, message_count: 0, status: "active", skip_title_generation: true,
    } as any);
    return { user, conversation };
  });
  const as = t.withIdentity({ subject: `${user}|session` });
  const row = () => t.run(async (ctx) => ctx.db.get(conversation as Id<"conversations">));
  return { as, conversation, row };
}

describe("a compaction's summary never becomes the card preview", () => {
  test("one message at a time", async () => {
    const { as, conversation, row } = await setup();
    await as.mutation(api.messages.addMessage, { conversation_id: conversation, role: "user", content: "run the deploy rehearsal", timestamp: 1_000 });
    await as.mutation(api.messages.addMessage, { conversation_id: conversation, role: "user", content: SUMMARY, timestamp: 9_000 });
    const r = await row();
    expect(r?.last_message_preview).toBe("run the deploy rehearsal");
    expect(r?.last_user_message_at).toBe(9_000);
  });

  test("in a synced batch", async () => {
    const { as, conversation, row } = await setup();
    await as.mutation(api.messages.addMessages, {
      conversation_id: conversation,
      messages: [
        { role: "user", content: "run the deploy rehearsal", timestamp: 1_000 },
        { role: "assistant", content: "SHIP, with one medium follow-up", timestamp: 2_000 },
        { role: "system", subtype: "compact_boundary", content: "Conversation compacted", timestamp: 9_000 },
        { role: "user", content: SUMMARY, timestamp: 9_001 },
      ],
    } as any);
    expect((await row())?.last_message_preview).toBe("run the deploy rehearsal");
  });

  test("a batch holding only the summary leaves the earlier preview alone", async () => {
    const { as, conversation, row } = await setup();
    await as.mutation(api.messages.addMessage, { conversation_id: conversation, role: "user", content: "run the deploy rehearsal", timestamp: 1_000 });
    await as.mutation(api.messages.addMessages, { conversation_id: conversation, messages: [{ role: "user", content: SUMMARY, timestamp: 9_001 }] } as any);
    expect((await row())?.last_message_preview).toBe("run the deploy rehearsal");
  });
});
