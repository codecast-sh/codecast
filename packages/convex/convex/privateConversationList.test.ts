import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { PRIVATE_LIST_LIMIT, privateSessionRows, privateSessionsOf } from "./lib/conversationBasics";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);

const T0 = 1_800_000_000_000;
const TOKEN = "private-list-test";

async function setup() {
  const t = convexTest(schema, allModules);
  const user = await t.run(async (ctx: any) => {
    const id = await ctx.db.insert("users", { name: "Me" });
    await ctx.db.insert("api_tokens", { user_id: id, token_hash: await hashToken(TOKEN), name: "cli", created_at: T0, last_used_at: T0 });
    return id;
  });
  let n = 0;
  const add = (ctx: any, extra: Record<string, any> = {}) => {
    const at = T0 + ++n;
    return ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", session_id: `s${n}`, started_at: at, updated_at: at, status: "active", message_count: 0, is_private: true, ...extra });
  };
  const say = (ctx: any, conv: any, i: number, extra: Record<string, any>) =>
    ctx.db.insert("messages", { conversation_id: conv, role: "user", timestamp: T0 + i, ...extra });
  return { t, user, add, say };
}

/** The db with every message document it hands out counted. */
function counting(db: any) {
  const seen = { messages: 0 };
  const wrap = (q: any): any => new Proxy(q, {
    get(target, key) {
      if (key === Symbol.asyncIterator) return async function* () { for await (const row of target) { seen.messages++; yield row; } };
      const value = target[key];
      if (typeof value !== "function") return value;
      return (...args: any[]) => {
        const out = value.apply(target, args);
        if (typeof out?.then === "function") return out.then((r: any) => { seen.messages += Array.isArray(r) ? r.length : r ? 1 : 0; return r; });
        return key === "next" ? out : wrap(out);
      };
    },
  });
  return { seen, db: { query: (table: string) => (table === "messages" ? wrap(db.query(table)) : db.query(table)) } as any };
}

const LONG = "a long line of work ".repeat(1_000);
const TITLED = 1_990;

/** 2,000 private sessions, the last ten without a name, each with long messages: the person's own words come second. */
async function manyPrivate() {
  const w = await setup();
  for (let from = 0; from < 2_000; from += 500) {
    await w.t.run(async (ctx: any) => {
      for (let i = from; i < from + 500; i++) {
        const conv = await w.add(ctx, i < TITLED ? { title: `Title ${i}` } : {});
        await w.say(ctx, conv, 0, { role: "assistant", content: LONG });
        await w.say(ctx, conv, 1, { content: `typed ${i}` });
        await w.say(ctx, conv, 2, { content: LONG });
      }
    });
  }
  return w;
}

test("2,000 private sessions with long messages: the pages hold every one, and only the nameless read messages", async () => {
  const { t, user } = await manyPrivate();
  const sessions: any[] = [];
  let cursor: string | null = null;
  for (let pages = 0; ; pages++) {
    expect(pages).toBeLessThan(50);
    const got: any = await t.query(api.privateSessions.page, { api_token: TOKEN, cursor });
    sessions.push(...got.sessions);
    if (got.done) break;
    cursor = got.cursor;
  }
  expect(new Set(sessions.map((s) => s.session_id)).size).toBe(2_000);
  expect(sessions).toHaveLength(2_000);
  expect(sessions[0].title).toBe("typed 1999");
  expect(sessions.at(-1).title).toBe("Title 0");

  await t.run(async (ctx: any) => {
    const { seen, db } = counting(ctx.db);
    await privateSessionRows(db, await privateSessionsOf(db, user).take(100));
    // Two messages for each of the ten nameless sessions, none for the ninety with a title.
    expect(seen.messages).toBe(20);
  });
});

test("the old name refuses what it cannot list whole, in words a person can act on", async () => {
  const { t } = await manyPrivate();
  await expect(t.query(api.conversations.listPrivateConversations, { api_token: TOKEN })).rejects.toThrow(/more private sessions than this version of cast can list.*cast update/);
});

test("the old name lists up to its limit whole, past the 200 it once stopped at", async () => {
  const { t, add } = await setup();
  await t.run(async (ctx: any) => { for (let i = 0; i < PRIVATE_LIST_LIMIT; i++) await add(ctx, { title: `Title ${i}` }); });
  const list = () => t.query(api.conversations.listPrivateConversations, { api_token: TOKEN });
  expect(await list()).toHaveLength(PRIVATE_LIST_LIMIT);
  await t.run(async (ctx: any) => { await add(ctx, { title: "One more" }); });
  await expect(list()).rejects.toThrow(/so it lists none/);
});

test("nameless sessions past the room for titles stay in the list, without one", async () => {
  const { t, user, add, say } = await setup();
  await t.run(async (ctx: any) => {
    for (let i = 0; i < 12; i++) await say(ctx, await add(ctx), 0, { content: "w".repeat(700_000) });
  });
  await t.run(async (ctx: any) => {
    const { seen, db } = counting(ctx.db);
    const list = await privateSessionRows(db, await privateSessionsOf(db, user).collect());
    expect(list).toHaveLength(12);
    expect(list[0].title).toStartWith("www");
    expect(list.at(-1)!.title).toBe("New Session");
    expect(seen.messages).toBeLessThan(8);
  });
});

test("the query answers an array, latest activity first, with a name for every thread", async () => {
  const { t, add, say } = await setup();
  await t.run(async (ctx: any) => {
    await add(ctx, { title: "Named", updated_at: T0 + 1_000 });
    await add(ctx, { slug: "quiet-river" });
    await add(ctx, { first_prompt: "x".repeat(200) });
    const typed = await add(ctx);
    await say(ctx, typed, 1, { content: "out", tool_results: [{ tool_use_id: "a", content: "out" }] });
    await say(ctx, typed, 2, { role: "assistant", content: "hello" });
    await say(ctx, typed, 3, { content: "  what I typed  " });
    const late = await add(ctx);
    for (let i = 0; i < 20; i++) await say(ctx, late, i, { role: "assistant", content: "hi" });
    await say(ctx, late, 20, { content: "too late to look for" });
    await add(ctx, { title: "Shared", is_private: false });
  });
  const list: any = await t.query(api.conversations.listPrivateConversations, { api_token: TOKEN });
  expect(Array.isArray(list)).toBe(true);
  expect(list.map((c: any) => c.title)).toEqual(["Named", "New Session", "what I typed", `${"x".repeat(120)}...`, "Quiet River"]);
});
