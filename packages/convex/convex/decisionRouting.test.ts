// Sharing decisions out by area (decisionRouting.ts, decisionShareOut.ts,
// decisionAreas.ts), driven through askCore and the cores against the fake
// db: the pool a decision's project picks, the fewest-open rotation and its
// tie-break, the members skipped (away, not taking decisions, bots), the
// chain every other ask keeps, the admins' areas card, and Share out's
// preview matching what it applies.
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { askCore, finalizeAnswer, handUpLapsedCore, rehearSilentCore, reroutePendingDecisionsForConversation, rerouteAreaGivenDecisionsCore, LEAD_ACT_DEADLINE_MS } from "./sessionDecisions";
import { escalateCore, passCore } from "./decisionHandoff";
import { readVerdictCore, registerReadersCore } from "./decisionReaders";
import { shareOutCore, shareOutPreviewCore } from "./decisionShareOut";
import { AREAS_RECHECK_MS, askForAreas, parseDaysArg, setWorkingDaysCore } from "./decisionAreas";
import { workspaceFallbackCardsCore } from "./decisionFallbackAudit";
import { AREAS_CARD_QUESTION } from "@codecast/shared/contracts/decisionAreas";

const HOST = "users_host" as any; // admin, covers nothing; the chain's person for agent-run sessions
const SAM = "users_sam" as any;
const JAS = "users_jas" as any;
const KIM = "users_kim" as any;
const BOT = "users_bot" as any;
const TEAM = "teams_acme" as any;
const NOW = 1_800_000_000_000;
const DEALS = "projects_deals";
const DESK = "projects_desk";
const LOOSE = "projects_loose";

type Seed = { memberships?: any[]; users?: any[]; conversations?: any[]; team?: any; extra?: Record<string, any[]> };

function seed(o: Seed = {}) {
  const member = (id: string, user: string, role: "admin" | "member", focus?: string[], more: any = {}) =>
    ({ _id: id, user_id: user, team_id: TEAM, role, joined_at: NOW, ...(focus ? { focus_project_ids: focus } : {}), ...more });
  const tables: Record<string, any[]> = {
    users: o.users ?? [
      { _id: HOST, name: "Host" },
      { _id: SAM, name: "Samvit" },
      { _id: JAS, name: "Jason" },
      { _id: KIM, name: "Kim" },
      { _id: BOT, name: "Mr Bot", is_bot: true },
    ],
    teams: [{ _id: TEAM, name: "Acme", decision_areas: { set_at: NOW - 1 }, ...o.team }],
    team_memberships: o.memberships ?? [
      member("m_host", HOST, "admin"),
      member("m_sam", SAM, "member", [DEALS]),
      member("m_jas", JAS, "member", [DEALS]),
      member("m_kim", KIM, "member", [DESK]),
      member("m_bot", BOT, "member", [DEALS, DESK]),
    ],
    projects: [
      { _id: DEALS, title: "Deal flow", workspace: `team:${TEAM}`, team_id: TEAM, status: "active", user_id: HOST },
      { _id: DESK, title: "Desk", workspace: `team:${TEAM}`, team_id: TEAM, status: "active", user_id: HOST },
      { _id: LOOSE, title: "Loose ends", workspace: `team:${TEAM}`, team_id: TEAM, status: "active", user_id: HOST },
    ],
    org_roles: [{
      _id: "org_roles_desk", short_id: "or-1", scope_type: "team", team_id: TEAM, host_user_id: HOST, name: "Desk lead", handle: "desk",
      scope: { project_ids: [DESK], plan_ids: [] }, reports_to: { kind: "user", user_id: HOST }, status: "active", created_by: HOST, created_at: NOW, updated_at: NOW,
    }],
    conversations: o.conversations ?? [
      // Agent-run sessions no person owns: the questions area sharing is for.
      { _id: "conversations_ask", session_id: "sess-ask", user_id: BOT, team_id: TEAM, message_count: 1 },
      { _id: "conversations_private", session_id: "sess-private", user_id: BOT, team_id: TEAM, is_private: true, message_count: 1 },
      { _id: "conversations_desk", session_id: "sess-desk", user_id: BOT, team_id: TEAM, message_count: 1, active_task_id: "tasks_desk" },
      { _id: "conversations_mine", session_id: "sess-mine", user_id: HOST, owner_user_id: HOST, team_id: TEAM, message_count: 1 },
      { _id: "conversations_role", session_id: "sess-role", user_id: HOST, team_id: TEAM, message_count: 1, standing_role_id: undefined, org_role_id: "org_roles_desk" },
    ],
    session_owners: [],
    tasks: [
      { _id: "tasks_deals", short_id: "ct-1", user_id: HOST, team_id: TEAM, workspace: `team:${TEAM}`, title: "Close Northgate", status: "open", project_id: DEALS, task_type: "task", priority: "medium" },
      { _id: "tasks_desk", short_id: "ct-2", user_id: HOST, team_id: TEAM, workspace: `team:${TEAM}`, title: "Desk rota", status: "open", project_id: DESK, task_type: "task", priority: "medium" },
      { _id: "tasks_loose", short_id: "ct-3", user_id: HOST, team_id: TEAM, workspace: `team:${TEAM}`, title: "Odd job", status: "open", project_id: LOOSE, task_type: "task", priority: "medium" },
    ],
    session_decisions: [],
    decision_inbox: [],
    decision_grants: [],
    decision_stacks: [],
    notifications: [],
    entity_subscriptions: [],
    anchors: [],
    docs: [],
    counters: [],
    pending_messages: [],
    ...o.extra,
  };
  const db = makeFakeDb(tables);
  const scheduled: { ms: number; args: any }[] = [];
  const scheduler = { runAfter: async (ms: number, _fn: unknown, args: any) => { scheduled.push({ ms, args }); } };
  return { ctx: { db, scheduler } as any, tables, scheduled };
}

const options = [{ label: "Yes" }, { label: "No" }];
let n = 0;
async function ask(ctx: any, over: Record<string, any> = {}) {
  const session = over.session_id ?? "sess-ask";
  const runner = (await ctx.db.query("conversations").collect()).find((c: any) => c.session_id === session)?.user_id;
  const r = await askCore(ctx, { userId: runner }, { session_id: "sess-ask", question: `Question ${++n}?`, options, context_md: "Why.", category: "approach", ...over });
  expect(r.error).toBeUndefined();
  return r;
}
const row = (tables: any, id: string) => tables.session_decisions.find((d: any) => String(d._id) === String(id));
const askedOf = (tables: any, id: string) => row(tables, id).asked_user_ids.map(String);

