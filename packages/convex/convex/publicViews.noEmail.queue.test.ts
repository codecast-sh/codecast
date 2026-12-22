// The share-link paths that name a person from a teammate's side of a
// session: composer presence, the queue of messages waiting to be sent, and
// the transcript text of a message a teammate sent into someone's session.
// Each runs for a nameless sender (an address and nothing else) as a
// share-link viewer, who sees the neutral word and no part of the address,
// and as a team member, who sees what the team has always seen.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { makeFakeDb } from "./testDb";
import { getPresence } from "./docSync";
import { attachSenderIdentities } from "./lib/conversationBasics";
import { publicName } from "./lib/displayNames";
import { publicPersonLabel } from "./lib/personLabel";

setDefaultTimeout(120_000);

const EMAIL = "nora.keen@example.com";
const LOCAL = "nora.keen";
const NEUTRAL = "A teammate";
const LINK = ["5f0e4a52", "6c0d", "4d1c", "8a55", "000000000001"].join("-");

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const now = Date.now();
    const team = await ctx.db.insert("teams", { name: "Crew", invite_code: "CREW1234", created_at: 1 } as any);
    const owner = await ctx.db.insert("users", { name: "Owen Hart", email: "owen@example.com" } as any);
    const member = await ctx.db.insert("users", { name: "Mia Cole", email: "mia@example.com" } as any);
    const guest = await ctx.db.insert("users", { name: "Gus Lane", email: "gus@example.com" } as any);
    // No display name and no GitHub username: only an address to go by.
    const nora = await ctx.db.insert("users", { email: EMAIL } as any);
    for (const u of [owner, member, nora]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: 1 } as any);
    const conv = await ctx.db.insert("conversations", {
      agent_type: "claude_code", started_at: now, updated_at: now, message_count: 1, status: "active",
      user_id: owner, team_id: team, session_id: crypto.randomUUID(), title: "Shared", is_private: false, share_token: LINK,
    } as any);
    await ctx.db.insert("share_redemptions", { conversation_id: conv, user_id: guest, token: LINK, created_at: now } as any);
    await ctx.db.insert("pending_messages", {
      conversation_id: conv, from_user_id: nora, owner_user_id: owner, content: "queued note", status: "pending", created_at: now, retry_count: 0,
    } as any);
    return { owner, member, guest, nora, conv, team };
  });
  const as = (u: any) => t.withIdentity({ subject: `${u}|session` });
  return { t, as, ...ids };
}

describe("the pending-message queue", () => {
  test("a share-link viewer reads a nameless sender as the neutral word", async () => {
    const { as, guest, conv } = await world();
    const shown: any = await as(guest).query(api.pendingMessages.getConversationPendingMessage, { conversation_id: conv });
    expect(shown.inflight.map((m: any) => m.from_name)).toEqual([NEUTRAL]);
    expect(JSON.stringify(shown)).not.toContain(LOCAL);
    expect(JSON.stringify(shown)).not.toContain(EMAIL);
  });

  test("a team member still reads the name the team knows", async () => {
    const { as, member, conv } = await world();
    const shown: any = await as(member).query(api.pendingMessages.getConversationPendingMessage, { conversation_id: conv });
    expect(shown.inflight.map((m: any) => m.from_name)).toEqual([LOCAL]);
  });

  test("the CLI queue names senders the same way for each reader", async () => {
    const { as, guest, member, conv } = await world();
    const session = String(conv);
    const forGuest: any = await as(guest).query(api.pendingMessages.cliQueue, { session });
    expect(forGuest.queued.map((m: any) => m.from_name)).toEqual([NEUTRAL]);
    expect(JSON.stringify(forGuest)).not.toContain(LOCAL);
    const forMember: any = await as(member).query(api.pendingMessages.cliQueue, { session });
    expect(forMember.queued.map((m: any) => m.from_name)).toEqual([LOCAL]);
  });

  test("a team member reads a GitHub username before the address, as before", async () => {
    const { t, as, guest, member, nora, conv } = await world();
    await t.run((ctx) => ctx.db.patch(nora, { github_username: "nkeen" } as any));
    const shown: any = await as(member).query(api.pendingMessages.getConversationPendingMessage, { conversation_id: conv });
    expect(shown.inflight.map((m: any) => m.from_name)).toEqual(["nkeen"]);
    const forGuest: any = await as(guest).query(api.pendingMessages.cliQueue, { session: String(conv) });
    expect(forGuest.queued.map((m: any) => m.from_name)).toEqual(["nkeen"]);
  });
});

