// A transcript stores the name a cross-user send carried at send time: the
// person's name, the part of their address before the @, or the full address
// (a joint turn stores the composer's own label). A share-link viewer reads
// each person as they show themselves today, on every surface that returns the
// text, and a team member reads it as stored. Every case below runs for a
// share-link viewer (rewritten) and a team member (unchanged).
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { publicTranscriptText, transcriptNamesOf } from "./sendAttribution";

setDefaultTimeout(120_000);

const NEUTRAL = "A teammate";
const LINK = ["5f0e4a52", "6c0d", "4d1c", "8a55", "000000000002"].join("-");
const LINK_BARE = ["5f0e4a52", "6c0d", "4d1c", "8a55", "000000000003"].join("-");
const MSG_LINK = ["5f0e4a52", "6c0d", "4d1c", "8a55", "000000000004"].join("-");
const NORA_EMAIL = "nora.keen@example.com";

const asNora = (name: string) => `<user-message from="${name}">\nplease look\n</user-message>`;
const JOINT = `<user-message from="Owen Hart">\nship it\n</user-message>\n<user-message from="${NORA_EMAIL}">\nafter the tests\n</user-message>`;
const WRAPPED = `<session-message from="jx12345" name="nora.keen">\nstatus?\n</session-message>`;
const SUGGESTION = `<user-message from="Gus Lane">\ntry the other file\n</user-message>`;

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const now = Date.now();
    const team = await ctx.db.insert("teams", { name: "Crew", invite_code: "CREW5678", created_at: 1 } as any);
    const owner = await ctx.db.insert("users", { name: "Owen Hart", email: "owen@example.com" } as any);
    const member = await ctx.db.insert("users", { name: "Mia Cole", email: "mia@example.com" } as any);
    const guest = await ctx.db.insert("users", { name: "Gus Lane", email: "gus@example.com" } as any);
    const nora = await ctx.db.insert("users", { email: NORA_EMAIL } as any);
    // Sent as "kay.moss" before Kay chose a name.
    const kay = await ctx.db.insert("users", { name: "Kay Moss", email: "kay.moss@example.com" } as any);
    for (const u of [owner, member, nora, kay]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: 1 } as any);
    const base = { agent_type: "claude_code", started_at: now, updated_at: now, message_count: 5, status: "active", user_id: owner, team_id: team, is_private: false } as const;
    const conv = await ctx.db.insert("conversations", { ...base, session_id: crypto.randomUUID(), title: "Shared", share_token: LINK } as any);
    // No title: the link preview takes it from the first typed message.
    const bare = await ctx.db.insert("conversations", { ...base, session_id: crypto.randomUUID(), share_token: LINK_BARE } as any);
    await ctx.db.insert("share_redemptions", { conversation_id: conv, user_id: guest, token: LINK, created_at: now } as any);
    const say = (conversation_id: any, content: string, from?: any, n = 0) =>
      ctx.db.insert("messages", { conversation_id, role: "user", content, timestamp: now + n, ...(from ? { from_user_id: from } : {}) } as any);
    const first = await say(conv, asNora("nora.keen"), nora, 1);
    await say(conv, asNora("kay.moss"), kay, 2);
    await say(conv, JOINT, owner, 3);
    await say(conv, WRAPPED, nora, 4);
    await say(conv, SUGGESTION, guest, 5);
    const joint = (await ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv).eq("timestamp", now + 3)).first())!._id;
    await say(bare, asNora("nora.keen"), nora, 1);
    await ctx.db.insert("message_shares", { share_token: MSG_LINK, message_id: joint, user_id: owner, created_at: now } as any);
    await ctx.db.insert("pending_messages", {
      conversation_id: conv, from_user_id: nora, owner_user_id: owner, content: asNora("nora.keen"), status: "pending", created_at: now, retry_count: 0,
    } as any);
    return { owner, member, guest, nora, kay, conv, bare, first, joint };
  });
  const as = (u: any) => t.withIdentity({ subject: `${u}|session` });
  return { t, as, ...ids };
}

const texts = (messages: any[]) => messages.map((m) => m.content as string);
const leaks = (v: unknown) => /nora\.keen|kay\.moss/.test(JSON.stringify(v));

// What the stored rows read as for a share-link viewer: Nora has shown no name, Kay has one now.
const SHARED_READ = [
  asNora(NEUTRAL),
  asNora("Kay Moss"),
  JOINT.replace(NORA_EMAIL, NEUTRAL),
  WRAPPED.replace('name="nora.keen"', `name="${NEUTRAL}"`),
  SUGGESTION,
];
const STORED = [asNora("nora.keen"), asNora("kay.moss"), JOINT, WRAPPED, SUGGESTION];