describe("ask time: the project picks its members", () => {
  test("a task's project goes to its pool, fewest open first, rotating", async () => {
    const { ctx, tables } = seed();
    const first = await ask(ctx, { task: "ct-1" });
    const second = await ask(ctx, { task: "ct-1" });
    const third = await ask(ctx, { task: "ct-1" });
    const owners = [first, second, third].map((r) => askedOf(tables, r.id)[0]);
    expect(new Set(owners.slice(0, 2))).toEqual(new Set([SAM, JAS]));
    expect([SAM, JAS]).toContain(owners[2]);
    expect(row(tables, first.id).holder).toEqual({ kind: "user", id: owners[0] });
    // One each before anyone gets a second.
    expect(owners[0]).not.toBe(owners[1]);
  });

  test("the load is the queue: the one with more waiting on them waits", async () => {
    const { ctx, tables } = seed({ extra: { decision_inbox: [
      { _id: "decision_inbox_q", decision_id: "session_decisions_x", user_id: SAM, status: "pending", created_at: NOW - 10 },
    ] } });
    const r = await ask(ctx, { task: "ct-1" });
    expect(askedOf(tables, r.id)).toEqual([JAS]);
  });

  test("a tie goes to whoever was given one longest ago, open or handled, and nothing is written for it", async () => {
    const { ctx, tables } = seed({ extra: { decision_inbox: [
      { _id: "decision_inbox_s", decision_id: "session_decisions_x", user_id: SAM, status: "done", created_at: NOW - 1_000, status_at: NOW - 900 },
      { _id: "decision_inbox_j", decision_id: "session_decisions_y", user_id: JAS, status: "done", created_at: NOW - 5_000, status_at: NOW - 10 },
    ] } });
    const memberships = JSON.stringify(tables.team_memberships);
    const r = await ask(ctx, { task: "ct-1" });
    expect(askedOf(tables, r.id)).toEqual([JAS]);
    expect(JSON.stringify(tables.team_memberships)).toBe(memberships);
  });

  test("away members, members taking no decisions, and bots are skipped", async () => {
    const { ctx, tables } = seed();
    tables.users.find((u: any) => u._id === SAM).status = "away";
    for (let i = 0; i < 3; i++) {
      const r = await ask(ctx, { task: "ct-1" });
      expect(askedOf(tables, r.id)).toEqual([JAS]);
    }
    tables.team_memberships.find((m: any) => m._id === "m_jas").takes_decisions = false;
    const none = await ask(ctx, { task: "ct-1" });
    // Nobody left but the bot: the chain's people (with no person owning the session, its admins), never the bot.
    expect(askedOf(tables, none.id)).toEqual([HOST]);
  });

  test("the session's work, when there is no task", async () => {
    const { ctx, tables } = seed();
    const bySession = await ask(ctx, { session_id: "sess-desk" });
    expect(askedOf(tables, bySession.id)).toEqual([KIM]);
  });

  test("a person's own session asks that person, whoever covers its project", async () => {
    const { ctx, tables } = seed();
    for (const task of [undefined, "ct-1", "ct-3"]) {
      const r = await ask(ctx, { session_id: "sess-mine", ...(task ? { task } : {}) });
      expect(askedOf(tables, r.id)).toEqual([HOST]);
    }
    expect(tables.notifications.filter((x: any) => x.type === "decision_assigned")).toEqual([]);
  });

  test("a person's own session is shared out while they are away or take no decisions", async () => {
    const { ctx, tables } = seed();
    tables.users.find((u: any) => u._id === HOST).status = "away";
    expect(askedOf(tables, (await ask(ctx, { session_id: "sess-mine", task: "ct-1" })).id)).toEqual([JAS]);
    delete tables.users.find((u: any) => u._id === HOST).status;
    tables.team_memberships.find((m: any) => m._id === "m_host").takes_decisions = false;
    expect(askedOf(tables, (await ask(ctx, { session_id: "sess-mine", task: "ct-1" })).id)).toEqual([SAM]);
  });

  test("a session under a role follows the org chart, never an area", async () => {
    const { ctx, tables } = seed();
    // The Desk lead reports to HOST; Kim covers Desk and Deals is Sam's and Jas's.
    for (const task of [undefined, "ct-1", "ct-2"]) {
      const r = await ask(ctx, { session_id: "sess-role", ...(task ? { task } : {}) });
      expect(askedOf(tables, r.id)).toEqual([HOST]);
    }
    expect(tables.notifications.filter((x: any) => x.type === "decision_assigned")).toEqual([]);
  });

  test("a lead that reports to a person asks that person, never an area, on ask and on reroute", async () => {
    const { ctx, tables } = seed();
    // The Desk lead's own seat: it reports to HOST, so its ladder is empty.
    tables.conversations.push({ _id: "conversations_seat", session_id: "sess-seat", user_id: HOST, team_id: TEAM, message_count: 1, standing_role_id: "org_roles_desk" });
    const r = await ask(ctx, { session_id: "sess-seat", task: "ct-2" });
    expect(row(tables, r.id).hops).toEqual([]);
    expect(askedOf(tables, r.id)).toContain(HOST);
    expect(askedOf(tables, r.id)).not.toContain(KIM);
    await reroutePendingDecisionsForConversation(ctx, "conversations_seat" as any, NOW);
    expect(askedOf(tables, r.id)).toContain(HOST);
    expect(askedOf(tables, r.id)).not.toContain(KIM);
    expect(tables.notifications.filter((x: any) => x.type === "decision_assigned")).toEqual([]);
  });

  test("the repair moves an open decision areas gave away back onto the org chart or its own person, and nothing else", async () => {
    const { ctx, tables } = seed();
    const pending = (id: string, conversation: string, session: string, asked: any[], over: any = {}) => ({
      _id: id, short_id: id, conversation_id: conversation, session_id: session, user_id: HOST, question: id, options, status: "pending", category: "approach",
      holder: { kind: "user", id: asked[0] }, holder_key: `user:${asked[0]}`, asked_user_ids: asked, task_id: "tasks_desk", team_id: TEAM, created_at: NOW - 100, hops: [], ...over,
    });
    tables.session_decisions.push(
      // Asked from a session under the Desk lead, given to Kim by her area before this change.
      pending("sd-misrouted", "conversations_role", "sess-role", [KIM]),
      // Already where the org chart puts it.
      pending("sd-right", "conversations_role", "sess-role", [HOST]),
      // Off the chart: an area owner is the right answer there.
      pending("sd-offchart", "conversations_ask", "sess-ask", [SAM], { task_id: "tasks_deals" }),
      // A person passed it to Kim: it stays with her.
      pending("sd-passed", "conversations_role", "sess-role", [KIM], { passed_to: { kind: "user", id: KIM } }),
      // Asked in HOST's own session, given to Samvit by his area before this change.
      pending("sd-mine", "conversations_mine", "sess-mine", [SAM], { task_id: "tasks_deals" }),
    );
    const dry = await rerouteAreaGivenDecisionsCore(ctx, true, NOW);
    expect(dry.moved.sort()).toEqual(["sd-mine", "sd-misrouted"]);
    expect(askedOf(tables, "sd-misrouted")).toEqual([KIM]);
    const run = await rerouteAreaGivenDecisionsCore(ctx, false, NOW);
    expect(run.moved.sort()).toEqual(["sd-mine", "sd-misrouted"]);
    expect(askedOf(tables, "sd-misrouted")).toEqual([HOST]);
    expect(askedOf(tables, "sd-mine")).toEqual([HOST]);
    expect(row(tables, "sd-misrouted").holder).toEqual({ kind: "user", id: HOST });
    for (const [id, who] of [["sd-right", HOST], ["sd-offchart", SAM], ["sd-passed", KIM]]) expect(askedOf(tables, id)).toEqual([who]);
    expect((await rerouteAreaGivenDecisionsCore(ctx, true, NOW)).moved).toEqual([]);
  });

  test("the area owner is told, once, and the asker never", async () => {
    const { ctx, tables } = seed();
    const r = await ask(ctx, { task: "ct-1" });
    const notes = tables.notifications.filter((x: any) => x.type === "decision_assigned");
    expect(notes.map((x: any) => String(x.recipient_user_id))).toEqual([JAS]);
    expect(notes[0].link).toBe(`/decisions/${r.short_id}`);
    // It names the area it came through, so the person knows why it is theirs.
    expect(notes[0].message).toContain(", in Deal flow, one of your areas");
  });

  test("the owner's area-decisions switch silences the notice, not the decision", async () => {
    const { ctx, tables } = seed();
    const jas = tables.users.find((u: any) => u._id === JAS);
    jas.notification_preferences = { decision: true, decision_areas: false };
    const r = await ask(ctx, { task: "ct-1" });
    expect(askedOf(tables, r.id)).toEqual([JAS]);
    expect(tables.notifications.filter((x: any) => x.type === "decision_assigned")).toEqual([]);
  });

  test("a re-ask keeps its owner", async () => {
    const { ctx, tables } = seed();
    const first = await ask(ctx, { task: "ct-1", question: "Same?" });
    const owner = askedOf(tables, first.id)[0];
    const again = await askCore(ctx, { userId: BOT }, { session_id: "sess-ask", question: "Same?", options, category: "approach", task: "ct-1" });
    expect(again.updated).toBe(true);
    expect(askedOf(tables, first.id)).toEqual([owner]);
  });
});

