import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { askCore, listForUserCore, personMayResolve } from "./sessionDecisions";
import { answerOwners, userMayRead } from "./lib/decisionAccess";
import { ESCALATE_NOTE_REQUIRED, escalateCore, handoffPartyCore, passCore, unassignCore } from "./decisionHandoff";

// Pass and escalate with a note (decisionHandoff.ts): the note is stored and
// reaches the new owner, escalation goes to the owner's manager else the
// admins, an escalated decision sorts first for them, bots never receive one,
// and unassign takes either hand-off back.

const HOST = "users_host" as any; // owns the asking session
const MGR = "users_mgr" as any; // the host's manager
const MATE = "users_mate" as any;
const ADMIN = "users_admin" as any;
const BOT = "users_bot" as any;
const TEAM = "teams_acme" as any;
const NOW = 1_800_000_000_000;

function seed(opts: { managerOfHost?: any; hosted?: boolean } = {}) {
  const tables: Record<string, any[]> = {
    users: [
      { _id: HOST, name: "Host" },
      { _id: MGR, name: "Manager" },
      { _id: MATE, name: "Mate", email: "mate@acme.dev" },
      { _id: ADMIN, name: "Admin" },
      { _id: BOT, name: "Bot", is_bot: true },
    ],
    teams: [{ _id: TEAM }],
    team_memberships: [
      { _id: "m1", user_id: HOST, team_id: TEAM, role: "admin", ...("managerOfHost" in opts ? (opts.managerOfHost ? { reports_to_user_id: opts.managerOfHost } : {}) : { reports_to_user_id: MGR }) },
      { _id: "m2", user_id: MGR, team_id: TEAM, role: "member" },
      { _id: "m3", user_id: MATE, team_id: TEAM, role: "member" },
      { _id: "m4", user_id: ADMIN, team_id: TEAM, role: "admin" },
      { _id: "m5", user_id: BOT, team_id: TEAM, role: "admin" },
    ],
    org_roles: [],
    conversations: [
      { _id: "conversations_ask", session_id: "sess-ask", user_id: HOST, owner_user_id: HOST, team_id: TEAM, message_count: 3, ...(opts.hosted ? { agent_type: "codecast" } : {}) },
    ],
    session_owners: [{ _id: "so0", conversation_id: "conversations_ask", user_id: HOST, added_by: HOST, added_at: NOW }],
    session_decisions: [],
    decision_inbox: [],
    decision_grants: [],
    decision_stacks: [],
    notifications: [],
    docs: [],
    counters: [],
    pending_messages: [],
  };
  const db = makeFakeDb(tables);
  const scheduler = { runAfter: async () => {} };
  return { ctx: { db, scheduler } as any, tables };
}

async function ask(ctx: any, question = "Keep the engine vendored?") {
  const r = await askCore(ctx, { userId: HOST }, {
    session_id: "sess-ask",
    question,
    options: [{ label: "Keep" }, { label: "Switch" }],
    category: "approach",
  });
  expect(r.error).toBeUndefined();
  return r.short_id as string;
}

const inboxOf = (tables: Record<string, any[]>, id: string) =>
  tables.decision_inbox.filter((i) => String(i.decision_id) === id && i.status === "pending").map((i) => i.user_id).sort();
const notesOf = (tables: Record<string, any[]>, type: string) => tables.notifications.filter((n) => n.type === type);

describe("pass with a note", () => {
  test("the note is stored on passed_to and reaches the new owner in their notification", async () => {
    const { ctx, tables } = seed();
    const sd = await ask(ctx);
    expect(await passCore(ctx, HOST, sd, { kind: "user", id: MATE }, "  You own the parser now.  ")).toEqual({ passed: true });
    const row = tables.session_decisions[0];
    expect(row.passed_to).toMatchObject({ kind: "user", id: MATE, by: HOST, note: "You own the parser now.", from: [HOST] });
    expect(inboxOf(tables, String(row._id))).toEqual([MATE]);
    const [n, ...more] = notesOf(tables, "decision_passed");
    expect(more).toEqual([]);
    expect(String(n.recipient_user_id)).toBe(MATE);
    expect(n.actor_user_id).toBe(HOST);
    expect(n.message).toContain("You own the parser now.");
    expect(n.link).toBe(`/decisions/${sd}`);
  });

  test("a pass to a bot is refused and changes nothing", async () => {
    const { ctx, tables } = seed();
    const sd = await ask(ctx);
    expect(await passCore(ctx, HOST, sd, { kind: "user", id: BOT }, "here")).toEqual({ error: "Pass it to a person or a role" });
    expect(tables.session_decisions[0].passed_to).toBeUndefined();
    expect(notesOf(tables, "decision_passed")).toEqual([]);
  });

  test("a hosted assistant's question stays with its owner", async () => {
    const { ctx } = seed({ hosted: true });
    const sd = await ask(ctx);
    expect(await passCore(ctx, HOST, sd, { kind: "user", id: MATE })).toEqual({ error: expect.stringContaining("Only the owner") });
    expect(await escalateCore(ctx, HOST, sd, "too big for me")).toEqual({ error: expect.stringContaining("Only the owner") });
  });
});

