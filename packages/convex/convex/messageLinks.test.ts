import { beforeEach, describe, expect, setSystemTime, test, afterAll } from "bun:test";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { patchConversationVisibility } from "./lib/conversationVisibility";
import { PRIVATE_LOCK } from "./privacy";
import { turnOffMessageLinksFor } from "./messageLinks";

// The clock is held and stepped, so "made before" and "made after" are exact.
let now = Date.now();
const tick = () => setSystemTime(new Date((now += 1000)));
beforeEach(tick);
afterAll(() => setSystemTime());

async function setup() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const owner = await ctx.db.insert("users", { name: "Owner" });
    const other = await ctx.db.insert("users", { name: "Other" });
    const team = await ctx.db.insert("teams", { name: "T", created_at: now, invite_code: "x" });
    for (const u of [owner, other]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: now, visibility: "full" });
    const conv = (n: string, extra = {}) => ctx.db.insert("conversations", {
      user_id: owner, team_id: team, agent_type: "claude_code", session_id: n, started_at: now, updated_at: now, message_count: 1, is_private: false, team_visibility: "full", status: "active", ...extra,
    });
    const shared = await conv("shared");
    const hidden = await conv("hidden", { is_private: true, team_visibility: "private" });
    const msg = (c: string, content: string) => ctx.db.insert("messages", { conversation_id: c, role: "user", content, timestamp: now });
    return { owner, other, shared, hidden, m1: await msg(shared, "first"), m2: await msg(shared, "second"), h1: await msg(hidden, "kept") };
  });
  const as = (u: string) => t.withIdentity({ subject: `${u}|session` });
  const mine = as(ids.owner);
  const link = (message_id: any): Promise<string> => { tick(); return mine.mutation(api.messages.generateMessageShareLink, { message_id }); };
  const opens = async (share_token: string) => !!(await t.query(api.messages.getSharedMessage, { share_token }));
  const list = (u: any, conversation_id: any) => as(u).query(api.messageLinks.forConversation, { conversation_id });
  const visibility = (id: any, updates: any) => { tick(); return t.run(async (ctx: any) => { await patchConversationVisibility(ctx, await ctx.db.get(id), updates, ids.owner); }); };
  const turnOff = (u: any, conv: any, links?: string[]) => { tick(); return t.run((ctx: any) => turnOffMessageLinksFor(ctx, u, conv, links)); };
  return { t, ...ids, as, link, opens, list, visibility, turnOff };
}