describe("an ownership change", () => {
  test("keeps a decision with its area owner", async () => {
    const { ctx, tables } = seed();
    const r = await ask(ctx, { task: "ct-1" });
    expect(askedOf(tables, r.id)).toEqual([JAS]);
    // Jason is busier now; a fresh pick would be Samvit.
    tables.decision_inbox.push({ _id: "decision_inbox_busy", decision_id: "session_decisions_x", user_id: JAS, status: "pending", created_at: NOW });
    await reroutePendingDecisionsForConversation(ctx, "conversations_ask" as any, NOW);
    expect(askedOf(tables, r.id)).toEqual([JAS]);
    expect(row(tables, r.id).holder).toEqual({ kind: "user", id: JAS });
  });

  test("a person who takes the session over takes its shared-out question", async () => {
    const { ctx, tables } = seed();
    const r = await ask(ctx, { task: "ct-1" });
    expect(askedOf(tables, r.id)).toEqual([JAS]);
    tables.session_owners.push({ _id: "so_new", conversation_id: "conversations_ask", user_id: KIM, added_by: HOST, added_at: NOW });
    await reroutePendingDecisionsForConversation(ctx, "conversations_ask" as any, NOW);
    expect(askedOf(tables, r.id)).toEqual([KIM]);
  });

  test("a decision rerouted to a new area owner is told under their area switch, never the Decisions one", async () => {
    for (const [prefs, notices] of [[undefined, ["decision_assigned"]], [{ decision: true, decision_areas: false }, []]] as const) {
      const { ctx, tables } = seed();
      const r = await ask(ctx, { task: "ct-3" });
      expect(askedOf(tables, r.id)).toEqual([HOST]);
      tables.team_memberships.find((m: any) => m.user_id === KIM).focus_project_ids = [DESK, LOOSE];
      tables.users.find((u: any) => u._id === KIM).notification_preferences = prefs;
      tables.users.find((u: any) => u._id === KIM).push_token = "tok";
      tables.push_outbox = [];
      await reroutePendingDecisionsForConversation(ctx, "conversations_ask" as any, NOW);
      expect(askedOf(tables, r.id)).toEqual([KIM]);
      const toKim = (rows: any[]) => rows.filter((x: any) => String(x.recipient_user_id ?? x.user_id) === KIM).map((x: any) => x.type);
      expect(toKim(tables.notifications)).toEqual([...notices]);
      expect(toKim(tables.push_outbox).filter((t: string) => t !== "decision_assigned")).toEqual([]);
    }
  });

  test("a re-ask that reaches a new area owner is told under their area switch, read first or not", async () => {
    const readers = [1, 2].flatMap((v) => ["cold", "record"].map((a) => ({ _id: `conversations_${a}${v}`, session_id: `sess-${a}${v}`, user_id: HOST, message_count: 1, parent_conversation_id: "conversations_ask" })));
    const passRead = async (ctx: any, id: string, v: number) => {
      await registerReadersCore(ctx, { userId: BOT }, { decision_id: id, session_id: "sess-ask", version: v, readers: [{ angle: "cold", session: `sess-cold${v}` }, { angle: "record", session: `sess-record${v}` }] });
      for (const a of ["cold", "record"]) await readVerdictCore(ctx, { userId: HOST }, { decision_id: id, session_id: `sess-${a}${v}`, verdict: "pass", findings: "" });
    };
    for (const checked of [false, true]) {
      for (const [prefs, notices] of [[undefined, ["decision_assigned"]], [{ decision: true, decision_areas: false }, []]] as const) {
        const { ctx, tables } = seed({ extra: { pending_messages: [] } });
        tables.conversations.push(...readers.map((c) => ({ ...c })));
        const read = checked ? { check: true, report_slug: "PageSlug01" } : {};
        const first = await ask(ctx, { task: "ct-3", question: "Same?", ...read });
        if (checked) await passRead(ctx, first.id, 1);
        expect(askedOf(tables, first.id)).toEqual([HOST]);
        tables.team_memberships.find((m: any) => m.user_id === KIM).focus_project_ids = [DESK, LOOSE];
        tables.users.find((u: any) => u._id === KIM).notification_preferences = prefs;
        await askCore(ctx, { userId: BOT }, { session_id: "sess-ask", question: "Same?", options, context_md: "Why.", category: "approach", task: "ct-3", ...read });
        if (checked) await passRead(ctx, first.id, 2);
        expect(askedOf(tables, first.id)).toEqual([KIM]);
        expect(tables.notifications.filter((x: any) => String(x.recipient_user_id) === KIM).map((x: any) => x.type)).toEqual([...notices]);
      }
    }
  });

  test("a decision nobody covers still follows the session's new owner", async () => {
    const { ctx, tables } = seed();
    const r = await ask(ctx, { task: "ct-3" });
    tables.session_owners.push({ _id: "so_new", conversation_id: "conversations_ask", user_id: SAM, added_by: HOST, added_at: NOW });
    await reroutePendingDecisionsForConversation(ctx, "conversations_ask" as any, NOW);
    expect(askedOf(tables, r.id)).toEqual([SAM]);
  });
});