describe("the transcript for a share-link viewer", () => {
  test("getConversation names each sender as they show themselves today", async () => {
    const { t, conv } = await world();
    const read: any = await t.query(api.conversations.getConversation, { conversation_id: String(conv), share_token: LINK });
    expect(texts(read.messages)).toEqual(SHARED_READ);
    expect(leaks(read)).toBe(false);
  });

  test("getConversationPublic does the same", async () => {
    const { t, conv } = await world();
    const read: any = await t.query(api.conversations.getConversationPublic, { conversation_id: conv, share_token: LINK });
    expect(texts(read.conversation.messages)).toEqual(SHARED_READ);
    expect(leaks(read)).toBe(false);
  });

  test("a page of older messages does the same, owner messages included", async () => {
    const { t, conv } = await world();
    const read: any = await t.query(api.conversations.getAllMessages, { conversation_id: conv, share_token: LINK });
    expect(texts(read.messages)).toEqual(SHARED_READ);
    expect(leaks(read)).toBe(false);
  });

  test("a sender who set a name or linked GitHub after the send is read by it", async () => {
    const { t, conv, nora } = await world();
    await t.run((ctx) => ctx.db.patch(nora, { name: "Nora Keen" } as any));
    const read: any = await t.query(api.conversations.getAllMessages, { conversation_id: conv, share_token: LINK });
    expect(texts(read.messages)[0]).toBe(asNora("Nora Keen"));
    expect(texts(read.messages)[2]).toBe(JOINT.replace(NORA_EMAIL, "Nora Keen"));
    await t.run((ctx) => ctx.db.patch(nora, { name: undefined, github_username: "nkeen" } as any));
    const linked: any = await t.query(api.conversations.getAllMessages, { conversation_id: conv, share_token: LINK });
    expect(texts(linked.messages)[3]).toBe(WRAPPED.replace('name="nora.keen"', 'name="nkeen"'));
  });

  test("a shared message reads the same, whole and in its context", async () => {
    const { t } = await world();
    const read: any = await t.query(api.messages.getSharedMessage, { share_token: MSG_LINK });
    expect(read.message.content).toBe(JOINT.replace(NORA_EMAIL, NEUTRAL));
    expect(texts(read.contextMessages)).toEqual([read.message.content]);
    expect(leaks(read)).toBe(false);
  });

  test("a message opened by id with a share token reads the same", async () => {
    const { t, joint } = await world();
    const read: any = await t.query(api.messages.webGet, { id: String(joint), share_token: LINK });
    expect(read.message.content).toBe(JOINT.replace(NORA_EMAIL, NEUTRAL));
  });

  test("the link preview of a message clips the rewritten text", async () => {
    const { t } = await world();
    const meta: any = await t.query(api.messages.getSharedMessageMeta, { share_token: MSG_LINK });
    expect(meta.description).toContain(`from="${NEUTRAL}"`);
    expect(leaks(meta)).toBe(false);
  });

  test("the unfurl title of an untitled session is clipped from the rewritten text", async () => {
    const { t, bare } = await world();
    const shared: any = await t.query(api.conversations.getSharedConversationMeta, { share_token: LINK_BARE });
    expect(shared.title).toContain(`from="${NEUTRAL}"`);
    expect(leaks(shared)).toBe(false);
    const byId: any = await t.query(api.conversations.getConversationMeta, { conversation_id: bare, share_token: LINK_BARE });
    expect(byId.title).toContain(`from="${NEUTRAL}"`);
    expect(leaks(byId)).toBe(false);
  });

  test("the queue's content reads the same, in both queue queries", async () => {
    const { as, guest, conv } = await world();
    const shown: any = await as(guest).query(api.pendingMessages.getConversationPendingMessage, { conversation_id: conv });
    expect(shown.inflight.map((m: any) => m.content)).toEqual([asNora(NEUTRAL)]);
    expect(shown.inflight.map((m: any) => m.from_name)).toEqual([NEUTRAL]);
    const cli: any = await as(guest).query(api.pendingMessages.cliQueue, { session: String(conv) });
    expect(cli.queued.map((m: any) => m.content)).toEqual([asNora(NEUTRAL)]);
    expect(leaks([shown, cli])).toBe(false);
  });
});

