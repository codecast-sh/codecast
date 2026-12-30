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

/** A session whose rows came in through the sync write, read back page by page; `midway` runs after the first page. */
async function exported(rows: any[], limit: number, midway?: any[]) {
  const t = convexTest(schema, allModules);
  const { user, conversation_id } = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Reader" } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(token), name: "cli", created_at: Date.now(), last_used_at: Date.now() } as any);
    const conversation_id = await ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", status: "active", started_at: 1, updated_at: 1, message_count: 0, is_private: true, session_id: "s1", skip_title_generation: true } as any);
    return { user, conversation_id };
  });
  const as = t.withIdentity({ subject: `${user}|session` });
  const store = async (batch: any[]) => {
    for (let i = 0; i < batch.length; i += 25) await as.mutation(api.messages.addMessages, { conversation_id, messages: batch.slice(i, i + 25) } as any);
  };
  await store(rows);
  const messages: any[] = [];
  let cursor: string | undefined;
  for (let n = 0; n < 2000; n++) {
    const page: any = await t.query(api.conversations.exportConversationMessagesPage, { api_token: token, conversation_id, limit, ...(cursor ? { cursor } : {}) });
    expect(page.error).toBeUndefined();
    messages.push(...page.messages);
    if (page.done) return { conversation: page.conversation, messages };
    cursor = page.next_cursor;
    if (n === 0 && midway) await store(midway);
  }
  throw new Error("the export did not end");
}
const order = (data: any) => data.messages.map((m: any) => [m.content, m.timestamp, m.covers_until]);

/** What a rebuild keeps. A CLI before 1.1.735 ignores covers_until and takes the summary's place as the end of what it covers. */
function rebuilt(data: any, olderCli: boolean) {
  const read = olderCli ? { ...data, messages: data.messages.map(({ covers_until, ...m }: any) => m) } : data;
  const texts = applyImportTailTrim(read, chooseClaudeTailMessagesForTokenBudget(read, 160_000), "x").map((m: any) => m.content as string);
  const count = (start: string) => texts.filter((x) => x.startsWith(start)).length;
  return { summary: count(SUMMARY), ask: count("ask while"), kept: count("kept "), after: count("after ") };
}
const WHOLE = { summary: 1, ask: 1, kept: 30, after: 5 };

test("the newest summary goes out where it was written, at every page size", async () => {
  const want = order(await exported(asWritten, 500));
  for (const limit of [1, 7, 41, 500]) expect(order(await exported(atCompaction, limit))).toEqual(want);
});

test("older and current CLIs rebuild every row the summary does not cover, however long the session went on", async () => {
  const long = [...atCompaction, ...Array.from({ length: 600 }, (_, i) => ({ role: "system", subtype: "local_command", content: `later ${i}`, timestamp: 91_000 + i }))];
  for (const data of [await exported(atCompaction, 50), await exported(long, 50)]) {
    expect(rebuilt(data, true)).toEqual(WHOLE);
    expect(rebuilt(data, false)).toEqual(WHOLE);
  }
});

test("a compaction that arrives while its place has already gone out is left out, and no row it covers is lost", async () => {
  const at = atCompaction.indexOf(boundary);
  // The first page ends past 1500, where the summary was written.
  const data = await exported(atCompaction.slice(0, at), 50, atCompaction.slice(at));
  for (const older of [true, false]) expect(rebuilt(data, older)).toEqual({ ...WHOLE, summary: 0 });
  expect(data.messages.filter((m) => m.content.startsWith("covered "))).toHaveLength(40);
});

test("an earlier compaction's summary stays at its compaction", async () => {
  const second = [{ ...boundary, timestamp: 95_000 }, { role: "user", content: `${SUMMARY} again`, timestamp: 95_000, covers_until: 94_000 }];
  const data = await exported([...atCompaction, ...second], 50);
  const at = (content: string) => data.messages.filter((m) => m.content === content).map((m) => [Date.parse(m.timestamp), m.covers_until && Date.parse(m.covers_until)]);
  expect(at(SUMMARY)).toEqual([[90_000, 1500]]);
  expect(at(`${SUMMARY} again`)).toEqual([[94_000, undefined]]);
});