describe("a session's message links", () => {
  test("the owner lists a session's links and the answer never holds a link's code", async () => {
    const s = await setup();
    const tokens = [await s.link(s.m1), await s.link(s.m2)];
    await s.link(s.h1);
    const rows = await s.list(s.owner, s.shared);
    expect(rows.map((r) => [r.preview, r.messages])).toEqual([["second", 1], ["first", 1]]);
    for (const token of tokens) expect(JSON.stringify(rows)).not.toContain(token);
  });

  test("another person sees none of them and can turn none off", async () => {
    const s = await setup();
    const token = await s.link(s.m1);
    const [row] = await s.list(s.owner, s.shared);
    expect(await s.list(s.other, s.shared)).toEqual([]);
    expect(await s.t.query(api.messageLinks.forConversation, { conversation_id: s.shared })).toEqual([]);
    await expect(s.turnOff(s.other, s.shared, [row._id])).rejects.toThrow("Conversation not found");
    expect(await s.opens(token)).toBe(true);
  });

  const addedOwner = (s: any) => s.t.run((ctx: any) => ctx.db.insert("session_owners", { conversation_id: s.shared, user_id: s.other, added_by: s.owner, added_at: now }));
  const owningTeam = (s: any) => s.t.run(async (ctx: any) => {
    const { team_id } = await ctx.db.get(s.shared);
    await ctx.db.insert("session_team_owners", { conversation_id: s.shared, team_id, added_by: s.owner, added_at: now });
    await ctx.db.patch(s.shared, { team_owner_team_id: team_id });
  });
  for (const [name, share] of [["an added owner", addedOwner], ["a member of the team that owns the session", owningTeam]] as const) {
    test(`a link ${name} made is listed with their name and turned off by any owner`, async () => {
      const s = await setup();
      await share(s);
      tick();
      const theirs = await s.as(s.other).mutation(api.messages.generateMessageShareLink, { message_id: s.m1 });
      await s.t.run((ctx: any) => ctx.db.insert("message_shares", { share_token: "older-theirs", message_id: s.m2, user_id: s.other, created_at: now - 1 }));
      const own = await s.link(s.m2);
      const seen = async (u: any) => (await s.list(u, s.shared)).map((r: any) => [r.preview, r.by]);
      expect(await seen(s.owner)).toEqual([["second", undefined], ["first", "Other"], ["second", "Other"]]);
      expect(await seen(s.other)).toEqual([["second", "Owner"], ["first", undefined], ["second", undefined]]);
      expect(JSON.stringify(await s.list(s.owner, s.shared))).not.toContain(theirs);
      expect(await s.turnOff(s.owner, s.shared)).toBe(3);
      expect([await s.opens(theirs), await s.opens("older-theirs"), await s.opens(own)]).toEqual([false, false, false]);
      const stored = await s.t.run((ctx: any) => ctx.db.query("message_shares").collect()) as any[];
      expect(stored.map((r) => r.revoked_by)).toEqual([s.owner, s.owner, s.owner]);
    });
  }

  test("a link of an owner who hides their email never names them by it", async () => {
    const s = await setup();
    await addedOwner(s);
    await s.t.run((ctx: any) => ctx.db.patch(s.other, { name: undefined, email: "other@example.com" }));
    tick();
    await s.as(s.other).mutation(api.messages.generateMessageShareLink, { message_id: s.m1 });
    const by = async () => (await s.list(s.owner, s.shared)).map((r) => r.by);
    expect(await by()).toEqual(["other@example.com"]);
    await s.t.run((ctx: any) => ctx.db.patch(s.other, { hide_email: true }));
    expect(await by()).toEqual(["Teammate"]);
  });

  test("turning one off leaves the other; sharing again gives a new code and the old one stays closed", async () => {
    const s = await setup();
    const [a, b] = [await s.link(s.m1), await s.link(s.m2)];
    const row = (await s.list(s.owner, s.shared)).find((r) => r.preview === "first")!;
    expect(await s.turnOff(s.owner, s.shared, [row._id])).toBe(1);
    expect([await s.opens(a), await s.opens(b)]).toEqual([false, true]);
    const again = await s.link(s.m1);
    expect(again).not.toBe(a);
    expect([await s.opens(a), await s.opens(again)]).toEqual([false, true]);
    const stored = await s.t.run((ctx: any) => ctx.db.get(row._id)) as any;
    expect([stored.revoked_by, typeof stored.revoked_at]).toEqual([s.owner, "number"]);
    const events = await s.t.run((ctx: any) => ctx.db.query("authority_events").collect()) as any[];
    expect(events.filter((e) => e.share_table === "message_shares").map((e) => e.kind)).toEqual(["share_link_minted", "share_link_minted", "share_link_revoked", "share_link_minted"]);
    expect(JSON.stringify(events)).not.toContain(a);
  });

  test("a link made before links named their session is listed and turned off with the rest", async () => {
    const s = await setup();
    await s.t.run((ctx: any) => ctx.db.insert("message_shares", { share_token: "older-link", message_id: s.m1, user_id: s.owner, created_at: now }));
    const token = await s.link(s.m2);
    expect(await s.list(s.owner, s.shared)).toHaveLength(2);
    expect(await s.turnOff(s.owner, s.shared)).toBe(2);
    expect([await s.opens("older-link"), await s.opens(token)]).toEqual([false, false]);
    expect(await s.list(s.owner, s.shared)).toEqual([]);
  });
});

describe("a session that becomes private", () => {
  test("closes its message links for a signed-out visitor, and opening it again brings none back", async () => {
    const s = await setup();
    const token = await s.link(s.m1);
    expect(await s.opens(token)).toBe(true);
    await s.visibility(s.shared, PRIVATE_LOCK);
    expect(await s.opens(token)).toBe(false);
    expect(await s.list(s.owner, s.shared)).toEqual([]);
    await s.visibility(s.shared, { is_private: false, team_visibility: "full" });
    expect(await s.opens(token)).toBe(false);
  });

  test("a link made on a session that is already private works, and saving private again keeps it", async () => {
    const s = await setup();
    await s.visibility(s.shared, PRIVATE_LOCK);
    const [a, b] = [await s.link(s.m1), await s.link(s.h1)];
    await s.visibility(s.shared, PRIVATE_LOCK);
    expect([await s.opens(a), await s.opens(b)]).toEqual([true, true]);
  });

  test("making every session private closes them too, reading no links", async () => {
    const s = await setup();
    const token = await s.link(s.m1);
    tick();
    await s.as(s.owner).mutation(api.conversations.makeAllPrivate, {});
    expect(await s.opens(token)).toBe(false);
  });
});