describe("ask time: what keeps today's rules", () => {
  test("no member covers the project: the chain's people", async () => {
    const { ctx, tables } = seed();
    const r = await ask(ctx, { task: "ct-3" });
    expect(askedOf(tables, r.id)).toEqual([HOST]);
    expect(tables.notifications.filter((x: any) => x.type === "decision_assigned")).toEqual([]);
  });

  test("--to: the named people, marked addressed", async () => {
    const { ctx, tables } = seed();
    const r = await ask(ctx, { task: "ct-1", to: ["Kim"] });
    expect(askedOf(tables, r.id)).toEqual([KIM]);
    expect(row(tables, r.id).addressed).toBe(true);
  });

  test("--to: a person's @handle is their GitHub login, as cast org prints it", async () => {
    const users = [
      { _id: HOST, name: "Host" },
      { _id: SAM, name: "Samvit Ramadurgam", email: "s.ramadurgam@acme.dev", github_username: "Samvit" },
      { _id: JAS, name: "Jason" },
      { _id: KIM, name: "Kim" },
      { _id: BOT, name: "Mr Bot", is_bot: true },
    ];
    const { ctx, tables } = seed({ users });
    const r = await ask(ctx, { task: "ct-1", to: ["@samvit"] });
    expect(askedOf(tables, r.id)).toEqual([SAM]);
  });

  test("a protected category keeps the chain", async () => {
    const { ctx, tables } = seed();
    const r = await ask(ctx, { task: "ct-1", question: "Deploy the migration to production now?", category: "production" });
    expect(row(tables, r.id).category).toBe("production");
    expect(askedOf(tables, r.id)).toEqual([HOST]);
  });

  test("a private session's question is never shared out", async () => {
    const { ctx, tables } = seed();
    const r = await ask(ctx, { session_id: "sess-private", task: "ct-1" });
    expect(askedOf(tables, r.id)).toEqual([HOST]);
  });
});

