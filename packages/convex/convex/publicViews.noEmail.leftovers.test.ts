// Review round 3 of the share-link no-email work. Each describe block is one
// item of that review: the three share-token queries that cut the text, the
// stored previews, and the names no account maps to any more. Everything runs
// with only the share token (or the redeemed link), the way a guest reads.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { dropUnclosedFrameTag, publicTranscriptText, transcriptNamesOf } from "./sendAttribution";

setDefaultTimeout(120_000);

const NEUTRAL = "A teammate";
const LINK = ["7a0e4a52", "6c0d", "4d1c", "8a55", "000000000012"].join("-");
const FORK_LINK = ["7a0e4a52", "6c0d", "4d1c", "8a55", "000000000013"].join("-");
const MSG_LINK = ["7a0e4a52", "6c0d", "4d1c", "8a55", "000000000014"].join("-");
const NORA_EMAIL = "nora.keen@example.com";
const GUS_EMAIL = "gus.lane@example.com";
const RAE_EMAIL = "rae.old@example.com";

const asNora = (name: string, body = "please look") => `<user-message from="${name}">\n${body}\n</user-message>`;
const leaks = (v: unknown) => /nora\.keen|gus\.lane|rae\.old/.test(JSON.stringify(v));
// 460 characters of lead-in put the sender's name across the 500 character cut.
const PAD = "x".repeat(460);

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const now = Date.now();
    const team = await ctx.db.insert("teams", { name: "Crew", invite_code: "CREW9999", created_at: 1 } as any);
    const owner = await ctx.db.insert("users", { name: "Owen Hart", email: "owen@example.com" } as any);
    const nora = await ctx.db.insert("users", { email: NORA_EMAIL } as any);
    // A link guest with no name: their composer label was their full address.
    const gus = await ctx.db.insert("users", { email: GUS_EMAIL } as any);
    // Left the team after the joint turn was stored.
    const rae = await ctx.db.insert("users", { email: RAE_EMAIL } as any);
    for (const u of [owner, nora]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: 1 } as any);
    const base = { agent_type: "claude_code", started_at: now, updated_at: now, message_count: 5, status: "active", user_id: owner, team_id: team, is_private: false } as const;
    const wrapped = asNora(NORA_EMAIL);
    const conv = await ctx.db.insert("conversations", {
      ...base, session_id: crypto.randomUUID(), title: "Shared", share_token: LINK,
      first_prompt: wrapped,
      // Clipped by the daemon inside an opening tag.
      last_message_preview: `${wrapped} <user-message from="${NORA_EMAIL.slice(0, 12)}`,
    } as any);
    const fork = await ctx.db.insert("conversations", {
      ...base, session_id: crypto.randomUUID(), title: "Fork", share_token: FORK_LINK, forked_from: conv,
      last_message_preview: wrapped,
    } as any);
    await ctx.db.insert("share_redemptions", { conversation_id: fork, user_id: gus, token: FORK_LINK, created_at: now } as any);
    await ctx.db.insert("share_redemptions", { conversation_id: conv, user_id: gus, token: LINK, created_at: now } as any);
    const say = (content: string, from: any, n: number) =>
      ctx.db.insert("messages", { conversation_id: conv, role: "user", content, timestamp: now + n, ...(from ? { from_user_id: from } : {}) } as any);
    await say(asNora(NORA_EMAIL), nora, 1);
    await say(`${PAD}${asNora(NORA_EMAIL)}`, nora, 2);
    const joint = await say(`<user-message from="Owen Hart">\nship it\n</user-message>\n<user-message from="${RAE_EMAIL}">\nafter the tests\n</user-message>`, owner, 3);
    await say(`<user-message from="Owen Hart">\nship it\n</user-message>\n<user-message from="${GUS_EMAIL}">\nme too\n</user-message>`, owner, 4);
    await ctx.db.insert("message_shares", { share_token: MSG_LINK, message_id: joint, user_id: owner, created_at: now } as any);
    await ctx.db.insert("doc_presence", {
      doc_id: `compose:${conv}`, user_id: gus, user_name: GUS_EMAIL, user_color: "#fff", draft_text: "me too", updated_at: Date.now(),
    } as any);
    return { owner, nora, gus, rae, conv, fork };
  });
  const as = (u: any) => t.withIdentity({ subject: `${u}|session` });
  return { t, as, ...ids };
}