describe("a teammate's send in the transcript", () => {
  const OWNER = "user-owner" as any;
  const CONV = { _id: "conv-1" as any, user_id: OWNER };
  const NORA = "user-nora" as any;
  const db = makeFakeDb({ users: [{ _id: OWNER, name: "Owen Hart" }, { _id: NORA, email: EMAIL }] });
  // What a cross-user send is stored as: the wrapper carries the team's name for the sender.
  const stored = `<user-message from="${LOCAL}">\nhello there\n</user-message>`;
  const turn = { role: "user", from_user_id: NORA, content: stored } as any;

  test("a share-link viewer reads the wrapper with the neutral name", async () => {
    const [m] = await attachSenderIdentities({ db } as any, CONV, [turn], "shared");
    expect((m as any).content).toBe(`<user-message from="${NEUTRAL}">\nhello there\n</user-message>`);
    expect(JSON.stringify(m)).not.toContain(LOCAL);
    expect(turn.content).toBe(stored);
  });

  test("a team member and the owner read it as written", async () => {
    for (const access of ["team", "owner"] as const) {
      const [m] = await attachSenderIdentities({ db } as any, CONV, [turn], access);
      expect((m as any).content).toBe(stored);
    }
  });

  test("a sender who chose a name keeps it in the wrapper", async () => {
    const named = makeFakeDb({ users: [{ _id: NORA, name: "Nora Keen", email: EMAIL }] });
    const own = { ...turn, content: `<user-message from="Nora Keen">\nhi\n</user-message>` };
    const [m] = await attachSenderIdentities({ db: named } as any, CONV, [own], "shared");
    expect((m as any).content).toBe(own.content);
  });
});

describe("composer presence", () => {
  const OWNER = "u_owner";
  const GUEST = "u_guest";
  const MEMBER = "u_member";
  const NORA = "u_nora";
  const TEAM = "t_team";
  const CONV = "conv_linked";
  function tables(): Record<string, any[]> {
    return {
      users: [{ _id: OWNER, name: "Owner" }, { _id: GUEST, name: "Guest" }, { _id: MEMBER, name: "Member" }, { _id: NORA, email: EMAIL }],
      teams: [{ _id: TEAM, name: "Team" }],
      team_memberships: [
        { _id: "m1", user_id: OWNER, team_id: TEAM, role: "admin" },
        { _id: "m2", user_id: MEMBER, team_id: TEAM, role: "member" },
        { _id: "m3", user_id: NORA, team_id: TEAM, role: "member" },
      ],
      conversations: [{ _id: CONV, user_id: OWNER, team_id: TEAM, is_private: false, share_token: "tok" }],
      share_redemptions: [{ _id: "r1", conversation_id: CONV, user_id: GUEST, token: "tok" }],
      // Stored the way presenceIdentity writes it: the address stands in for a missing name.
      doc_presence: [{ _id: "p1", doc_id: `compose:${CONV}`, user_id: NORA, user_name: EMAIL, user_color: "#fff", draft_text: "hi", updated_at: Date.now() }],
    };
  }
  const read = (user: string, doc_id: string) => (getPresence as any)._handler({
    auth: { async getUserIdentity() { return { subject: `${user}|session` }; } },
    db: makeFakeDb(tables()),
  }, { doc_id });

  test("a share-link redeemer sees the neutral name, not the address", async () => {
    const rows = await read(GUEST, `compose:${CONV}`);
    expect(rows.map((r: any) => r.user_name)).toEqual([NEUTRAL]);
    expect(JSON.stringify(rows)).not.toContain("nora.keen");
  });

  test("the same goes for a comment thread's presence", async () => {
    const t = tables();
    t.doc_presence[0].doc_id = `comment:${CONV}:m1`;
    const rows = await (getPresence as any)._handler({
      auth: { async getUserIdentity() { return { subject: `${GUEST}|session` }; } },
      db: makeFakeDb(t),
    }, { doc_id: `comment:${CONV}:m1` });
    expect(rows.map((r: any) => r.user_name)).toEqual([NEUTRAL]);
  });

  test("a team member still sees the stored name", async () => {
    const rows = await read(MEMBER, `compose:${CONV}`);
    expect(rows.map((r: any) => r.user_name)).toEqual([EMAIL]);
  });
});

describe("naming rules", () => {
  test("displayNames.publicName trims like the other copies", () => {
    for (const u of [{ name: "  " }, { name: " Dana " }, { name: "", github_username: "dana" }, { email: EMAIL }, null]) {
      expect(publicName(u as any) ?? NEUTRAL).toBe(publicPersonLabel(u as any));
    }
  });
});
