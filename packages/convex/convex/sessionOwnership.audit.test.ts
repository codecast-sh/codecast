// Every change to who owns a session is an authority event (lib/ownersAudit):
// one session_owners_changed row in the change's own transaction, naming who
// acted (the person, the session they acted from, the API token they used),
// the session, and its owners before and after. The notice the session reads
// names that actor apart from its new owners. jx7870a (2026-11-28) got five
// "You now report to" lines that nobody could trace afterwards.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import { presentToken } from "@platform/auth/convex";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { performCreateRole } from "./orgRoles";

setDefaultTimeout(60_000);
const api = anyApi as any;

async function seed() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const alex = await ctx.db.insert("users", { name: "Alexander Green", email: "alex@x.co" } as any);
    const adrian = await ctx.db.insert("users", { name: "Adrian", email: "adrian@x.co" } as any);
    const dhaval = await ctx.db.insert("users", { name: "Dhaval Singh", email: "dhaval@x.co" } as any);
    const amey = await ctx.db.insert("users", { name: "Amey More", email: "amey@x.co" } as any);
    // Littlebird runs without the Session owners feature (the legacy owner
    // menu, as jx7870a's team did); Acme runs with it.
    const littlebird = await ctx.db.insert("teams", { name: "Littlebird", created_at: 1 } as any);
    const acme = await ctx.db.insert("teams", { name: "Acme", created_at: 1, features: { session_owners: true, org: true } } as any);
    for (const u of [alex, adrian, dhaval, amey]) await ctx.db.insert("team_memberships", { user_id: u, team_id: littlebird, role: u === alex ? "admin" : "member", joined_at: 1, visibility: "full" } as any);
    for (const u of [alex, adrian]) await ctx.db.insert("team_memberships", { user_id: u, team_id: acme, role: u === alex ? "admin" : "member", joined_at: 1, visibility: "full" } as any);
    const base = { user_id: alex, status: "active", started_at: 1, updated_at: Date.now(), message_count: 3, agent_type: "claude_code", is_private: false, team_visibility: "full", auto_shared: true } as any;
    const main = await ctx.db.insert("conversations", { ...base, team_id: littlebird, title: "Slack bot flag control", session_id: "sess-main", short_id: "jxowner" });
    const agent = await ctx.db.insert("conversations", { ...base, team_id: littlebird, title: "A worker", session_id: "sess-agent", short_id: "jxagent" });
    const work = await ctx.db.insert("conversations", { ...base, team_id: acme, title: "Acme work", session_id: "sess-work", short_id: "jxwork1" });
    const lead = await ctx.db.insert("conversations", { ...base, team_id: acme, title: "The lead", session_id: "sess-lead", short_id: "jxlead1" });
    await ctx.db.insert("api_tokens", { user_id: alex, token_hash: await hashToken("alex_clisecret"), name: "studio", created_at: 1, last_used_at: 1, device_id: "dev-studio" } as any);
    const token = (await ctx.db.query("api_tokens").first())!._id;
    return { alex, adrian, dhaval, amey, littlebird, acme, main, agent, work, lead, token };
  });
  const api_token = presentToken("alex_clisecret", "dev-studio");
  const as = (u: string) => t.withIdentity({ subject: `${u}|test` });
  const dispatch = (u: string, action: string, args: unknown[]) => as(u).mutation(api.dispatch.dispatch, { action, args });
  const audit = () => t.run(async (ctx) => (await ctx.db.query("authority_events").collect()).filter((r: any) => r.kind === "session_owners_changed"));
  const told = (conv: string) => t.run(async (ctx) => (await ctx.db.query("pending_messages").collect()).filter((m: any) => String(m.conversation_id) === conv).map((m: any) => String(m.content)));
  return { t, ...ids, api_token, as, dispatch, audit, told };
}