describe("the whole workspace role on another area's decision", () => {
  const HEAD = "org_roles_head";
  const DESK_ROLE = "org_roles_desk";
  function withHead() {
    const s = seed();
    const t = s.tables;
    t.teams[0].features = { org: true };
    t.org_roles.push({
      _id: HEAD, short_id: "or-2", scope_type: "team", team_id: TEAM, host_user_id: HOST, name: "Head of People", handle: "head-of-people",
      reports_to: { kind: "user", user_id: HOST }, status: "active", anchor_id: "anchors_head", created_by: HOST, created_at: NOW, updated_at: NOW,
    });
    t.org_roles.find((r: any) => r._id === DESK_ROLE).anchor_id = "anchors_desk";
    t.anchors.push(
      { _id: "anchors_head", team_id: TEAM, scope_type: "team", org_role_id: HEAD, conversation_id: "conversations_head", status: "active" },
      { _id: "anchors_desk", team_id: TEAM, scope_type: "team", org_role_id: DESK_ROLE, conversation_id: "conversations_deskstand", status: "active" },
    );
    t.conversations.push(
      { _id: "conversations_head", short_id: "jxhead1", session_id: "sess-head", user_id: HOST, team_id: TEAM, standing_role_id: HEAD, message_count: 1 },
      { _id: "conversations_deskstand", short_id: "jxdesk1", session_id: "sess-deskstand", user_id: HOST, team_id: TEAM, standing_role_id: DESK_ROLE, message_count: 1 },
      { _id: "conversations_agent", short_id: "jxagent", session_id: "sess-agent", user_id: BOT, team_id: TEAM, message_count: 1 },
      { _id: "conversations_agent_desk", short_id: "jxagdsk", session_id: "sess-agent-desk", user_id: BOT, team_id: TEAM, org_role_id: DESK_ROLE, message_count: 1 },
      { _id: "conversations_agent_head", short_id: "jxaghed", session_id: "sess-agent-head", user_id: BOT, team_id: TEAM, org_role_id: HEAD, message_count: 1 },
    );
    return s;
  }
  async function agentAsk(ctx: any, session_id: string, task: string) {
    const r = await askCore(ctx, { userId: BOT }, { session_id, question: `Agent question ${++n}?`, options, context_md: "Why.", category: "approach", task });
    expect(r.error).toBeUndefined();
    return r;
  }
  const hopsOf = (tables: any, id: string) => (row(tables, id).hops ?? []).map((h: any) => String(h.role_id));
  const toldRoles = (tables: any) => tables.pending_messages.map((m: any) => String(m.conversation_id));

  test("an unowned agent session on a project only it covers goes to the area owner, unheard by it", async () => {
    const { ctx, tables } = withHead();
    const r = await agentAsk(ctx, "sess-agent", "ct-1");
    expect(hopsOf(tables, r.id)).not.toContain(HEAD);
    expect(hopsOf(tables, r.id)).toEqual([]);
    expect([SAM, JAS]).toContain(askedOf(tables, r.id)[0]);
    expect(askedOf(tables, r.id)).toHaveLength(1);
    expect(toldRoles(tables)).not.toContain("conversations_head");
    expect(row(tables, r.id).holder).toEqual({ kind: "user", id: askedOf(tables, r.id)[0] });
  });

  test("with no area covering it, the admins are asked", async () => {
    const { ctx, tables } = withHead();
    const r = await agentAsk(ctx, "sess-agent", "ct-3");
    expect(hopsOf(tables, r.id)).toEqual([]);
    expect(askedOf(tables, r.id)).toEqual([HOST]);
    expect(toldRoles(tables)).not.toContain("conversations_head");
  });

  test("a rerouted card climbs no head of people line", async () => {
    const { ctx, tables } = withHead();
    tables.session_decisions.push({ _id: "session_decisions_old", short_id: "sd-9", conversation_id: "conversations_agent", session_id: "sess-agent", user_id: BOT, question: "Old?", options, kind: "single", category: "approach", status: "pending", task_id: "tasks_loose", team_id: TEAM, asked_user_ids: [BOT], hops: [], holder: { kind: "user", id: BOT }, created_at: NOW });
    await reroutePendingDecisionsForConversation(ctx, "conversations_agent" as any, NOW);
    expect(hopsOf(tables, "session_decisions_old")).toEqual([]);
    expect(askedOf(tables, "session_decisions_old")).toEqual([HOST]);
    expect(toldRoles(tables)).not.toContain("conversations_head");
  });

  test("a project whose named owner is the whole workspace role still climbs its line", async () => {
    const { ctx, tables } = withHead();
    tables.projects.find((p: any) => p._id === LOOSE).owner_role_id = HEAD;
    const r = await agentAsk(ctx, "sess-agent", "ct-3");
    expect(hopsOf(tables, r.id)).toEqual([HEAD]);
    expect(toldRoles(tables)).toContain("conversations_head");
  });

  test("a lead silent on another area's card: its people hold it, the head of people never hears", async () => {
    const { ctx, tables } = withHead();
    const r = await agentAsk(ctx, "sess-agent-desk", "ct-3");
    expect(toldRoles(tables)).toEqual(["conversations_deskstand"]);
    expect(await rehearSilentCore(ctx, r.id, DESK_ROLE as any, NOW + LEAD_ACT_DEADLINE_MS)).toBeNull();
    expect(toldRoles(tables)).not.toContain("conversations_head");
    expect(hopsOf(tables, r.id)).toEqual([DESK_ROLE]);
    expect(tables.decision_inbox.filter((i: any) => String(i.decision_id) === String(r.id)).map((i: any) => String(i.user_id))).toEqual([HOST]);
  });

  test("a lead silent on a card a role holds through a live grant: it stays with the role, in nobody's queue", async () => {
    const { ctx, tables } = withHead();
    const r = await agentAsk(ctx, "sess-agent-desk", "ct-3");
    const row = tables.session_decisions.find((d: any) => String(d._id) === String(r.id));
    Object.assign(row, { holder: { kind: "role", id: DESK_ROLE }, holder_key: `role:${DESK_ROLE}`, scope_keys: [`role:${DESK_ROLE}`] });
    tables.org_roles.find((o: any) => o._id === DESK_ROLE).trust = "decide";
    tables.decision_grants.push({ _id: "decision_grants_desk", role_id: DESK_ROLE, category: row.category ?? "unknown", scope_key: `role:${DESK_ROLE}`, granted_by: HOST, granted_at: NOW, expires_at: Date.now() + 1e12, override_streak: 0 });
    expect(await rehearSilentCore(ctx, r.id, DESK_ROLE as any, NOW + LEAD_ACT_DEADLINE_MS)).toBeNull();
    expect(tables.decision_inbox.filter((i: any) => String(i.decision_id) === String(r.id))).toEqual([]);
  });

  test("a lead silent on a card in the head of people's own area: the head of people hears it next", async () => {
    const { ctx, tables } = withHead();
    tables.projects.find((p: any) => p._id === LOOSE).owner_role_id = HEAD;
    const r = await agentAsk(ctx, "sess-agent-desk", "ct-3");
    expect(await rehearSilentCore(ctx, r.id, DESK_ROLE as any, NOW + LEAD_ACT_DEADLINE_MS)).toBe(HEAD);
    expect(toldRoles(tables)).toContain("conversations_head");
    expect(hopsOf(tables, r.id)).toEqual([DESK_ROLE, HEAD]);
  });

  test("a session filed under a role climbs that role's line", async () => {
    const { ctx, tables } = withHead();
    const desk = await agentAsk(ctx, "sess-agent-desk", "ct-3");
    expect(hopsOf(tables, desk.id)).toEqual([DESK_ROLE]);
    expect(toldRoles(tables)).toContain("conversations_deskstand");
    const head = await agentAsk(ctx, "sess-agent-head", "ct-3");
    expect(hopsOf(tables, head.id)).toEqual([HEAD]);
    expect(toldRoles(tables)).toContain("conversations_head");
  });

  test("the dry run lists open cards the fallback put on its ladder and where each goes now", async () => {
    const { ctx, tables } = withHead();
    const card = (id: string, conversation_id: string, task_id: string, hops: string[]) => ({
      _id: id, short_id: id.replace("session_decisions_", "sd-"), conversation_id, session_id: "s", user_id: BOT, question: `${id}?\nmore`, options, kind: "single", category: "approach",
      status: "pending", task_id, team_id: TEAM, asked_user_ids: [HOST], hops: hops.map((role_id) => ({ role_id, at: NOW - 1 })), holder: { kind: "role", id: HEAD }, created_at: NOW - 1,
    });
    tables.session_decisions.push(
      card("session_decisions_1", "conversations_agent", "tasks_deals", [HEAD]),
      card("session_decisions_2", "conversations_agent", "tasks_loose", [HEAD]),
      card("session_decisions_3", "conversations_agent_head", "tasks_loose", [HEAD]),
      card("session_decisions_4", "conversations_agent_desk", "tasks_loose", [DESK_ROLE, HEAD]),
    );
    const before = JSON.stringify(tables);
    const { cards } = await workspaceFallbackCardsCore(ctx, { team_id: TEAM, now: NOW });
    expect(JSON.stringify(tables)).toBe(before);
    expect(cards.map((c) => c.short_id).sort()).toEqual(["sd-1", "sd-2"]);
    const one = cards.find((c) => c.short_id === "sd-1")!;
    expect(one).toMatchObject({ heard_by: "@head-of-people", goes_to: "area", ladder: [], hears: null, asked_now: ["Host"], question: "session_decisions_1?" });
    expect(["Samvit", "Jason"]).toContain(one.people[0]);
    expect(cards.find((c) => c.short_id === "sd-2")).toMatchObject({ goes_to: "admins", people: ["Host"], ladder: [], hears: null });
  });
});