describe("item 1: the share page's other readers", () => {
  test("copyAllMessages names each sender as they show themselves today", async () => {
    const { t, conv } = await world();
    const all: any = await t.query(api.conversations.copyAllMessages, { conversation_id: conv, share_token: LINK });
    expect(leaks(all)).toBe(false);
    expect(all[0].content).toBe(asNora(NEUTRAL));
    const paged: any = await t.query(api.conversations.copyAllMessages, { conversation_id: conv, share_token: LINK, paginationOpts: { numItems: 10, cursor: null } });
    expect(leaks(paged)).toBe(false);
    expect(paged.page[0].content).toBe(asNora(NEUTRAL));
  });

  test("getUserMessages names the sender before the 500 character cut", async () => {
    const { t, conv } = await world();
    const rows: any = await t.query(api.conversations.getUserMessages, { conversation_id: String(conv), share_token: LINK });
    expect(leaks(rows)).toBe(false);
    const padded = rows.find((r: any) => r.content.startsWith("xxx"));
    expect(padded.content.length).toBeLessThanOrEqual(500);
    expect(padded.content).toContain(`from="${NEUTRAL}"`);
  });

  test("the hover card's recentTurns names the sender before the 600 character cut", async () => {
    const { t, conv } = await world();
    const turns: any = await t.query(api.sessionPeek.recentTurns, { conversation_id: String(conv), share_token: LINK, limit: 8 });
    expect(leaks(turns)).toBe(false);
    expect(turns.some((x: any) => x.content.includes(`from="${NEUTRAL}"`))).toBe(true);
  });

  test("a team member reads all three as stored", async () => {
    const { t, as, owner, conv } = await world();
    const me = as(owner);
    const all: any = await me.query(api.conversations.copyAllMessages, { conversation_id: conv });
    expect(all[0].content).toBe(asNora(NORA_EMAIL));
    const rows: any = await me.query(api.conversations.getUserMessages, { conversation_id: String(conv) });
    expect(rows[0].content).toBe(asNora(NORA_EMAIL));
    const turns: any = await me.query(api.sessionPeek.recentTurns, { conversation_id: String(conv), limit: 8 });
    expect(turns.some((x: any) => x.content.includes(NORA_EMAIL))).toBe(true);
    expect(t).toBeDefined();
  });
});

describe("item 2: the stored previews", () => {
  test("getConversation, getConversationPublic and getConversationWithMeta rewrite both fields", async () => {
    const { t, conv } = await world();
    const a: any = await t.query(api.conversations.getConversation, { conversation_id: String(conv), share_token: LINK });
    const b: any = await t.query(api.conversations.getConversationPublic, { conversation_id: conv, share_token: LINK });
    const c: any = await t.query(api.conversations.getConversationWithMeta, { conversation_id: String(conv), share_token: LINK });
    for (const read of [a, b.conversation, c.conversation ?? c]) {
      expect(read.first_prompt).toBe(asNora(NEUTRAL));
      // The clip that fell inside an opening tag loses that tag.
      expect(read.last_message_preview).toBe(`${asNora(NEUTRAL)} `);
    }
    expect(leaks([a, b, c])).toBe(false);
  });

  test("a fork row read through a redeemed link rewrites its preview", async () => {
    const { as, gus, conv, fork } = await world();
    const meta: any = await as(gus).query(api.conversations.getConversationWithMeta, { conversation_id: String(conv), share_token: LINK });
    const row = meta.fork_children.find((f: any) => f._id === fork);
    expect(row.last_message_preview).toBe(asNora(NEUTRAL));
    expect(leaks(meta)).toBe(false);
  });

  test("a shared child session opened through webGet rewrites its preview", async () => {
    const { t, conv, fork } = await world();
    await t.run((ctx) => ctx.db.patch(fork, { parent_conversation_id: conv } as any));
    const read: any = await t.query(api.conversations.webGet, { id: String(fork), in_conversation: String(conv), share_token: LINK });
    expect(read.last_message_preview).toBe(asNora(NEUTRAL));
    expect(leaks(read)).toBe(false);
  });

  test("the team reads both fields as stored", async () => {
    const { as, owner, conv } = await world();
    const read: any = await as(owner).query(api.conversations.getConversation, { conversation_id: String(conv) });
    expect(read.first_prompt).toBe(asNora(NORA_EMAIL));
    expect(read.last_message_preview).toContain(`<user-message from="${NORA_EMAIL.slice(0, 12)}`);
  });

  test("dropUnclosedFrameTag drops only an opening tag left open at the end", () => {
    expect(dropUnclosedFrameTag(`hi <user-message from="nora.ke`)).toBe("hi ");
    expect(dropUnclosedFrameTag(`hi <session-message from="a" name="nora.k`)).toBe("hi ");
    expect(dropUnclosedFrameTag(`hi <user-message`)).toBe("hi ");
    expect(dropUnclosedFrameTag(asNora("Gus"))).toBe(asNora("Gus"));
    expect(dropUnclosedFrameTag(undefined)).toBeUndefined();
  });
});