describe("an owner change writes one session_owners_changed row", () => {
  test("`cast own` with an API token: the person, the token, the session, the owners before and after", async () => {
    const s = await seed();
    await s.t.mutation(api.sessionOwnership.addSessionOwner, { session_id: "jxowner", owner: "Adrian", api_token: s.api_token });
    const rows = await s.audit();
    expect(rows).toHaveLength(1);
    const [row] = rows as any[];
    expect(row.actor_user_id).toBe(s.alex);
    expect(row.actor_token_id).toBe(s.token);
    expect(row.actor_conversation_id).toBeUndefined();
    expect(row.conversation_id).toBe(s.main);
    expect(row.target_user_id).toBe(s.adrian);
    // Nobody owned it by a row, so Alex owned it as its starter; the add left only Adrian.
    expect(row.detail.before).toEqual({ people: [], implicit: String(s.alex) });
    expect(row.detail.after).toEqual({ people: [String(s.adrian)] });
    expect(row.detail.via).toBe("cli:own");
    expect(row.workspace).toBe(`team:${s.littlebird}`);
  });

  test("a teammate adding themselves from the app is recorded as them", async () => {
    const s = await seed();
    await s.as(String(s.adrian)).mutation(api.sessionOwnership.addSessionOwner, { session_id: "jxowner" });
    const [row] = (await s.audit()) as any[];
    expect(row.actor_user_id).toBe(s.adrian);
    expect(row.actor_token_id).toBeUndefined();
    expect(row.detail.after.people).toEqual([String(s.adrian)]);
    expect(row.detail.via).toBe("app:own");
  });

  test("an agent's change records the session it acted from", async () => {
    const s = await seed();
    await s.t.mutation(api.sessionOwnership.addSessionOwner, { session_id: "jxowner", owner: "Amey More", from_session: "sess-agent", api_token: s.api_token });
    const [row] = (await s.audit()) as any[];
    expect(row.actor_user_id).toBe(s.alex);
    expect(row.actor_conversation_id).toBe(s.agent);
    expect(row.detail.after.people).toEqual([String(s.amey)]);
  });

  test("the web and phone owners menu (each click a reparent through dispatch) writes a row per click", async () => {
    const s = await seed();
    const alex = String(s.alex);
    await s.dispatch(alex, "reparentOrgSession", [String(s.main), { kind: "user", owners: [String(s.adrian)], mode: "add" }]);
    await s.dispatch(alex, "reparentOrgSession", [String(s.main), { kind: "user", owners: [alex], mode: "add" }]);
    await s.dispatch(alex, "reparentOrgSession", [String(s.main), { kind: "user", owners: [alex], mode: "remove" }]);
    const rows = (await s.audit()) as any[];
    expect(rows.map((r) => r.detail.via)).toEqual(["app:reparent", "app:reparent", "app:reparent"]);
    expect(rows.map((r) => r.detail.after.people)).toEqual([[String(s.adrian)], [String(s.adrian), alex], [String(s.adrian)]]);
    expect(rows.every((r) => String(r.actor_user_id) === alex)).toBe(true);
  });

  test("removing an owner and replacing the set are recorded", async () => {
    const s = await seed();
    await s.t.mutation(api.sessionOwnership.setSessionOwners, { session_id: "jxowner", owners: ["Adrian", "Dhaval Singh"], api_token: s.api_token });
    await s.t.mutation(api.sessionOwnership.removeSessionOwner, { session_id: "jxowner", owner: "Adrian", api_token: s.api_token });
    const rows = (await s.audit()) as any[];
    expect(rows.map((r) => r.detail.via)).toEqual(["cli:set", "cli:disown"]);
    expect(rows[1].detail.before.people).toEqual([String(s.adrian), String(s.dhaval)]);
    expect(rows[1].detail.after.people).toEqual([String(s.dhaval)]);
    expect(rows[1].target_user_id).toBe(s.adrian);
  });

  test("a change that changes nothing writes nothing", async () => {
    const s = await seed();
    await s.t.mutation(api.sessionOwnership.addSessionOwner, { session_id: "jxowner", owner: "Adrian", api_token: s.api_token });
    await s.t.mutation(api.sessionOwnership.addSessionOwner, { session_id: "jxowner", owner: "Adrian", api_token: s.api_token });
    expect(await s.audit()).toHaveLength(1);
  });

  test("under the owners model: a Save, a role set, a take-over, a parent adopted and released", async () => {
    const s = await seed();
    const alex = String(s.alex);
    const role = await s.t.run((ctx) => performCreateRole(ctx as any, s.alex, { name: "Engineering", handle: "eng", team_id: s.acme }));
    await s.dispatch(alex, "applySessionOwners", [String(s.work), { add: [String(s.adrian)] }, null]);
    await s.t.mutation(api.sessionOwnership.addSessionOwner, { session_id: "jxwork1", owner: "@eng", api_token: s.api_token });
    await s.t.mutation(api.sessionOwnership.applyOwnersChange, { session_id: "jxwork1", take_over: true, api_token: s.api_token });
    await s.t.mutation(api.sessionOwnership.applyOwnersChange, { session_id: "jxwork1", adopt_parent: "jxlead1", api_token: s.api_token });
    await s.t.mutation(api.sessionOwnership.removeSessionOwner, { session_id: "jxwork1", owner: "parent", api_token: s.api_token });
    const rows = ((await s.audit()) as any[]).filter((r) => String(r.conversation_id) === String(s.work));
    expect(rows.map((r) => r.detail.via)).toEqual(["app:owners", "cli:own", "cli:take_over", "cli:owners", "cli:disown"]);
    // The Save kept the starter beside Adrian.
    expect(rows[0].detail.before).toEqual({ people: [], implicit: alex });
    expect(rows[0].detail.after).toEqual({ people: [alex, String(s.adrian)] });
    expect(rows[1].detail.after.role).toBe(String(role._id));
    expect(rows[1].role_id).toBe(String(role._id));
    expect(rows[2].detail.before.role).toBe(String(role._id));
    expect(rows[2].detail.after.role).toBeUndefined();
    expect(rows[3].detail.after.parent).toBe(String(s.lead));
    expect(rows[4].detail.before.parent).toBe(String(s.lead));
    expect(rows[4].detail.after.parent).toBeUndefined();
  });

  test("`cast own --pass-up` is recorded as its own kind", async () => {
    const s = await seed();
    await s.t.mutation(api.sessionOwnership.applyOwnersChange, { session_id: "jxwork1", adopt_parent: "jxlead1", api_token: s.api_token });
    await s.t.mutation(api.notifications.passWaitUp, { session: "jxwork1", from_session: "sess-lead", api_token: s.api_token });
    const rows = await s.t.run(async (ctx) => (await ctx.db.query("authority_events").collect()).filter((r: any) => r.kind === "session_wait_passed_up"));
    expect(rows).toHaveLength(1);
    const [row] = rows as any[];
    expect(row.actor_user_id).toBe(s.alex);
    expect(row.actor_conversation_id).toBe(s.lead);
    expect(row.actor_token_id).toBe(s.token);
    expect(row.conversation_id).toBe(s.work);
    expect(row.detail.before).toEqual({ answered_by: { kind: "session", id: String(s.lead) } });
    expect(row.detail.after).toEqual({ answered_by: "people" });
  });
});