describe("cover for a person who is unavailable", () => {
  const MON = Date.UTC(2026, 10, 16, 15);
  const WED = Date.UTC(2026, 10, 18, 15);
  afterEach(() => setSystemTime());
  function jasonPartTime(over: { manager?: string } = {}) {
    const s = seed();
    const jas = s.tables.team_memberships.find((m: any) => m._id === "m_jas");
    jas.working_days = [1, 2];
    jas.reports_to_user_id = over.manager ?? HOST;
    s.tables.conversations.push({ _id: "conversations_jas", session_id: "sess-jas", user_id: JAS, owner_user_id: JAS, team_id: TEAM, message_count: 1 });
    return s;
  }
  async function jasonAsks(ctx: any, at: number, over: Record<string, any> = {}) {
    setSystemTime(new Date(at));
    const r = await askCore(ctx, { userId: JAS }, { session_id: "sess-jas", question: `Jason's question ${++n}?`, options, context_md: "Why.", category: "approach", task: "ct-3", ...over });
    expect(r.error).toBeUndefined();
    return r;
  }
  const queued = (tables: any, id: string) => tables.decision_inbox.filter((i: any) => String(i.decision_id) === String(id)).map((i: any) => String(i.user_id));

  test("asked on a Wednesday his manager owns it, covering for him, and he stays asked; on a Monday it is his", async () => {
    const { ctx, tables } = jasonPartTime();
    const wed = await jasonAsks(ctx, WED);
    expect(askedOf(tables, wed.id)).toEqual([HOST, JAS]);
    expect(row(tables, wed.id).holder).toEqual({ kind: "user", id: HOST });
    expect(String(row(tables, wed.id).covering_for)).toBe(JAS);
    expect(new Set(queued(tables, wed.id))).toEqual(new Set([HOST, JAS]));
    const mon = await jasonAsks(ctx, MON);
    expect(askedOf(tables, mon.id)).toEqual([JAS]);
    expect(row(tables, mon.id).covering_for).toBeUndefined();
  });

  test("a re-ask on his working day goes back to him and drops the cover", async () => {
    const { ctx, tables } = jasonPartTime();
    const wed = await jasonAsks(ctx, WED, { question: "Same question?" });
    const mon = await jasonAsks(ctx, MON, { question: "Same question?" });
    expect(mon.id).toBe(wed.id);
    expect(askedOf(tables, mon.id)).toEqual([JAS]);
    expect(row(tables, mon.id).covering_for).toBeUndefined();
  });

  test("away still means cover, on any day", async () => {
    const { ctx, tables } = jasonPartTime();
    tables.users.find((u: any) => u._id === JAS).status = "away";
    const r = await jasonAsks(ctx, MON);
    expect(askedOf(tables, r.id)).toEqual([HOST, JAS]);
    expect(String(row(tables, r.id).covering_for)).toBe(JAS);
  });

  test("a bot is never cover: a bot manager falls to the admins", async () => {
    const { ctx, tables } = jasonPartTime({ manager: BOT });
    const r = await jasonAsks(ctx, WED);
    expect(askedOf(tables, r.id)).toEqual([HOST, JAS]);
  });

  test("a private session's card stays with him on his day off: cover never widens who reads it", async () => {
    const { ctx, tables } = jasonPartTime();
    tables.conversations.find((c: any) => c._id === "conversations_jas").is_private = true;
    const r = await jasonAsks(ctx, WED);
    expect(askedOf(tables, r.id)).toEqual([JAS]);
    expect(row(tables, r.id).covering_for).toBeUndefined();
    expect(queued(tables, r.id)).toEqual([JAS]);
  });

  test("a card a lead heard on Tuesday night lapses on Wednesday to his cover, and back to him on Monday", async () => {
    const { ctx, tables } = jasonPartTime();
    tables.teams[0].features = { org: true };
    tables.org_roles.push({
      _id: "org_roles_aq", short_id: "or-9", scope_type: "team", team_id: TEAM, host_user_id: HOST, name: "Agent Quality", handle: "agent-quality",
      reports_to: { kind: "user", user_id: JAS }, status: "active", anchor_id: "anchors_aq", created_by: HOST, created_at: NOW, updated_at: NOW,
    });
    tables.anchors.push({ _id: "anchors_aq", team_id: TEAM, scope_type: "team", org_role_id: "org_roles_aq", conversation_id: "conversations_aqstand", status: "active" });
    tables.conversations.push(
      { _id: "conversations_aqstand", short_id: "jxaqstd", session_id: "sess-aqstand", user_id: HOST, team_id: TEAM, standing_role_id: "org_roles_aq", message_count: 1 },
      { _id: "conversations_aqfix", short_id: "jxaqfix", session_id: "sess-aqfix", user_id: BOT, team_id: TEAM, org_role_id: "org_roles_aq", message_count: 1 },
    );
    const TUE_NIGHT = Date.UTC(2026, 10, 17, 23);
    setSystemTime(new Date(TUE_NIGHT));
    const r = await askCore(ctx, { userId: BOT }, { session_id: "sess-aqfix", question: "Ship the fix?", options, context_md: "Why.", category: "approach", task: "ct-3" });
    expect(r.error).toBeUndefined();
    expect(askedOf(tables, r.id)).toEqual([JAS]);
    expect(queued(tables, r.id)).toEqual([]);
    await handUpLapsedCore(ctx, r.id, WED);
    expect(askedOf(tables, r.id)).toEqual([HOST, JAS]);
    expect(String(row(tables, r.id).covering_for)).toBe(JAS);
    expect(row(tables, r.id).holder).toEqual({ kind: "user", id: HOST });
    expect(new Set(queued(tables, r.id))).toEqual(new Set([HOST, JAS]));
    await handUpLapsedCore(ctx, r.id, MON);
    expect(askedOf(tables, r.id)).toEqual([JAS, HOST]);
    expect(row(tables, r.id).covering_for).toBeUndefined();
    expect(row(tables, r.id).holder).toEqual({ kind: "user", id: JAS });
  });

  test("with no zone of his own, his days read in the team's zone", async () => {
    const { ctx, tables } = jasonPartTime();
    tables.teams[0].timezone = "America/Los_Angeles";
    const r = await jasonAsks(ctx, Date.UTC(2026, 10, 18, 5));
    expect(askedOf(tables, r.id)).toEqual([JAS]);
    tables.users.find((u: any) => u._id === JAS).timezone = "UTC";
    const utc = await jasonAsks(ctx, Date.UTC(2026, 10, 18, 5));
    expect(askedOf(tables, utc.id)).toEqual([HOST, JAS]);
  });

  test("passing or escalating a covered card drops the covering-for name", async () => {
    const { ctx, tables } = jasonPartTime();
    const passed = await jasonAsks(ctx, WED);
    expect((await passCore(ctx, HOST, passed.id, { kind: "user", id: String(SAM) })).error).toBeUndefined();
    expect(row(tables, passed.id).covering_for).toBeUndefined();
    tables.team_memberships.find((m: any) => m._id === "m_host").reports_to_user_id = SAM;
    const up = await jasonAsks(ctx, WED);
    expect((await escalateCore(ctx, HOST, up.id, "Needs a call")).error).toBeUndefined();
    expect(row(tables, up.id).covering_for).toBeUndefined();
  });

  test("--to keeps the named person, off or not", async () => {
    const { ctx, tables } = jasonPartTime();
    const r = await jasonAsks(ctx, WED, { to: ["Jason"] });
    expect(askedOf(tables, r.id)).toEqual([JAS]);
    expect(row(tables, r.id).covering_for).toBeUndefined();
  });

  test("an admin sets anyone's days, a member only their own; every day is stored as nothing", async () => {
    const { ctx, tables } = seed();
    const jas = () => tables.team_memberships.find((m: any) => m._id === "m_jas");
    expect(await setWorkingDaysCore(ctx, HOST, TEAM, JAS, [2, 1, 1])).toEqual({ working_days: [1, 2] });
    expect(jas().working_days).toEqual([1, 2]);
    expect(await setWorkingDaysCore(ctx, SAM, TEAM, JAS, [3])).toEqual({ error: "Only a team admin sets a teammate's working days" });
    expect(jas().working_days).toEqual([1, 2]);
    expect(await setWorkingDaysCore(ctx, JAS, TEAM, JAS, [0, 1, 2, 3, 4, 5, 6])).toEqual({ working_days: null });
    expect(jas().working_days).toBeUndefined();
  });

  test("--days names a member by first name, handle or email and the days in words", () => {
    const members = [{ user_id: "u_j", name: "Jason Benn", email: "jason@acme.co" }, { user_id: "u_s", name: "Samvit" }];
    expect(parseDaysArg("Jason=mon,tue", members)).toEqual({ user_id: "u_j", days: [1, 2] });
    expect(parseDaysArg("@jason=mon-wed", members)).toEqual({ user_id: "u_j", days: [1, 2, 3] });
    expect(parseDaysArg("jason@acme.co=every day", members)).toEqual({ user_id: "u_j", days: [0, 1, 2, 3, 4, 5, 6] });
    expect(parseDaysArg("Kim=mon", members)).toEqual({ error: 'No member named "kim"' });
    expect("error" in parseDaysArg("Jason=someday", members)).toBe(true);
    expect("error" in parseDaysArg("mon,tue", members)).toBe(true);
  });

  test("the area rotation skips him on his day off and counts him on his working day", async () => {
    const { ctx, tables } = jasonPartTime();
    setSystemTime(new Date(WED));
    for (let i = 0; i < 3; i++) expect(askedOf(tables, (await ask(ctx, { task: "ct-1" })).id)).toEqual([SAM]);
    setSystemTime(new Date(MON));
    expect(askedOf(tables, (await ask(ctx, { task: "ct-1" })).id)).toEqual([JAS]);
  });
});

