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
import { hashToken } from "@platform/auth/convex";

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

describe("a summary written ahead of its compaction", () => {
  test("keeps what it covers through both writes and the export a rebuild reads", async () => {
    const { as, conversation, row } = await setup();
    const token = "s".repeat(64);
    const user = (await row())!.user_id;
    await as.run(async (ctx) => ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(token), name: "cli", created_at: Date.now(), last_used_at: Date.now() } as any));
    await as.mutation(api.messages.addMessages, {
      conversation_id: conversation,
      messages: [
        { role: "assistant", content: "kept beside the summary", timestamp: 5_000 },
        { role: "system", subtype: "compact_boundary", content: "Conversation compacted", timestamp: 9_000 },
        { role: "user", message_uuid: "s1", content: SUMMARY, timestamp: 9_000, covers_until: 4_000 },
      ],
    } as any);
    await as.mutation(api.messages.addMessage, { conversation_id: conversation, role: "system", subtype: "compact_boundary", content: "Conversation compacted", timestamp: 20_000 });
    await as.mutation(api.messages.addMessage, { conversation_id: conversation, role: "user", message_uuid: "s2", content: `${SUMMARY} again`, timestamp: 20_000, covers_until: 12_000 });
    const page: any = await as.query(api.conversations.exportConversationMessagesPage, { api_token: token, conversation_id: String(conversation), limit: 50 });
    // The latest summary goes out where it was written, for a CLI that does not know covers_until.
    expect(page.messages.map((m: any) => [m.message_uuid ?? m.role, Date.parse(m.timestamp), m.covers_until])).toEqual([
      ["assistant", 5_000, undefined],
      ["system", 9_000, undefined],
      ["s1", 9_000, new Date(4_000).toISOString()],
      ["s2", 12_000, undefined],
      ["system", 20_000, undefined],
    ]);
  });
});