describe("the owner writes outside the reparent core are audited too", () => {
  test("a teammate's send that claims an unowned bot-run session", async () => {
    const s = await seed();
    const { performSessionSend } = await import("./pendingMessages");
    const botRun = await s.t.run(async (ctx) => {
      const bot = await ctx.db.insert("users", { name: "Shared box", email: "bot@x.co", is_bot: true } as any);
      await ctx.db.insert("team_memberships", { user_id: bot, team_id: s.littlebird, role: "member", joined_at: 1, visibility: "full" } as any);
      return ctx.db.insert("conversations", { user_id: bot, team_id: s.littlebird, status: "active", started_at: 1, updated_at: Date.now(), message_count: 1, agent_type: "claude_code", is_private: false, team_visibility: "full", auto_shared: true, title: "Unclaimed", session_id: "sess-bot", short_id: "jxbotrn" } as any);
    });
    const res = await s.t.run((ctx) => performSessionSend(ctx as any, s.adrian, { to: "jxbotrn", body: "picking this up" }));
    expect(res.auto_owned).toBe(true);
    const [row] = ((await s.audit()) as any[]).filter((r) => String(r.conversation_id) === String(botRun));
    expect(row.actor_user_id).toBe(s.adrian);
    expect(row.detail).toEqual({ before: { people: [] }, after: { people: [String(s.adrian)] }, via: "send" });
  });

  test("a role that comes off with the team's sight of the session", async () => {
    const s = await seed();
    const role = await s.t.run((ctx) => performCreateRole(ctx as any, s.alex, { name: "Engineering", handle: "eng", team_id: s.acme }));
    await s.t.mutation(api.sessionOwnership.addSessionOwner, { session_id: "jxwork1", owner: "@eng", api_token: s.api_token });
    const { patchConversationVisibility } = await import("./lib/conversationVisibility");
    await s.t.run(async (ctx) => { await patchConversationVisibility(ctx as any, (await ctx.db.get(s.work))!, { is_private: true, team_visibility: "private", auto_shared: false }, s.alex); });
    const row = ((await s.audit()) as any[]).find((r) => r.detail.via === "visibility");
    expect(row.actor_user_id).toBe(s.alex);
    expect(row.detail.before.role).toBe(String(role._id));
    expect(row.detail.after.role).toBeUndefined();
  });

  test("an org undo of an owner change is one row, putting the owners back", async () => {
    const s = await seed();
    await s.dispatch(String(s.alex), "reparentOrgSession", [String(s.main), { kind: "user", owners: [String(s.adrian)], mode: "add" }]);
    const batch = await s.t.run(async (ctx) => (await ctx.db.query("org_change_batches").order("desc").first())!._id);
    const { performUndo } = await import("./orgChanges");
    await s.t.run((ctx) => performUndo(ctx as any, s.alex, { batch: String(batch) }));
    const rows = (await s.audit()) as any[];
    expect(rows.map((r) => r.detail.via)).toEqual(["app:reparent", "org_undo"]);
    expect(rows[1].detail.before).toEqual(rows[0].detail.after);
    expect(ownersOfSnapshot(rows[1].detail.after)).toEqual(ownersOfSnapshot(rows[0].detail.before));
  });
});