describe("the admins' areas card", () => {
  const noAreas = () => {
    const s = seed({ team: { decision_areas: undefined }, memberships: [
      { _id: "m_host", user_id: HOST, team_id: TEAM, role: "admin", joined_at: NOW },
      { _id: "m_sam", user_id: SAM, team_id: TEAM, role: "admin", joined_at: NOW },
      { _id: "m_jas", user_id: JAS, team_id: TEAM, role: "member", joined_at: NOW },
      { _id: "m_bot", user_id: BOT, team_id: TEAM, role: "admin", joined_at: NOW },
    ] });
    // Kim leads Desk's role in this one; Samvit answered a Deals decision before.
    s.tables.org_roles[0].reports_to = { kind: "user", user_id: JAS };
    s.tables.session_decisions.push({ _id: "session_decisions_was", conversation_id: "conversations_ask", session_id: "sess-ask", user_id: HOST, question: "Earlier", options, status: "answered", answered_by: { kind: "user", id: SAM }, task_id: "tasks_deals", created_at: NOW - 100, team_id: TEAM });
    return s;
  };

  test("a workspace with no areas asks its admins once, proposing a split", async () => {
    const { ctx, tables, scheduled } = noAreas();
    const r = await ask(ctx, { task: "ct-1" });
    expect(askedOf(tables, r.id).sort()).toEqual([HOST, SAM].sort());
    // The ask schedules the card; its own write holds only its question.
    expect(scheduled.map((s) => s.args)).toContainEqual({ team_id: TEAM, conversation_id: "conversations_ask" });
    expect(tables.session_decisions.filter((d: any) => d.question === AREAS_CARD_QUESTION)).toEqual([]);
    await askForAreas(ctx, TEAM, tables.conversations[0], NOW);
    await askForAreas(ctx, TEAM, tables.conversations[0], NOW + 1);
    const before = scheduled.length;
    await ask(ctx, { task: "ct-2" });
    expect(scheduled.slice(before).filter((s) => s.args?.conversation_id)).toEqual([]);
    const cards = tables.session_decisions.filter((d: any) => d.question === AREAS_CARD_QUESTION);
    expect(cards.length).toBe(1);
    expect(cards[0].asked_user_ids.map(String).sort()).toEqual([HOST, SAM].sort());
    expect(cards[0].silent).toBe(true);
    const proposal = tables.teams[0].decision_areas.proposal.map((a: any) => [String(a.user_id), a.project_ids.map(String)]);
    expect(proposal).toEqual(expect.arrayContaining([[SAM, [DEALS]], [JAS, [DESK]]]));
  });

  test("a solo team is never asked, and asks hold off for a day after the check", async () => {
    const { ctx, tables, scheduled } = seed({ team: { decision_areas: undefined }, memberships: [
      { _id: "m_host", user_id: HOST, team_id: TEAM, role: "admin", joined_at: NOW },
      { _id: "m_bot", user_id: BOT, team_id: TEAM, role: "admin", joined_at: NOW },
    ] });
    expect(await askForAreas(ctx, TEAM, tables.conversations[0], NOW)).toBeNull();
    expect(tables.teams[0].decision_areas.checked_at).toBe(NOW);
    await ask(ctx, { task: "ct-1" });
    expect(scheduled.filter((s) => s.args?.conversation_id)).toEqual([]);
    tables.teams[0].decision_areas.checked_at = Date.now() - AREAS_RECHECK_MS - 1;
    await ask(ctx, { task: "ct-1" });
    expect(scheduled.filter((s) => s.args?.conversation_id).length).toBe(1);
  });

  test("picking the split applies it", async () => {
    const { ctx, tables } = noAreas();
    const card = await askForAreas(ctx, TEAM, tables.conversations[0], NOW);
    const r = row(tables, card!);
    await finalizeAnswer(ctx, r, { status: "answered", answer_index: 0 }, { kind: "user", id: String(SAM), user_id: SAM }, { deliver: true });
    const focus = (id: string) => (tables.team_memberships.find((m: any) => m._id === id).focus_project_ids ?? []).map(String);
    expect(focus("m_sam")).toEqual([DEALS]);
    expect(focus("m_jas")).toEqual([DESK]);
    expect(tables.teams[0].decision_areas.set_at).toBeDefined();
    // Silent: nothing is sent into the asking session.
    expect(tables.pending_messages).toEqual([]);
  });

  test("an answer in their own words is mapped and applied", async () => {
    const { ctx, tables, scheduled } = noAreas();
    const card = await askForAreas(ctx, TEAM, tables.conversations[0], NOW);
    await finalizeAnswer(ctx, row(tables, card!), { status: "answered", answer_text: "Samvit: deals; Jason: desk" }, { kind: "user", id: String(HOST), user_id: HOST }, { deliver: true });
    expect(scheduled.map((s) => s.args)).toContainEqual({ user_id: HOST, team_id: TEAM, words: "Samvit: deals; Jason: desk" });
  });

  test("leaving areas unset stops the card from coming back", async () => {
    const { ctx, tables } = noAreas();
    const card = await askForAreas(ctx, TEAM, tables.conversations[0], NOW);
    await finalizeAnswer(ctx, row(tables, card!), { status: "answered", answer_index: 1 }, { kind: "user", id: String(HOST), user_id: HOST }, { deliver: true });
    expect(tables.teams[0].decision_areas.declined_at).toBeDefined();
    expect(await askForAreas(ctx, TEAM, tables.conversations[0], NOW + 1)).toBeNull();
  });
});