describe("escalate", () => {
  test("goes to the owner's manager with the note, flags the decision, and notifies them", async () => {
    const { ctx, tables } = seed();
    const sd = await ask(ctx);
    expect(await escalateCore(ctx, HOST, sd, "Costs money; your call")).toEqual({ escalated: true, to: [MGR] });
    const row = tables.session_decisions[0];
    expect(row.escalated).toMatchObject({ by: HOST, note: "Costs money; your call", to: [MGR] });
    expect(row.holder).toEqual({ kind: "user", id: MGR });
    expect(row.asked_user_ids).toEqual([MGR]);
    expect(inboxOf(tables, String(row._id))).toEqual([MGR]);
    const notes = notesOf(tables, "decision_escalated");
    expect(notes.map((n) => String(n.recipient_user_id))).toEqual([MGR]);
    expect(notes[0].message).toContain("Costs money; your call");
  });

  test("with no manager it goes to the workspace's admins, never the owner or a bot", async () => {
    const { ctx, tables } = seed({ managerOfHost: null });
    const sd = await ask(ctx);
    expect(await escalateCore(ctx, HOST, sd, "Needs an admin")).toEqual({ escalated: true, to: [ADMIN] });
    expect(inboxOf(tables, String(tables.session_decisions[0]._id))).toEqual([ADMIN]);
  });

  test("a manager who is a bot is skipped for the admins", async () => {
    const { ctx } = seed({ managerOfHost: BOT });
    const sd = await ask(ctx);
    expect(await escalateCore(ctx, HOST, sd, "Needs a person")).toEqual({ escalated: true, to: [ADMIN] });
  });

  test("the owner's manager is asked, not the caller's: a passed decision escalates from whoever holds it", async () => {
    const { ctx, tables } = seed();
    tables.team_memberships.find((m) => m.user_id === MATE).reports_to_user_id = ADMIN;
    const sd = await ask(ctx);
    await passCore(ctx, HOST, sd, { kind: "user", id: MATE });
    expect(await escalateCore(ctx, MATE, sd, "Above my pay grade")).toEqual({ escalated: true, to: [ADMIN] });
  });

  test("a note is required", async () => {
    const { ctx, tables } = seed();
    const sd = await ask(ctx);
    expect(await escalateCore(ctx, HOST, sd, "   ")).toEqual({ error: ESCALATE_NOTE_REQUIRED });
    expect(await escalateCore(ctx, HOST, sd, undefined)).toEqual({ error: ESCALATE_NOTE_REQUIRED });
    expect(tables.session_decisions[0].escalated).toBeUndefined();
  });

  test("an escalated decision sorts first in the queue of the person it went to", async () => {
    const { ctx, tables } = seed();
    const first = await ask(ctx, "Which parser?");
    const second = await ask(ctx, "Which logger?");
    await passCore(ctx, HOST, first, { kind: "user", id: MGR });
    await escalateCore(ctx, HOST, second, "Blocks the release");
    const ids = (await listForUserCore(ctx, MGR, Date.now())).map((d: any) => d.short_id);
    expect(ids).toEqual([second, first]);
    // A later pass clears the flag: the next owner was chosen on purpose.
    await passCore(ctx, MGR, second, { kind: "user", id: MATE }, "You know this one");
    expect(tables.session_decisions.find((d) => d.short_id === second).escalated).toBeUndefined();
  });
});