describe("review round: the owner writes a role's life and a parent's end make", () => {
  test("retiring a role takes it off its sessions, one row each", async () => {
    const s = await seed();
    const role = await s.t.run((ctx) => performCreateRole(ctx as any, s.alex, { name: "Engineering", handle: "eng", team_id: s.acme }));
    await s.t.mutation(api.sessionOwnership.addSessionOwner, { session_id: "jxwork1", owner: "@eng", api_token: s.api_token });
    const { performRetireRole } = await import("./orgRoles");
    await s.t.run((ctx) => performRetireRole(ctx as any, s.alex, { role_id: String(role._id), fall_back: false }));
    const row = ((await s.audit()) as any[]).find((r) => r.detail.via === "role_retired");
    expect(row.actor_user_id).toBe(s.alex);
    expect(String(row.conversation_id)).toBe(String(s.work));
    expect(row.detail.before.role).toBe(String(role._id));
    expect(row.detail.after.role).toBeUndefined();
    expect(row.role_id).toBe(String(role._id));
  });

  test("seating a role in an existing session records its new role and owners", async () => {
    const s = await seed();
    const role = await s.t.run((ctx) => performCreateRole(ctx as any, s.alex, { name: "Engineering", handle: "eng", team_id: s.acme }));
    const { performProvisionRole } = await import("./orgRoles");
    await s.t.run((ctx) => performProvisionRole(ctx as any, s.alex, { role_id: String(role._id), adopt_conversation_id: String(s.lead) }));
    const rows = ((await s.audit()) as any[]).filter((r) => r.detail.via === "seat_adopted");
    expect(rows).toHaveLength(1);
    expect(rows[0].actor_user_id).toBe(s.alex);
    expect(String(rows[0].conversation_id)).toBe(String(s.lead));
    expect(rows[0].detail.before).toEqual({ people: [], implicit: String(s.alex) });
  });

  test("a parent that ended releases its children: the runner is the actor and `parent_ended` says why", async () => {
    const s = await seed();
    await s.t.mutation(api.sessionOwnership.applyOwnersChange, { session_id: "jxwork1", adopt_parent: "jxlead1", api_token: s.api_token });
    await s.t.run(async (ctx) => {
      await ctx.db.insert("managed_sessions", { conversation_id: s.work, session_id: "sess-work", user_id: s.alex, last_heartbeat: Date.now(), agent_status: "working" } as any);
    });
    const { performReleaseDeadParentChildren } = await import("./notifications");
    const res = await s.t.run((ctx) => performReleaseDeadParentChildren(ctx as any, { parent_id: String(s.lead), released_at: Date.now() }));
    expect(res.released).toBe(1);
    const row = ((await s.audit()) as any[]).find((r) => r.detail.via === "parent_ended");
    expect(row.actor_user_id).toBe(s.alex);
    expect(row.detail.before.parent).toBe(String(s.lead));
    expect(row.detail.after.parent).toBeUndefined();
  });

  test("a send that claims a session names the session it came from and the token", async () => {
    const s = await seed();
    const botRun = await s.t.run(async (ctx) => {
      const bot = await ctx.db.insert("users", { name: "Shared box", email: "bot@x.co", is_bot: true } as any);
      await ctx.db.insert("team_memberships", { user_id: bot, team_id: s.littlebird, role: "member", joined_at: 1, visibility: "full" } as any);
      return ctx.db.insert("conversations", { user_id: bot, team_id: s.littlebird, status: "active", started_at: 1, updated_at: Date.now(), message_count: 1, agent_type: "claude_code", is_private: false, team_visibility: "full", auto_shared: true, title: "Unclaimed", session_id: "sess-bot", short_id: "jxbotrn" } as any);
    });
    await s.t.mutation(api.pendingMessages.sendSessionMessage, { to: "jxbotrn", from: "sess-agent", body: "picking this up", api_token: s.api_token });
    const [row] = ((await s.audit()) as any[]).filter((r) => String(r.conversation_id) === String(botRun));
    expect(row.actor_user_id).toBe(s.alex);
    expect(row.actor_conversation_id).toBe(s.agent);
    expect(row.actor_token_id).toBe(s.token);
    expect(row.detail.via).toBe("send");
  });
});