describe("the transcript for a team member", () => {
  test("every surface reads the text as stored", async () => {
    const { t, as, member, conv, joint, bare } = await world();
    const mia = as(member);
    const read: any = await mia.query(api.conversations.getConversation, { conversation_id: String(conv) });
    expect(texts(read.messages)).toEqual(STORED);
    const pub: any = await mia.query(api.conversations.getConversationPublic, { conversation_id: conv });
    expect(texts(pub.conversation.messages)).toEqual(STORED);
    const page: any = await mia.query(api.conversations.getAllMessages, { conversation_id: conv });
    expect(texts(page.messages)).toEqual(STORED);
    const one: any = await mia.query(api.messages.webGet, { id: String(joint) });
    expect(one.message.content).toBe(JOINT);
    const meta: any = await mia.query(api.conversations.getConversationMeta, { conversation_id: bare });
    expect(meta.title).toContain('from="nora.keen"');
    const queue: any = await mia.query(api.pendingMessages.getConversationPendingMessage, { conversation_id: conv });
    expect(queue.inflight.map((m: any) => m.content)).toEqual([asNora("nora.keen")]);
    const cli: any = await mia.query(api.pendingMessages.cliQueue, { session: String(conv) });
    expect(cli.queued.map((m: any) => m.content)).toEqual([asNora("nora.keen")]);
    // The stored rows never change.
    const rows = await t.run((ctx) => ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv)).collect());
    expect(texts(rows)).toEqual(STORED);
  });

  test("the owner reads the text as stored", async () => {
    const { as, owner, conv } = await world();
    const read: any = await as(owner).query(api.conversations.getAllMessages, { conversation_id: conv });
    expect(texts(read.messages)).toEqual(STORED);
  });
});

describe("the rewrite itself", () => {
  const people = transcriptNamesOf([{ email: NORA_EMAIL }, { name: "Kay Moss", email: "kay.moss@example.com" }]);

  test("only a sender name that is a person's address or its local part changes", () => {
    const text = `<user-message from="Gus Lane">\nnora.keen asked ${NORA_EMAIL} and said from="nora.keen"\n</user-message>`;
    expect(publicTranscriptText(text, "shared", people)).toBe(text);
    expect(publicTranscriptText(`<session-message from="nora.keen">\nhi\n</session-message>`, "shared", people)).toContain('from="nora.keen"');
  });

  test("two people who share a local part read as the neutral word", () => {
    const both = transcriptNamesOf([{ name: "Ann One", email: "ann@a.example" }, { name: "Ann Two", email: "ann@b.example" }]);
    expect(publicTranscriptText(asNora("ann"), "shared", both)).toBe(asNora(NEUTRAL));
    expect(publicTranscriptText(asNora("ann@a.example"), "shared", both)).toBe(asNora("Ann One"));
  });

  test("the team and the owner get the text back untouched", () => {
    for (const level of ["team", "owner"] as const) expect(publicTranscriptText(asNora("nora.keen"), level, people)).toBe(asNora("nora.keen"));
  });
});

describe("the unfurl of a shared message", () => {
  async function unfurlOf(owner: Record<string, unknown>) {
    const t = convexTest(schema, allModules);
    await t.run(async (ctx) => {
      const now = Date.now();
      const user = await ctx.db.insert("users", owner as any);
      const conv = await ctx.db.insert("conversations", {
        agent_type: "claude_code", started_at: now, updated_at: now, message_count: 1, status: "active",
        user_id: user, session_id: crypto.randomUUID(), title: "Mine", is_private: true,
      } as any);
      const msg = await ctx.db.insert("messages", { conversation_id: conv, role: "user", content: "", timestamp: now } as any);
      await ctx.db.insert("message_shares", { share_token: MSG_LINK, message_id: msg, user_id: user, created_at: now } as any);
    });
    return await t.query(api.messages.getSharedMessageMeta, { share_token: MSG_LINK }) as any;
  }

  test("trims the name it shows the author by, and names nobody by an address", async () => {
    const named = await unfurlOf({ name: "  Dana Reyes  ", email: "dana.reyes@example.com" });
    expect(named.author).toBe("Dana Reyes");
    expect(named.description).toBe("Shared prompt from Dana Reyes");
    const blank = await unfurlOf({ name: "   ", email: NORA_EMAIL });
    expect(blank.author).toBeNull();
    expect(blank.description).toBe("Shared prompt");
    expect(leaks(blank)).toBe(false);
  });
});
