// A compaction summary written ahead is stored at its compaction. The export a
// rebuild reads hands it out where it was written, because a CLI before 1.1.735
// takes a summary's place as the end of what it covers.
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { hashToken } from "@platform/auth/convex";
import { api } from "./_generated/api";
import schema from "./schema";
import { applyImportTailTrim, chooseClaudeTailMessagesForTokenBudget } from "../../cli/src/jsonlGenerator";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(120_000);
const token = "s".repeat(64);
const SUMMARY = "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion.";
const big = "y".repeat(8000);
const row = (content: string, timestamp: number) => ({ role: "assistant", content: `${content} ${big}`, timestamp });
const early = [
  ...Array.from({ length: 40 }, (_, i) => row(`covered ${i}`, 1000 + i)),
  { role: "user", content: "ask while the summary waited", timestamp: 2000 },
  ...Array.from({ length: 30 }, (_, i) => row(`kept ${i}`, 2001 + i)),
];
const boundary = { role: "system", subtype: "compact_boundary", content: "Conversation compacted", timestamp: 90_000 };
const after = Array.from({ length: 5 }, (_, i) => row(`after ${i}`, 90_001 + i));
const noise = Array.from({ length: 80 }, (_, i) => ({ role: "system", subtype: "local_command", content: `note ${i}`, timestamp: 90_100 + i }));
const atCompaction = [...early, boundary, { role: "user", content: SUMMARY, timestamp: 90_000, covers_until: 1500 }, ...after, ...noise];
const asWritten = [...early, boundary, { role: "user", content: SUMMARY, timestamp: 1500 }, ...after, ...noise];

async function exported(rows: any[], limit: number) {
  const t = convexTest(schema, allModules);
  const conversation_id = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Reader" } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(token), name: "cli", created_at: Date.now(), last_used_at: Date.now() } as any);
    const id = await ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", status: "active", started_at: 1, updated_at: 1, message_count: rows.length, is_private: true, session_id: "s1" } as any);
    for (const r of rows) await ctx.db.insert("messages", { conversation_id: id, ...r } as any);
    return id;
  });
  const messages: any[] = [];
  let cursor: string | undefined;
  for (let n = 0; n < 400; n++) {
    const page: any = await t.query(api.conversations.exportConversationMessagesPage, { api_token: token, conversation_id, limit, ...(cursor ? { cursor } : {}) });
    expect(page.error).toBeUndefined();
    messages.push(...page.messages);
    if (page.done) return { conversation: page.conversation, messages };
    cursor = page.next_cursor;
  }
  throw new Error("the export did not end");
}
const order = (data: any) => data.messages.map((m: any) => [m.content, m.timestamp, m.covers_until]);

test("the latest summary goes out where it was written, at every page size", async () => {
  const want = order(await exported(asWritten, 500));
  for (const limit of [1, 7, 41, 500]) expect(order(await exported(atCompaction, limit))).toEqual(want);
});

test("a rebuild from that order keeps every row the summary does not cover", async () => {
  const data: any = await exported(atCompaction, 500);
  const texts = applyImportTailTrim(data, chooseClaudeTailMessagesForTokenBudget(data, 160_000), "x").map((m: any) => m.content as string);
  const count = (start: string) => texts.filter((x) => x.startsWith(start)).length;
  expect([count(SUMMARY), count("ask while"), count("kept "), count("after ")]).toEqual([1, 1, 30, 5]);
});

test("a summary without a compaction line goes out as it is stored", async () => {
  const data = await exported(atCompaction.filter((r) => r !== boundary), 500);
  const summary = data.messages.find((m) => m.content === SUMMARY);
  expect([Date.parse(summary.timestamp), Date.parse(summary.covers_until)]).toEqual([90_000, 1500]);
});