describe("review round: migrations that change owners are recorded", () => {
  test("releasing a binding's hold takes the role off, runner as actor", async () => {
    const s = await seed();
    const role = await s.t.run((ctx) => performCreateRole(ctx as any, s.alex, { name: "Engineering", handle: "eng", team_id: s.acme }));
    await s.t.run((ctx) => ctx.db.patch(s.work, { org_role_id: role._id, org_role_hold: "bound" } as any));
    const { releaseBindingHoldsPage } = await import("./lib/roleStartedBackfill");
    const res = await s.t.run((ctx) => releaseBindingHoldsPage(ctx as any, { team_id: String(s.acme), dryRun: false }));
    expect(res.released).toBe(1);
    const row = ((await s.audit()) as any[]).find((r) => r.detail.via === "migration:releaseBindingHolds");
    expect(row.actor_user_id).toBe(s.alex);
    expect(row.detail.before.role).toBe(String(role._id));
    expect(row.detail.after.role).toBeUndefined();
  });

  test("the seat backfill putting a seat's owners right", async () => {
    const s = await seed();
    const role = await s.t.run((ctx) => performCreateRole(ctx as any, s.alex, { name: "Engineering", handle: "eng", team_id: s.acme }));
    const { performProvisionRole } = await import("./orgRoles");
    await s.t.run((ctx) => performProvisionRole(ctx as any, s.alex, { role_id: String(role._id), adopt_conversation_id: String(s.lead) }));
    // A seat whose owner rows drifted from the role's line.
    await s.t.run(async (ctx) => { for (const r of await ctx.db.query("session_owners").collect()) if (String(r.conversation_id) === String(s.lead)) await ctx.db.delete(r._id); });
    const { internal } = await import("./_generated/api");
    const out: any = await s.t.mutation((internal as any).migrations.stampStandingSeats, { dryRun: false });
    expect(out.stamped).toBeGreaterThan(0);
    const row = ((await s.audit()) as any[]).find((r) => r.detail.via === "migration:stampStandingSeats");
    expect(String(row.conversation_id)).toBe(String(s.lead));
    expect(row.detail.after.people.length).toBeGreaterThan(0);
  });

  test("the fork repair taking a mislinked handoff parent off", async () => {
    const s = await seed();
    const fork = await s.t.run(async (ctx) => {
      await ctx.db.insert("messages", { conversation_id: s.lead, message_uuid: "m-1", role: "user", content: "hi", timestamp: 1 } as any);
      return ctx.db.insert("conversations", { user_id: s.alex, team_id: s.acme, status: "active", started_at: 2, updated_at: 2, message_count: 1, agent_type: "claude_code", is_private: false, team_visibility: "full", title: "Fork", session_id: "sess-fork", short_id: "jxfork1", forked_from: s.lead, parent_conversation_id: s.lead, parent_message_uuid: "plan-handoff" } as any);
    });
    const { internal } = await import("./_generated/api");
    await s.t.mutation((internal as any).forkHandoffRepair.restoreFork, { conversation_id: fork, fork_point_uuid: "m-1", dry: false });
    const row = ((await s.audit()) as any[]).find((r) => r.detail.via === "migration:restoreFork");
    expect(row.actor_user_id).toBe(s.alex);
    expect(row.detail.before.parent).toBe(String(s.lead));
    expect(row.detail.after.parent).toBeUndefined();
  });
});

