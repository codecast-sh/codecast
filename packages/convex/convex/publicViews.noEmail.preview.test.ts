// A link guest with no display name sends straight into a shared session. The
// stored previews hold their wrapper with the local part of their address, and
// their composer presence row is gone, so only the message row says who sent
// it. Every share-link read of those previews must still name them as the
// neutral word.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { performSessionSend } from "./pendingMessages";

setDefaultTimeout(120_000);

const NEUTRAL = "A teammate";
const LINK = ["8b1f5b63", "7d1e", "4e2d", "9b66", "000000000021"].join("-");
const FORK_LINK = ["8b1f5b63", "7d1e", "4e2d", "9b66", "000000000022"].join("-");
const GUS_EMAIL = "gus.lane@example.com";
const LOCAL = "gus.lane";
const leaks = (v: unknown) => /gus\.lane/.test(JSON.stringify(v));

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const now = Date.now();
    const team = await ctx.db.insert("teams", { name: "Crew", invite_code: "CREW7777", created_at: 1 } as any);
    const owner = await ctx.db.insert("users", { name: "Owen Hart", email: "owen@example.com" } as any);
    // No display name and no GitHub username: only an address to go by.
    const gus = await ctx.db.insert("users", { email: GUS_EMAIL } as any);
    await ctx.db.insert("team_memberships", { user_id: owner, team_id: team, role: "member", joined_at: 1 } as any);
    const base = { agent_type: "claude_code", started_at: now, updated_at: now, message_count: 2, status: "active", user_id: owner, team_id: team, is_private: true } as const;
    const conv = await ctx.db.insert("conversations", { ...base, session_id: crypto.randomUUID(), short_id: "jxpv001", title: "Shared", share_token: LINK } as any);
    const fork = await ctx.db.insert("conversations", {
      ...base, session_id: crypto.randomUUID(), short_id: "jxpv002", title: "Fork", share_token: FORK_LINK, forked_from: conv,
    } as any);
    for (const [c, token] of [[conv, LINK], [fork, FORK_LINK]] as const) {
      await ctx.db.insert("share_redemptions", { conversation_id: c, user_id: gus, token, created_at: now } as any);
      await ctx.db.insert("collab_grants", { conversation_id: c, grantee_user_id: gus, owner_user_id: owner, status: "granted", created_at: now, updated_at: now } as any);
    }
    return { owner, gus, conv, fork };
  });
  // The guest's direct send, as the composer makes it. The daemon later syncs
  // it as a user message that records the sender, and clips it into the
  // session's previews.
  const sent = async (conv: any, short: string, gus: any, n: number) => {
    await t.run(async (ctx) => {
      await performSessionSend(ctx, gus, { to: short, body: "me too", direct: true });
      const row: any = (await ctx.db.query("pending_messages").collect()).find((p: any) => String(p.conversation_id) === String(conv));
      expect(row.content).not.toContain(LOCAL);
      // A row stored before #602 named a nameless sender by the part of their address, and the public views scrub it.
      const legacy = row.content.replace(/from="[^"]*"/, `from="${LOCAL}"`);
      await ctx.db.insert("messages", { conversation_id: conv, role: "user", content: legacy, timestamp: Date.now() + n, from_user_id: gus } as any);
      await ctx.db.patch(conv, { first_prompt: legacy, last_message_preview: legacy } as any);
    });
  };
  await sent(ids.conv, "jxpv001", ids.gus, 1);
  await sent(ids.fork, "jxpv002", ids.gus, 2);
  const as = (u: any) => t.withIdentity({ subject: `${u}|session` });
  return { t, as, ...ids };
}

describe("a nameless guest's direct send in the stored previews, no presence row", () => {
  test("the fixture has no presence row and stores the local part", async () => {
    const { t, conv } = await world();
    const stored: any = await t.run((ctx) => ctx.db.get(conv));
    expect(stored.first_prompt).toContain(`from="${LOCAL}"`);
    expect(stored.last_message_preview).toContain(`from="${LOCAL}"`);
    expect(await t.run((ctx) => ctx.db.query("doc_presence").collect())).toEqual([]);
  });

  test("getConversation, getConversationPublic and getConversationWithMeta name them as the neutral word", async () => {
    const { t, conv } = await world();
    const a: any = await t.query(api.conversations.getConversation, { conversation_id: String(conv), share_token: LINK });
    const b: any = await t.query(api.conversations.getConversationPublic, { conversation_id: conv, share_token: LINK });
    const c: any = await t.query(api.conversations.getConversationWithMeta, { conversation_id: String(conv), share_token: LINK });
    for (const read of [a, b.conversation, c.conversation ?? c]) {
      expect(read.first_prompt).toContain(`from="${NEUTRAL}"`);
      expect(read.last_message_preview).toContain(`from="${NEUTRAL}"`);
    }
    expect(leaks([a, b, c])).toBe(false);
  });

  test("a fork row read through a redeemed link names them as the neutral word", async () => {
    const { as, gus, conv, fork } = await world();
    const meta: any = await as(gus).query(api.conversations.getConversationWithMeta, { conversation_id: String(conv), share_token: LINK });
    const row = meta.fork_children.find((f: any) => f._id === fork);
    expect(row.last_message_preview).toContain(`from="${NEUTRAL}"`);
    expect(leaks(meta)).toBe(false);
  });

  test("a shared child opened through webGet names them as the neutral word", async () => {
    const { t, conv, fork } = await world();
    await t.run((ctx) => ctx.db.patch(fork, { parent_conversation_id: conv } as any));
    const read: any = await t.query(api.conversations.webGet, { id: String(fork), in_conversation: String(conv), share_token: LINK });
    expect(read.last_message_preview).toContain(`from="${NEUTRAL}"`);
    expect(leaks(read)).toBe(false);
  });

  test("the team reads both fields as stored", async () => {
    const { as, owner, conv } = await world();
    const read: any = await as(owner).query(api.conversations.getConversation, { conversation_id: String(conv) });
    expect(read.first_prompt).toContain(`from="${LOCAL}"`);
    expect(read.last_message_preview).toContain(`from="${LOCAL}"`);
  });
});