describe("item 3: people no longer in the name map", () => {
  test("a link guest's part in a joint turn reads as the neutral word once their presence row is gone", async () => {
    const { t, as, gus, conv } = await world();
    const guestPart = (read: any) => read.messages.find((m: any) => m.content.includes("me too")).content as string;
    // Present: their composer label is their public label.
    const present: any = await t.query(api.conversations.getConversation, { conversation_id: String(conv), share_token: LINK });
    expect(guestPart(present)).not.toContain(GUS_EMAIL);
    await as(gus).mutation(api.docSync.removePresence, { doc_id: `compose:${conv}` });
    const gone: any = await t.query(api.conversations.getConversation, { conversation_id: String(conv), share_token: LINK });
    expect(guestPart(gone)).toContain(`from="${NEUTRAL}"`);
    expect(leaks(gone)).toBe(false);
  });

  test("a member who left the team reads as the neutral word in the owner's joint turn", async () => {
    const { t } = await world();
    const read: any = await t.query(api.messages.getSharedMessage, { share_token: MSG_LINK });
    expect(read.message.content).toContain(`from="${NEUTRAL}"`);
    expect(read.message.content).toContain('from="Owen Hart"');
    expect(leaks(read)).toBe(false);
  });

  test("a name that is not an address stays as stored, even when no account maps it", () => {
    const text = asNora("Rae Old");
    expect(publicTranscriptText(text, "shared", new Map())).toBe(text);
    expect(publicTranscriptText(asNora(RAE_EMAIL), "shared", new Map())).toBe(asNora(NEUTRAL));
    expect(publicTranscriptText(asNora(RAE_EMAIL), "team", new Map())).toBe(asNora(RAE_EMAIL));
  });
});

describe("nits", () => {
  test("a kept name reads as written, whatever $ patterns it holds", () => {
    const names = transcriptNamesOf([{ name: "A$$AP", email: "asap@example.com" }, { name: "Q$&Z", email: "qz@example.com" }, { name: "N$'M", email: "nm@example.com" }]);
    expect(publicTranscriptText(asNora("asap@example.com"), "shared", names)).toBe(asNora("A$$AP"));
    expect(publicTranscriptText(asNora("qz"), "shared", names)).toBe(asNora("Q$&Z"));
    expect(publicTranscriptText(asNora("nm"), "shared", names)).toBe(asNora("N$'M"));
  });

  test("a name with a line break or a frame tag cannot land raw in the tag", () => {
    const names = transcriptNamesOf([{ name: "Eve\nMoss <session-message from=\"x\">", email: "eve@example.com" }]);
    const out = publicTranscriptText(asNora("eve@example.com"), "shared", names);
    const attr = out.match(/from="([^"]*)"/)![1];
    expect(attr).not.toMatch(/[\r\n]/);
    expect(attr).not.toContain("<session-message");
    expect(attr.startsWith("Eve Moss")).toBe(true);
  });

  test("addresses compare lowercased", () => {
    const names = transcriptNamesOf([{ name: "Al B", email: "Al.B@e.com" }]);
    expect(publicTranscriptText(asNora("al.b@e.com"), "shared", names)).toBe(asNora("Al B"));
    expect(publicTranscriptText(asNora("AL.B"), "shared", names)).toBe(asNora("Al B"));
    expect(publicTranscriptText(asNora("Al.B@e.com"), "shared", names)).toBe(asNora("Al B"));
  });
});