// Who owns it, the implicit starter included: an undo writes the starter's
// row back where the original had none.
const ownersOfSnapshot = (snap: any): string[] => (snap.people.length ? snap.people : snap.implicit ? [snap.implicit] : []);

describe("cast audit reads them", () => {
  test("--session takes a short id, a session id and a conversation id", async () => {
    const s = await seed();
    await s.t.mutation(api.sessionOwnership.addSessionOwner, { session_id: "jxowner", owner: "Adrian", api_token: s.api_token });
    for (const session of ["jxowner", "sess-main", String(s.main)]) {
      const rows = await s.as(String(s.alex)).query(api.authorityEvents.list, { session });
      expect(rows.map((r: any) => r.kind)).toEqual(["session_owners_changed"]);
    }
    // A teammate who can see the session reads it by its short id too.
    const theirs = await s.as(String(s.dhaval)).query(api.authorityEvents.list, { session: "jxowner", kind: "session_owners_changed" });
    expect(theirs).toHaveLength(1);
  });

  test("a short id another conversation shares resolves to the one the reader can open", async () => {
    const s = await seed();
    await s.t.run(async (ctx) => {
      const stranger = await ctx.db.insert("users", { name: "Stranger", email: "s@y.co" } as any);
      await ctx.db.insert("conversations", { user_id: stranger, status: "active", started_at: 2, updated_at: 2, message_count: 0, agent_type: "claude_code", is_private: true, title: "Not yours", session_id: "sess-x", short_id: "jxowner" } as any);
    });
    await s.t.mutation(api.sessionOwnership.addSessionOwner, { session_id: "sess-main", owner: "Adrian", api_token: s.api_token });
    const rows = await s.as(String(s.alex)).query(api.authorityEvents.list, { session: "jxowner" });
    expect(rows.map((r: any) => String(r.conversation_id))).toEqual([String(s.main)]);
  });

  test("a session the reader cannot open is not found", async () => {
    const s = await seed();
    const stranger = await s.t.run((ctx) => ctx.db.insert("users", { name: "Stranger", email: "s@y.co" } as any));
    await expect(s.as(String(stranger)).query(api.authorityEvents.list, { session: "jxowner" })).rejects.toThrow(/Session not found/);
  });

  test("rows carry the names of the people, sessions and token they mention", async () => {
    const s = await seed();
    await s.t.mutation(api.sessionOwnership.addSessionOwner, { session_id: "jxowner", owner: "Adrian", from_session: "sess-agent", api_token: s.api_token });
    const [row] = await s.as(String(s.alex)).query(api.authorityEvents.list, { session: "jxowner" });
    expect(row.labels[String(s.alex)]).toBe("Alexander Green");
    expect(row.labels[String(s.adrian)]).toBe("Adrian");
    expect(row.labels[String(s.agent)]).toBe("jxagent");
    expect(row.labels[String(s.token)]).toBe("studio");
  });
});