describe("unassign", () => {
  test("still restores a pass to the people it was asked of", async () => {
    const { ctx, tables } = seed();
    const sd = await ask(ctx);
    await passCore(ctx, HOST, sd, { kind: "user", id: MATE }, "yours");
    expect(await unassignCore(ctx, HOST, sd)).toEqual({ unassigned: true });
    const row = tables.session_decisions[0];
    expect(row.passed_to).toBeUndefined();
    expect(row.asked_user_ids).toEqual([HOST]);
    expect(inboxOf(tables, String(row._id))).toEqual([HOST]);
  });

  test("takes an escalation back and clears its flag", async () => {
    const { ctx, tables } = seed();
    const sd = await ask(ctx);
    await passCore(ctx, HOST, sd, { kind: "user", id: MATE });
    await escalateCore(ctx, MATE, sd, "up it goes");
    expect(await unassignCore(ctx, HOST, sd)).toEqual({ unassigned: true });
    const row = tables.session_decisions[0];
    expect(row.escalated).toBeUndefined();
    // Back to whom it was first asked of, not to the teammate who escalated it.
    expect(row.asked_user_ids).toEqual([HOST]);
  });
});

describe("handoff party", () => {
  test("the card's team's people, without bots, and whom Escalate reaches", async () => {
    const { ctx, tables } = seed();
    await ask(ctx);
    const row = tables.session_decisions[0];
    expect(String(row.team_id)).toBe(TEAM);
    const party = await handoffPartyCore(ctx, HOST, String(row._id));
    expect(party?.team_id).toBe(TEAM);
    expect(party?.people.map((p) => p._id).sort()).toEqual([ADMIN, HOST, MATE, MGR].sort());
    expect(party?.escalate_to).toEqual([MGR]);
  });

  test("an owner whose one manager is a role escalates to that role only while a session can hear it, as escalateCore does", async () => {
    const { ctx, tables } = seed();
    tables.teams[0].features = { org: true };
    tables.anchors = [{ _id: "anchors_ops", conversation_id: "conversations_ops", status: "active" }];
    tables.org_roles.push({ _id: "org_roles_ops", team_id: TEAM, name: "Ops lead", handle: "ops", status: "active", anchor_id: "anchors_ops" });
    tables.team_memberships.find((m) => m.user_id === HOST).managers = [{ kind: "role", role_id: "org_roles_ops" }];
    await ask(ctx);
    const id = String(tables.session_decisions[0]._id);
    expect((await handoffPartyCore(ctx, HOST, id))?.escalate_role).toEqual({ _id: "org_roles_ops", name: "Ops lead", handle: "ops" });
    // Its standing session decommissioned: escalateCore falls through to the people above, and so does the panel.
    tables.anchors[0].status = "decommissioned";
    const party = await handoffPartyCore(ctx, HOST, id);
    expect(party?.escalate_role).toBeNull();
    expect(party?.escalate_to.length).toBeGreaterThan(0);
  });

  test("a pass is judged against the card's team, the one the picker lists", async () => {
    const { ctx, tables } = seed();
    await ask(ctx);
    const OTHER = "teams_union" as any;
    tables.teams.push({ _id: OTHER });
    tables.users.push({ _id: "users_far", name: "Far" });
    tables.team_memberships.push({ _id: "m6", user_id: "users_far", team_id: OTHER, role: "member" }, { _id: "m7", user_id: HOST, team_id: OTHER, role: "member" });
    const row = tables.session_decisions[0];
    row.team_id = OTHER; // a session in Acme working Union's task: the card is Union's
    expect((await handoffPartyCore(ctx, HOST, String(row._id)))?.people.map((p) => p._id).sort()).toEqual([HOST, "users_far"].sort());
    expect(await passCore(ctx, HOST, String(row._id), { kind: "user", id: MATE })).toEqual({ error: "Mate is not on this decision's team" });
    expect(await passCore(ctx, HOST, String(row._id), { kind: "user", id: "users_far" })).toEqual({ passed: true });
  });

  test("a member of the card's team who cannot read its session reads nothing", async () => {
    const { ctx, tables } = seed();
    await ask(ctx);
    tables.conversations[0].is_private = true;
    expect(await handoffPartyCore(ctx, MATE, String(tables.session_decisions[0]._id))).toBeNull();
    expect(await handoffPartyCore(ctx, HOST, String(tables.session_decisions[0]._id))).not.toBeNull();
  });

  test("the people on the card carry an address only for a teammate who shows it, and a reader off the card's team reads none", async () => {
    const { ctx, tables } = seed();
    await ask(ctx);
    const id = String(tables.session_decisions[0]._id);
    const emailOf = async (reader: any, who: string) => (await handoffPartyCore(ctx, reader, id))?.people.find((p) => p._id === who)?.email ?? null;
    expect(await emailOf(HOST, MATE)).toBe("mate@acme.dev");
    tables.users.find((u) => u._id === MATE).hide_email = true;
    expect(await emailOf(HOST, MATE)).toBeNull();
    tables.users.find((u) => u._id === MATE).hide_email = false;
    // Someone who left the team, and the owner of another team, read no card of it.
    tables.users.push({ _id: "users_left", name: "Left" }, { _id: "users_cross", name: "Cross" });
    tables.teams.push({ _id: "teams_union" });
    tables.team_memberships.push({ _id: "m9", user_id: "users_cross", team_id: "teams_union", role: "admin" });
    expect(await handoffPartyCore(ctx, "users_left" as any, id)).toBeNull();
    expect(await handoffPartyCore(ctx, "users_cross" as any, id)).toBeNull();
  });

  test("someone outside the card's team reads nothing", async () => {
    const { ctx, tables } = seed();
    await ask(ctx);
    tables.users.push({ _id: "users_out", name: "Outsider" });
    expect(await handoffPartyCore(ctx, "users_out" as any, String(tables.session_decisions[0]._id))).toBeNull();
  });
});

