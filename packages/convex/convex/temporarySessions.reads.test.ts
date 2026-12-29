// Review item 5: an expired session is refused to everyone, its owner included, until Keep: the access checks, the
// conversation and message reads, and the person's own sends feed.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { conversationAccessMemo } from "./lib/access";
import { checkConversationAccess } from "./privacy";
import { isExpiredTemporary } from "./lib/accessKeys";
import { HOUR, convOf, row, setup, sweep, temporary } from "./temporarySessions.testkit";

async function expired(extra: Record<string, unknown> = {}) {
  const w = await setup();
  const conv = await temporary(w, 3 * HOUR, extra);
  const msg = await w.t.run(async (ctx: any) => {
    const id = await row(ctx, "messages", { conversation_id: conv, role: "user", content: "a private line", timestamp: Date.now() - 4 * HOUR });
    await row(ctx, "user_sends", { user_id: w.me, conversation_id: conv, message_id: id, timestamp: Date.now() - 4 * HOUR, text: "a private line", words: 3, clipped: false });
    return id;
  });
  await sweep(w.t);
  expect((await convOf(w.t, conv)).temporary_expired_at).toBeGreaterThan(0);
  return { w, conv, msg };
}

describe("item 5: expired means refused, owner included", () => {
  test("checkConversationAccess and conversationAccessMemo deny the owner, and the memo denies a teammate too", async () => {
    const { w, conv } = await expired();
    await w.t.run(async (ctx: any) => {
      const c = await ctx.db.get(conv);
      expect(await checkConversationAccess(ctx, w.me, c)).toBe("denied");
      expect(await checkConversationAccess(ctx, w.mate, c)).toBe("denied");
      expect(await conversationAccessMemo(ctx, w.me)(c)).toBe(false);
      expect(await conversationAccessMemo(ctx, w.mate)(c)).toBe(false);
    });
  });

  test("a session that is not expired is still the owner's", async () => {
    const w = await setup();
    const conv = await temporary(w, 1_000);
    await w.t.run(async (ctx: any) => {
      const c = await ctx.db.get(conv);
      expect(await checkConversationAccess(ctx, w.me, c)).toBe("owner");
      expect(await conversationAccessMemo(ctx, w.me)(c)).toBe(true);
    });
  });

  test("getConversation answers the owner with no text, and listMessages with an empty page", async () => {
    const { w, conv } = await expired();
    const asked = await w.as(w.me).query(api.conversations.getConversation, { conversation_id: String(conv) });
    expect(asked?.messages ?? []).toEqual([]);
    expect(JSON.stringify(asked ?? {})).not.toContain("a private line");
    const page = await w.as(w.me).query(api.conversations.listMessages, { conversation_id: String(conv), paginationOpts: { numItems: 20, cursor: null } });
    expect(page.page).toEqual([]);
  });

  test("userSends.mine and searchMine do not list the session's messages", async () => {
    const { w } = await expired();
    const mine = await w.as(w.me).query(api.userSends.mine, {});
    expect(mine.rows).toEqual([]);
    expect(await w.as(w.me).query(api.userSends.searchMine, { q: "private line" })).toEqual([]);
  });

  test("Keep gives all of it back", async () => {
    const { w, conv } = await expired();
    await w.as(w.me).mutation(api.sessionDelete.keepTemporary, { conversation_id: conv });
    const mine = await w.as(w.me).query(api.userSends.mine, {});
    expect(mine.rows).toHaveLength(1);
    const page = await w.as(w.me).query(api.conversations.listMessages, { conversation_id: String(conv), paginationOpts: { numItems: 20, cursor: null } });
    expect(page.page).toHaveLength(1);
  });

  test("a null stamp is not expired (the inbox projection writes null)", () => {
    expect(isExpiredTemporary({ temporary_expired_at: null as any })).toBe(false);
    expect(isExpiredTemporary({ temporary_expired_at: undefined })).toBe(false);
    expect(isExpiredTemporary({ temporary_expired_at: 5 })).toBe(true);
  });
});