describe("the notice names who made the change apart from the new owners", () => {
  test("a teammate adding themselves: their name signs it and says what they did", async () => {
    const s = await seed();
    await s.t.mutation(api.sessionOwnership.setSessionOwners, { session_id: "jxowner", owners: ["me"], api_token: s.api_token });
    await s.as(String(s.adrian)).mutation(api.sessionOwnership.addSessionOwner, { session_id: "jxowner" });
    const line = (await s.told(String(s.main))).at(-1)!;
    expect(line).toContain('name="Adrian"');
    expect(line).toContain('intent="inform"');
    expect(line).toContain("Adrian added themselves as an owner of this session.");
    expect(line).toContain("Its owners are now Alexander Green and Adrian: your questions and decisions go to both of them.");
    expect(line).not.toContain("You now report to");
  });

  test("a person added beside the owners does not read as a replacement", async () => {
    const s = await seed();
    await s.t.mutation(api.sessionOwnership.setSessionOwners, { session_id: "jxowner", owners: ["me", "Dhaval Singh"], api_token: s.api_token });
    await s.as(String(s.alex)).mutation(api.sessionOwnership.addSessionOwner, { session_id: "jxowner", owner: "Adrian" });
    const line = (await s.told(String(s.main))).at(-1)!;
    expect(line).toContain('name="Alexander Green"');
    expect(line).toContain("Alexander Green added Adrian as an owner of this session.");
    expect(line).toContain("Its owners are now Alexander Green, Dhaval Singh and Adrian: your questions and decisions go to all of them.");
    expect(line).not.toContain("You now report to");
  });

  test("an add that leaves the starter out says so", async () => {
    const s = await seed();
    await s.as(String(s.alex)).mutation(api.sessionOwnership.addSessionOwner, { session_id: "jxowner", owner: "Adrian" });
    const line = (await s.told(String(s.main))).at(-1)!;
    expect(line).toContain("Alexander Green added Adrian as an owner of this session. Alexander Green no longer owns it.");
    expect(line).toContain("Its owner is now Adrian: your questions and decisions go to them.");
  });

  test("an agent acting from the session itself is named as this session", async () => {
    const s = await seed();
    await s.t.mutation(api.sessionOwnership.setSessionOwners, { session_id: "jxowner", owners: ["me"], api_token: s.api_token });
    await s.t.mutation(api.sessionOwnership.addSessionOwner, { session_id: "jxowner", owner: "Amey More", from_session: "sess-main", api_token: s.api_token });
    const line = (await s.told(String(s.main))).at(-1)!;
    expect(line).toContain('from="jxowner"');
    expect(line).toContain("This session (jxowner) added Amey More as an owner of this session.");
  });

  test("an agent acting from another session is named by that session", async () => {
    const s = await seed();
    await s.t.mutation(api.sessionOwnership.setSessionOwners, { session_id: "jxowner", owners: ["me"], api_token: s.api_token });
    await s.t.mutation(api.sessionOwnership.addSessionOwner, { session_id: "jxowner", owner: "Adrian", from_session: "sess-agent", api_token: s.api_token });
    const line = (await s.told(String(s.main))).at(-1)!;
    expect(line).toContain('from="jxagent"');
    expect(line).toContain("Session jxagent, running as Alexander Green, added Adrian as an owner of this session.");
  });

  test("a role move still says how to reach the role, after who moved it", async () => {
    const s = await seed();
    await s.t.run((ctx) => performCreateRole(ctx as any, s.alex, { name: "Engineering", handle: "eng", team_id: s.acme }));
    await s.as(String(s.alex)).mutation(api.sessionOwnership.addSessionOwner, { session_id: "jxwork1", owner: "@eng" });
    const line = (await s.told(String(s.work))).at(-1)!;
    expect(line).toContain("Alexander Green made Engineering (@eng) this session's role. You now report to Engineering (@eng): what you need from a person goes to it first, and `cast send @eng` reaches it.");
  });
});