describe("Share out", () => {
  const backlog = () => {
    const s = seed();
    const open = (id: string, over: any = {}) => ({
      _id: id, conversation_id: "conversations_ask", session_id: "sess-ask", user_id: HOST, question: id, options, status: "pending", category: "approach",
      holder: { kind: "user", id: HOST }, holder_key: `user:${HOST}`, asked_user_ids: [HOST], task_id: "tasks_deals", team_id: TEAM, created_at: NOW - 100, ...over,
    });
    s.tables.session_decisions.push(
      open("session_decisions_a", { created_at: NOW - 400 }),
      open("session_decisions_b", { created_at: NOW - 300 }),
      open("session_decisions_c", { created_at: NOW - 200, task_id: "tasks_desk" }),
      open("session_decisions_loose", { task_id: "tasks_loose" }),
      open("session_decisions_named", { addressed: true }),
      open("session_decisions_prod", { category: "production" }),
      open("session_decisions_charted", { hops: [{ role_id: "org_roles_desk", at: NOW - 100 }] }),
      // The Desk lead's own seat reports to HOST: no ladder, still the org chart's.
      open("session_decisions_seat", { conversation_id: "conversations_seat", session_id: "sess-seat", task_id: "tasks_desk", hops: [] }),
      // A person's own session: its question stays with them.
      open("session_decisions_mine", { conversation_id: "conversations_mine", session_id: "sess-mine" }),
    );
    s.tables.conversations.push({ _id: "conversations_seat", session_id: "sess-seat", user_id: HOST, team_id: TEAM, message_count: 1, standing_role_id: "org_roles_desk" });
    return s;
  };

  test("the preview names who gets what, moves nothing, and apply does exactly that", async () => {
    const { ctx, tables } = backlog();
    const before = JSON.stringify(tables.session_decisions);
    const preview = await shareOutPreviewCore(ctx, HOST, TEAM, NOW);
    if ("error" in preview) throw new Error(preview.error);
    expect(JSON.stringify(tables.session_decisions)).toBe(before);
    expect(preview.moves.map((m) => m.decision_id).sort()).toEqual(["session_decisions_a", "session_decisions_b", "session_decisions_c"]);
    expect(preview.unmatched).toBe(1);
    expect(preview.to.reduce((s, t) => s + t.count, 0)).toBe(3);
    // Deals splits between its two people; Desk goes to Kim.
    const toOf = (id: string) => preview.moves.find((m) => m.decision_id === id)!.to;
    expect(new Set([toOf("session_decisions_a"), toOf("session_decisions_b")])).toEqual(new Set([SAM, JAS]));
    expect(toOf("session_decisions_c")).toBe(KIM);

    const done = await shareOutCore(ctx, HOST, TEAM, preview.moves, NOW);
    expect(done).toEqual({ moved: 3, skipped: 0 });
    for (const m of preview.moves) {
      expect(askedOf(tables, m.decision_id)).toEqual([m.to]);
      expect(row(tables, m.decision_id).holder_key).toBe(`user:${m.to}`);
    }
    for (const kept of ["session_decisions_loose", "session_decisions_named", "session_decisions_prod", "session_decisions_charted", "session_decisions_seat", "session_decisions_mine"]) expect(askedOf(tables, kept)).toEqual([HOST]);
    // One notice per person.
    const notes = tables.notifications.filter((x: any) => x.type === "decision_assigned");
    expect(notes.map((x: any) => String(x.recipient_user_id)).sort()).toEqual([JAS, KIM, SAM].sort());
  });

  test("a decision passed since the preview stays where it was passed", async () => {
    const { ctx, tables } = backlog();
    const preview = await shareOutPreviewCore(ctx, HOST, TEAM, NOW);
    if ("error" in preview) throw new Error(preview.error);
    await passCore(ctx, HOST, "session_decisions_c", { kind: "user", id: String(SAM) });
    const done = await shareOutCore(ctx, HOST, TEAM, preview.moves, NOW);
    if ("error" in done) throw new Error(done.error);
    expect(done.skipped).toBeGreaterThanOrEqual(1);
    expect(askedOf(tables, "session_decisions_c")).toEqual([SAM]);
  });

  test("only an admin shares out", async () => {
    const { ctx } = backlog();
    expect(await shareOutPreviewCore(ctx, SAM, TEAM, NOW)).toEqual({ error: "Only a team admin shares decisions out" });
    expect(await shareOutCore(ctx, SAM, TEAM, [], NOW)).toEqual({ error: "Only a team admin shares decisions out" });
  });
});
