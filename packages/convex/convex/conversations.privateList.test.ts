// `cast private --list` read every private conversation, and 20 messages of each, in one query, which ran out of
// memory on an account with thousands (ct-117660). It pages, and reads messages only for a session with no title.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { PRIVATE_PAGE_ROWS, PRIVATE_UNPAGED_ROWS } from "./conversations";

setDefaultTimeout(120_000);

async function setup(count: number) {
  const t = convexTest(schema, allModules);
  const token = "private-list-token";
  const token_hash = await hashToken(token);
  const conv = (user_id: any, n: number, extra = {}) => ({
    user_id, agent_type: "claude_code", session_id: `s-${n}`, started_at: n, updated_at: n, message_count: 0,
    is_private: true, status: "active", title: `Session ${n}`, ...extra,
  });
  const user = await t.run(async (ctx) => {
    const me = await ctx.db.insert("users", { name: "Ada", email: "ada@example.test" } as any);
    const other = await ctx.db.insert("users", { name: "Bo", email: "bo@example.test" } as any);
    await ctx.db.insert("api_tokens", { user_id: me, token_hash, name: "cli", created_at: 1, last_used_at: 1 } as any);
    for (let n = 0; n < count; n++) await ctx.db.insert("conversations", conv(me, n) as any);
    await ctx.db.insert("conversations", conv(me, 9001, { is_private: false }) as any);
    await ctx.db.insert("conversations", conv(other, 9002) as any);
    return me;
  });
  return { t, token, user, conv };
}

describe("listPrivateConversations", () => {
  test("pages through the caller's private sessions, newest first, each once", async () => {
    const total = PRIVATE_PAGE_ROWS * 2 + 5;
    const { t, token } = await setup(total);
    const seen: string[] = [];
    const sizes: number[] = [];
    let cursor: string | null = null;
    do {
      const page: any = await t.query(api.conversations.listPrivateConversations, { api_token: token, cursor });
      sizes.push(page.conversations.length);
      seen.push(...page.conversations.map((c: any) => c.session_id));
      cursor = page.cursor;
    } while (cursor !== null && sizes.length < 10);
    expect(Math.max(...sizes)).toBe(PRIVATE_PAGE_ROWS);
    expect(seen).toEqual(Array.from({ length: total }, (_, i) => `s-${total - 1 - i}`));
  });

  test("a CLI that does not page gets a plain list of the newest, bounded", async () => {
    const { t, token } = await setup(PRIVATE_UNPAGED_ROWS + 5);
    const list: any = await t.query(api.conversations.listPrivateConversations, { api_token: token });
    expect(list).toHaveLength(PRIVATE_UNPAGED_ROWS);
    expect(list[0].session_id).toBe(`s-${PRIVATE_UNPAGED_ROWS + 4}`);
  });

  test("an untitled session is listed under its person's first words", async () => {
    const { t, token, user, conv } = await setup(0);
    await t.run(async (ctx) => {
      const id = await ctx.db.insert("conversations", conv(user, 1, { title: undefined }) as any);
      const say = (n: number, m: object) => ctx.db.insert("messages", { conversation_id: id, message_uuid: `m-${n}`, timestamp: n, ...m } as any);
      await say(1, { role: "user", content: "tool output", tool_results: [{ tool_use_id: "x", content: "y" }] });
      await say(2, { role: "assistant", content: "Hello" });
      await say(3, { role: "user", content: "  fix the login page  " });
    });
    const page: any = await t.query(api.conversations.listPrivateConversations, { api_token: token, cursor: null });
    expect(page).toMatchObject({ cursor: null, conversations: [{ title: "fix the login page" }] });
  });

  test("a bad token is refused", async () => {
    const { t } = await setup(1);
    await expect(t.query(api.conversations.listPrivateConversations, { api_token: "nope", cursor: null })).rejects.toThrow();
  });
});
