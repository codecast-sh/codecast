import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { hashToken } from "@platform/auth/convex";
import { parseMessageHash } from "../../web/lib/messageHash";
import { api } from "./_generated/api";
import { bookmarkUrl } from "./bookmarks";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

describe("a listed bookmark's link", () => {
  test("a shared conversation opens at its share link", () => {
    expect(bookmarkUrl({ _id: "conv_1", share_token: "tok" }, "msg_1" as any)).toBe("https://codecast.sh/share/tok#msg-msg_1");
  });
  test("one with no share link opens at its own page, never /share/<session id>", () => {
    const url = bookmarkUrl({ _id: "conv_1", session_id: "sess-uuid" } as any, "msg_1" as any);
    expect(url).toBe("https://codecast.sh/conversation/conv_1#msg-msg_1");
    expect(url).not.toContain("sess-uuid");
  });
});

describe("cast bookmark", () => {
  const token = "b".repeat(64), old = "11111111-2222-4333-8444-555555555555";
  const setup = async (share_token?: string) => {
    const t = convexTest(schema, allModules);
    const { conversation_id: id, message_id, user_id } = await t.run(async (ctx) => {
      const user_id = await ctx.db.insert("users", { name: "Owner" } as any);
      await ctx.db.insert("api_tokens", { user_id, token_hash: await hashToken(token), name: "cli", created_at: 1, last_used_at: 1 } as any);
      const conversation_id = await ctx.db.insert("conversations", { user_id, session_id: "s1", agent_type: "claude_code", started_at: 1, updated_at: 1, message_count: 1, status: "active", is_private: true, share_token } as any);
      const message_id = await ctx.db.insert("messages", { conversation_id, role: "user", content: "hello", timestamp: 1 });
      return { conversation_id, message_id, user_id };
    });
    /** The message the page finds from an address, read the way the page reads it. */
    const lands = async (url: string) => {
      const message_id = parseMessageHash(new URL(url).hash)!.messageId as any;
      return await t.withIdentity({ subject: `${user_id}|s` }).query(api.messages.getMessageTimestamp, { conversation_id: id, message_id });
    };
    const list = async () => (await (await t.fetch("/cli/bookmark/list", { method: "POST", body: JSON.stringify({ api_token: token }) })).json()).bookmarks;
    const mark = async (body: object) => {
      const r = await t.fetch("/cli/bookmark", { method: "POST", body: JSON.stringify({ api_token: token, session_id: "s1", message_index: 1, ...body }) });
      const answer = await r.json();
      const { row, events } = await t.run(async (ctx) => ({ row: await ctx.db.get(id), events: (await ctx.db.query("authority_events").collect()).map((e) => e.kind) }));
      return { status: r.status, answer, on: row!.share_token, events };
    };
    return { id, message_id, mark, lands, list };
  };

  test("makes no public link, and opens at the session's own page", async () => {
    const { id, message_id, mark, lands, list } = await setup();
    // What an older CLI sends, and what a caller sends that says anything but true.
    for (const body of [{}, { share: false }, { share: "yes" }]) {
      const { status, answer, on, events } = await mark(body);
      expect(status).toBe(200);
      expect(answer).toMatchObject({ url: `https://codecast.sh/conversation/${id}#msg-${message_id}`, public: false, message_index: 1 });
      expect([on, events]).toEqual([undefined, []]);
      expect(await lands(answer.url)).toBeTruthy();
    }
    for (const row of await list()) expect(row).toMatchObject({ url: `https://codecast.sh/conversation/${id}#msg-${message_id}`, public: false });
  });

  test("with --share it turns the session's public link on, once", async () => {
    const { mark, message_id } = await setup();
    const first = await mark({ share: true });
    expect(first.on).toBeTruthy();
    expect(first.answer).toMatchObject({ url: `https://codecast.sh/share/${first.on}#msg-${message_id}`, public: true });
    const second = await mark({ share: true });
    expect([second.on, second.events]).toEqual([first.on, ["share_link_minted"]]);
  });

  test("a session that is public already keeps its link, and the answer says so", async () => {
    const { mark, message_id, list } = await setup(old);
    const { on, answer, events } = await mark({});
    expect([on, events]).toEqual([old, []]);
    expect(answer).toMatchObject({ url: `https://codecast.sh/share/${old}#msg-${message_id}`, public: true });
    expect(await list()).toMatchObject([{ url: answer.url, public: true }]);
  });
});