// Whose Ship a card takes (lib/decisionAccess answerOwners): anyone who can read a card may take it over, but only a
// person who had it to give gives its answer weight.
describe("whose Ship a card takes after a hand-off", () => {
  const owners = (tables: Record<string, any[]>) => answerOwners(tables.session_decisions[0]).map(String).sort();
  const handOn = async (ctx: any, by: any, sd: string, to: any) => expect(await passCore(ctx, by, sd, { kind: "user", id: to })).toEqual({ passed: true });
  // The card is asked of the manager, and MATE is a teammate who can read it.
  const world = async () => {
    const s = seed();
    Object.assign(s.tables.conversations[0], { is_private: false, team_visibility: "full" });
    const sd = await ask(s.ctx);
    s.tables.session_decisions[0].asked_user_ids = [MGR];
    s.tables.session_decisions[0].holder = { kind: "user", id: MGR };
    return { ...s, sd };
  };

  test("taking over a card that ships nothing moves it to the taker, whose Ship has no weight", async () => {
    const { ctx, tables, sd } = await world();
    await handOn(ctx, MATE, sd, MATE);
    expect(tables.session_decisions[0].asked_user_ids).toEqual([MATE]);
    expect(owners(tables)).toEqual([MGR]);
    // Handing it on from there, or up, gives no more than the taker had.
    expect(await passCore(ctx, MATE, sd, { kind: "user", id: BOT })).toEqual({ error: "Pass it to a person or a role" });
    await handOn(ctx, MATE, sd, HOST);
    expect(owners(tables)).toEqual([MGR]);
  });

  test("a card that can Ship stays with its owners when a reader takes it, sends it on or up, and they can still read it", async () => {
    const { ctx, tables, sd } = await world();
    const row = () => tables.session_decisions[0];
    const queue = () => inboxOf(tables, String(row()._id)).map(String).sort();
    // Being asked is the only way the owner reads this one: the session that asked is private.
    Object.assign(row(), { options: [{ label: "Ship" }, { label: "Revise" }] });
    await handOn(ctx, MATE, sd, MATE);
    expect(row().asked_user_ids).toEqual([MGR, MATE]);
    expect(row().holder).toEqual({ kind: "user", id: MATE });
    expect(queue()).toEqual([MGR, MATE].sort());
    Object.assign(tables.conversations[0], { is_private: true, team_visibility: undefined });
    expect(await userMayRead(ctx, MGR, row())).toBe(true);
    expect(personMayResolve(row(), MGR)).toBe(true);
    // Again is no change; on to someone else, the taker leaves and the owner stays.
    expect(await passCore(ctx, MATE, sd, { kind: "user", id: MATE })).toEqual({ error: "It is already theirs" });
    await handOn(ctx, MATE, sd, HOST);
    expect(queue()).toEqual([MGR, HOST].sort());
    expect(owners(tables)).toEqual([MGR]);
    // The owner gives it away: now it leaves them.
    await handOn(ctx, MGR, sd, MATE);
    expect(row().asked_user_ids).toEqual([MATE]);
    expect(queue()).toEqual([MATE]);
  });

  test("the person it was asked of hands it on, and so does whoever they handed it to", async () => {
    const { ctx, tables, sd } = await world();
    await handOn(ctx, MGR, sd, MATE);
    expect(owners(tables)).toEqual([MGR, MATE].sort());
    await handOn(ctx, MATE, sd, HOST);
    expect(owners(tables)).toEqual([MGR, HOST].sort());
  });

  test("someone who takes it from the person it was handed to leaves that person's Ship standing", async () => {
    const { ctx, tables, sd } = await world();
    await handOn(ctx, MGR, sd, HOST);
    await handOn(ctx, MATE, sd, MATE);
    expect(owners(tables)).toEqual([MGR, HOST].sort());
  });

  test("taken back after that, it returns to the people it was first asked of alone, on any card", async () => {
    for (const options of [[{ label: "Ship" }, { label: "Revise" }], [{ label: "Keep" }, { label: "Switch" }]]) for (const last of ["pass", "escalate"] as const) {
      const { ctx, tables, sd } = await world();
      const row = () => tables.session_decisions[0];
      Object.assign(row(), { options });
      await handOn(ctx, MGR, sd, HOST);
      await handOn(ctx, MATE, sd, MATE);
      if (last === "escalate") expect(await escalateCore(ctx, MATE, sd, "Not mine")).toMatchObject({ escalated: true });
      expect(owners(tables)).toEqual([MGR, HOST].sort());
      expect(await unassignCore(ctx, MGR, sd)).toEqual({ unassigned: true });
      expect(row().asked_user_ids).toEqual([MGR]);
      expect(inboxOf(tables, String(row()._id))).toEqual([MGR]);
      expect(owners(tables)).toEqual([MGR]);
    }
  });

  test("a team admin takes over an absent colleague's card, and an escalation counts for the people above", async () => {
    const taken = await world();
    await handOn(taken.ctx, ADMIN, taken.sd, ADMIN);
    expect(owners(taken.tables)).toEqual([MGR, ADMIN].sort());
    const up = await world();
    const r: any = await escalateCore(up.ctx, MATE, up.sd, "Manager is away");
    expect(r.escalated).toBe(true);
    expect(owners(up.tables)).toEqual([MGR, ...r.to].map(String).sort());
    expect(owners(up.tables)).not.toContain(MATE);
  });

  test("a reader's escalation of a card nobody holds goes to whom the panel named, the reader's manager, whose Ship it gives no weight", async () => {
    const { ctx, tables, sd } = await world();
    Object.assign(tables.session_decisions[0], { holder: undefined, holder_key: undefined });
    tables.team_memberships.find((m) => m.user_id === MGR).reports_to_user_id = ADMIN;
    tables.team_memberships.find((m) => m.user_id === MATE).reports_to_user_id = HOST;
    // The panel names the same person before the press.
    expect((await handoffPartyCore(ctx, MATE, sd))?.escalate_to).toEqual([HOST]);
    expect(await escalateCore(ctx, MATE, sd, "Manager is away")).toMatchObject({ escalated: true, to: [HOST] });
    expect(owners(tables)).toEqual([MGR]);
    // From the person it was asked of, their manager's Ship counts.
    const own = await world();
    Object.assign(own.tables.session_decisions[0], { holder: undefined, holder_key: undefined });
    own.tables.team_memberships.find((m) => m.user_id === MGR).reports_to_user_id = ADMIN;
    expect((await handoffPartyCore(own.ctx, MGR, own.sd))?.escalate_to).toEqual([ADMIN]);
    expect(await escalateCore(own.ctx, MGR, own.sd, "Above me")).toMatchObject({ escalated: true, to: [ADMIN] });
    expect(owners(own.tables)).toEqual([ADMIN, MGR].sort());
  });

  test("a hand-off from before the mark counts when the person it was asked of made it", () => {
    const row = (by: any) => ({ user_id: HOST, asked_user_ids: [MATE], passed_to: { kind: "user", id: MATE, by, at: 1, from: [MGR] } }) as any;
    expect(answerOwners(row(MGR))).toEqual([MGR, MATE]);
    expect(answerOwners(row(MATE))).toEqual([MGR]);
  });
});
