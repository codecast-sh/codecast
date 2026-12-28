import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import {
  performCreateRole,
  performReparentRole,
  performReparentSession,
  performRetireRole,
  performUpdateRole,
  resolveScopeRef,
} from "./orgRoles";
import { computeOrgRoles, computeOrgTree, stateOf } from "./org";

// Org roles (docs/architecture/org-roles.md S2 to S5): the boundary rules, the
// cycle guard, the session pointer, and the tree filing sessions under roles.

const ME = "u".repeat(31) + "m"; // team admin, caller
const MATE = "u".repeat(31) + "t"; // plain member
const TEAM = "teams_acme" as any;
const NOW = 1_800_000_000_000;

function fixtures(extra: Record<string, any[]> = {}) {
  return makeFakeDb({
    users: [
      { _id: ME, name: "Me", email: "me@x.ai" },
      { _id: MATE, name: "Mate", email: "mate@x.ai" },
    ],
    team_memberships: [
      { _id: "m1", user_id: ME, team_id: TEAM, role: "admin", joined_at: 1 },
      { _id: "m2", user_id: MATE, team_id: TEAM, role: "member", joined_at: 1 },
    ],
    teams: [{ _id: TEAM, name: "Acme", features: { org: true } }],
    counters: [],
    org_roles: [],
    conversations: [],
    session_owners: [],
    managed_sessions: [],
    messages: [],
    user_presence: [],
    pending_messages: [],
    devices: [],
    anchors: [],
    ...extra,
  });
}

const ctxOf = (db: any) => ({ db }) as any;

describe("orgRoles.create", () => {
  test("creates a team role with an or- short id, reporting to the caller by default", async () => {
    const db = fixtures();
    const role = await performCreateRole(ctxOf(db), ME as any, { name: "Head of Growth", handle: "Growth", team_id: TEAM });
    expect(role.short_id).toBe("or-1");
    expect(role.scope_type).toBe("team");
    expect(role.handle).toBe("growth");
    expect(role.host_user_id).toBe(ME);
    expect(role.reports_to).toEqual({ kind: "user", user_id: ME });
    expect(role.scope).toEqual({ project_ids: [], plan_ids: [] });
  });

  test("a project named by its full title resolves even when another title contains it", async () => {
    const row = (id: string, short: string, title: string) => ({ _id: id, user_id: ME, team_id: TEAM, workspace: `team:${TEAM}`, short_id: short, title, status: "active", created_at: 1, updated_at: 1 });
    const db = fixtures({ projects: [row("projects_test", "pj-a", "test"), row("projects_sync", "pj-b", "issue-sync-test"), row("projects_x", "pj-c", "sync x")] });
    const role = { team_id: TEAM, scope_type: "team" };
    expect(await resolveScopeRef(ctxOf(db), role, "project:test")).toEqual({ kind: "project", id: "projects_test" });
    // A partial name that fits several titles is still ambiguous.
    await expect(resolveScopeRef(ctxOf(db), role, "project:sync")).rejects.toThrow('"sync" matches 2 projects');
  });

  test("tenure and avatar (S10, S13): standing/program resolve refs, and the face defaults from the handle", async () => {
    const db = fixtures({
      plans: [{ _id: "plans_push", user_id: ME, team_id: TEAM, workspace: `team:${TEAM}`, short_id: "pl-7", title: "Push", status: "active", created_at: 1, updated_at: 1 }],
      projects: [{ _id: "projects_mig", user_id: ME, team_id: TEAM, workspace: `team:${TEAM}`, short_id: "pr-1", title: "Migration", status: "active", created_at: 1, updated_at: 1 }],
    });
    const ctx = ctxOf(db);
    // A program role ending with a plan: the ref resolves to the plan id.
    const program = await performCreateRole(ctx, ME as any, { name: "Push lead", handle: "push", team_id: TEAM, tenure: { kind: "program", ends: { plan: "pl-7" }, then: "retire" } });
    expect(program.tenure).toEqual({ kind: "program", ends: { plan: "plans_push" }, then: "retire" });
    // Every role gets a face; the default is stable per handle.
    const { defaultAvatarFor, isAvatarKey } = await import("@codecast/shared/contracts/orgAvatars");
    expect(program.avatar).toBe(defaultAvatarFor("push"));
    // A chosen avatar sticks; a standing tenure passes through; a bad key is refused.
    const chosen = await performCreateRole(ctx, ME as any, { name: "Growth", handle: "growth", team_id: TEAM, tenure: { kind: "standing" }, avatar: "otter" });
    expect(chosen).toMatchObject({ tenure: { kind: "standing" }, avatar: "otter" });
    expect(isAvatarKey(chosen.avatar)).toBe(true);
    await expect(performCreateRole(ctx, ME as any, { name: "Bad", handle: "bad", team_id: TEAM, avatar: "dragon" })).rejects.toThrow(/avatar key/);
    // Update converts a program to standing (a human act) and re-faces it.
    const updated = await performUpdateRole(ctx, ME as any, { role_id: String(program._id), tenure: { kind: "standing" }, human_decision: "d" });
    expect(updated.tenure).toEqual({ kind: "standing" });
  });

  test("a personal role carries the caller as its scope user", async () => {
    const db = fixtures();
    const role = await performCreateRole(ctxOf(db), ME as any, { name: "Ops", handle: "ops" });
    expect(role.scope_type).toBe("user");
    expect(role.scope_user_id).toBe(ME);
    expect(role.team_id).toBeUndefined();
  });

  test("refuses a duplicate handle in the same boundary, allows it in another", async () => {
    const db = fixtures();
    await performCreateRole(ctxOf(db), ME as any, { name: "A", handle: "growth", team_id: TEAM });
    await expect(performCreateRole(ctxOf(db), MATE as any, { name: "B", handle: "growth", team_id: TEAM }))
      .rejects.toThrow(/already taken/);
    // The same handle in the caller's personal space is a different boundary.
    const personal = await performCreateRole(ctxOf(db), ME as any, { name: "C", handle: "growth" });
    expect(personal.short_id).toBe("or-2");
  });

  test("refuses a bad handle and a non-member team", async () => {
    const db = fixtures();
    await expect(performCreateRole(ctxOf(db), ME as any, { name: "A", handle: "x" })).rejects.toThrow(/Handle/);
    await expect(performCreateRole(ctxOf(db), ME as any, { name: "A", handle: "Has Space" })).rejects.toThrow(/Handle/);
    await expect(performCreateRole(ctxOf(db), ME as any, { name: "A", handle: "ok", team_id: "teams_other" as any }))
      .rejects.toThrow(/not a member/);
  });

  test("refuses reports_to pointing at a role in another boundary", async () => {
    const db = fixtures();
    const personal = await performCreateRole(ctxOf(db), ME as any, { name: "P", handle: "pp" });
    await expect(performCreateRole(ctxOf(db), ME as any, {
      name: "T", handle: "tt", team_id: TEAM, reports_to: { kind: "role", role_id: personal._id },
    })).rejects.toThrow(/same workspace/);
  });
});

describe("orgRoles.reparent", () => {
  test("a person parent must be inside the boundary", async () => {
    const db = fixtures({ users: [
      { _id: ME, name: "Me", email: "me@x.ai" },
      { _id: MATE, name: "Mate", email: "mate@x.ai" },
      { _id: "o".repeat(32), name: "Outsider", email: "o@x.ai" },
    ] });
    const ctx = ctxOf(db);
    await expect(performCreateRole(ctx, ME as any, { name: "A", handle: "aa", team_id: TEAM, reports_to: { kind: "user", user_id: "o".repeat(32) as any } }))
      .rejects.toThrow(/same workspace/);
    await expect(performCreateRole(ctx, ME as any, { name: "P", handle: "pp", reports_to: { kind: "user", user_id: MATE as any } }))
      .rejects.toThrow(/same workspace/);
    const ok = await performCreateRole(ctx, ME as any, { name: "A", handle: "aa", team_id: TEAM, reports_to: { kind: "user", user_id: MATE as any } });
    expect(ok.reports_to).toEqual({ kind: "user", user_id: MATE });
  });

  test("retire re-homes child roles to the retired role's parent and closes the seat", async () => {
    const db = fixtures();
    const ctx = ctxOf(db);
    const a = await performCreateRole(ctx, ME as any, { name: "A", handle: "aa", team_id: TEAM, reports_to: { kind: "user", user_id: MATE as any } });
    const b = await performCreateRole(ctx, ME as any, { name: "B", handle: "bb", team_id: TEAM, reports_to: { kind: "role", role_id: a._id } });
    const c = await performCreateRole(ctx, ME as any, { name: "C", handle: "cc", team_id: TEAM, reports_to: { kind: "role", role_id: b._id } });
    // Its open tasks go up the chain with it (org-roles-run-work.md R5); a
    // closed one keeps the retired role's name, and the chain still reads it.
    db._tables.tasks = [
      { _id: "tasks_1", short_id: "ct-1", title: "Open work", user_id: ME, team_id: TEAM, workspace: `team:${TEAM}`, status: "in_progress", assignee: String(b._id), updated_at: 2, created_at: 1 },
      { _id: "tasks_2", short_id: "ct-2", title: "Shipped", user_id: ME, team_id: TEAM, workspace: `team:${TEAM}`, status: "done", assignee: String(b._id), updated_at: 2, created_at: 1 },
    ];
    db._tables.task_history = [];
    db._tables.entity_subscriptions = [];
    const retired = await performRetireRole(ctx, ME as any, { role_id: b._id });
    expect(retired.rehomed).toBe(1);
    expect(retired.tasks_handed).toBe(1);
    expect(db._tables.tasks[0].assignee).toBe(String(a._id));
    expect(db._tables.tasks[1].assignee).toBe(String(b._id));
    expect(db._tables.task_history).toHaveLength(1);
    expect((await db.get(c._id)).reports_to).toEqual({ kind: "role", role_id: a._id });
    expect((await db.get(a._id)).reports_to).toEqual({ kind: "user", user_id: MATE }); // untouched
    // A closed seat cannot be edited back to life; its handle is free again.
    await expect(performUpdateRole(ctx, ME as any, { role_id: b._id, status: "active" })).rejects.toThrow(/retired/);
    const reuse = await performCreateRole(ctx, ME as any, { name: "B2", handle: "bb", team_id: TEAM });
    expect(reuse.handle).toBe("bb");
  });

  test("refuses a cycle and accepts a legal move", async () => {
    const db = fixtures();
    const ctx = ctxOf(db);
    const a = await performCreateRole(ctx, ME as any, { name: "A", handle: "aa", team_id: TEAM });
    const b = await performCreateRole(ctx, ME as any, { name: "B", handle: "bb", team_id: TEAM, reports_to: { kind: "role", role_id: a._id } });
    const c = await performCreateRole(ctx, ME as any, { name: "C", handle: "cc", team_id: TEAM, reports_to: { kind: "role", role_id: b._id } });
    // a -> c would close a > b > c > a.
    await expect(performReparentRole(ctx, ME as any, { role_id: a.short_id, reports_to: { kind: "role", role_id: c._id } }))
      .rejects.toThrow(/Cycle/);
    await expect(performReparentRole(ctx, ME as any, { role_id: a._id, reports_to: { kind: "role", role_id: a._id } }))
      .rejects.toThrow(/Cycle/);
    const moved = await performReparentRole(ctx, ME as any, { role_id: c.short_id, reports_to: { kind: "role", role_id: a._id } });
    expect(moved.reports_to).toEqual({ kind: "role", role_id: a._id });
  });

  // A role's standing session reports to what the role reports to
  // (org-staffing.md S28): a move restamps it, a retire's re-homing restamps
  // the children's, and a move under a person clears it.
  test("a move or a retire restamps the standing session's parent role", async () => {
    const db = fixtures();
    const ctx = ctxOf(db);
    const a = await performCreateRole(ctx, ME as any, { name: "A", handle: "aa", team_id: TEAM });
    const b = await performCreateRole(ctx, ME as any, { name: "B", handle: "bb", team_id: TEAM, reports_to: { kind: "role", role_id: a._id } });
    const c = await performCreateRole(ctx, ME as any, { name: "C", handle: "cc", team_id: TEAM, reports_to: { kind: "role", role_id: b._id } });
    db._tables.anchors = [{ _id: "anchors_c", conversation_id: "conversations_c", status: "active", team_id: TEAM }];
    db._tables.conversations = [{ _id: "conversations_c", user_id: ME, team_id: TEAM, status: "active", title: "C", standing_role_id: c._id, anchor_id: "anchors_c", org_role_id: b._id, message_count: 3, updated_at: NOW }];
    await db.patch(c._id, { anchor_id: "anchors_c" });
    await performReparentRole(ctx, ME as any, { role_id: c.short_id, reports_to: { kind: "role", role_id: a._id } });
    expect((await db.get("conversations_c")).org_role_id).toBe(a._id);
    db._tables.task_history = []; db._tables.entity_subscriptions = []; db._tables.tasks = [];
    await performReparentRole(ctx, ME as any, { role_id: c.short_id, reports_to: { kind: "role", role_id: b._id } });
    await performRetireRole(ctx, ME as any, { role_id: b._id });
    expect((await db.get(c._id)).reports_to).toEqual({ kind: "role", role_id: a._id });
    expect((await db.get("conversations_c")).org_role_id).toBe(a._id);
    await performReparentRole(ctx, ME as any, { role_id: c.short_id, reports_to: { kind: "user", user_id: ME as any } });
    expect((await db.get("conversations_c")).org_role_id).toBeUndefined();
  });

  test("a plain member cannot reshape a team role; the host can", async () => {
    const db = fixtures();
    const ctx = ctxOf(db);
    const a = await performCreateRole(ctx, ME as any, { name: "A", handle: "aa", team_id: TEAM });
    await expect(performUpdateRole(ctx, MATE as any, { role_id: a._id, name: "Z" })).rejects.toThrow(/admin/);
    const renamed = await performUpdateRole(ctx, ME as any, { role_id: a._id, name: "Z" });
    expect(renamed.name).toBe("Z");
  });

  // A renamed role's decision cards still said they came from its old name:
  // they print the standing session's title, which kept the name it was seated under.
  test("a rename retitles the standing session still titled after the role, and leaves one a person retitled", async () => {
    const db = fixtures();
    const ctx = ctxOf(db);
    const a = await performCreateRole(ctx, ME as any, { name: "Head of Alignment", handle: "alignment", team_id: TEAM });
    const b = await performCreateRole(ctx, ME as any, { name: "Head of Deals", handle: "deals", team_id: TEAM });
    for (const [role, title] of [[a, "Head of Alignment"], [b, "My deals desk"]] as const) {
      await db.insert("anchors", { _id: `anchor-${role.handle}`, conversation_id: `conv-${role.handle}` });
      await db.insert("conversations", { _id: `conv-${role.handle}`, user_id: ME, team_id: TEAM, status: "active", title, title_is_custom: true, standing_role_id: role._id });
      await db.patch(role._id, { anchor_id: `anchor-${role.handle}` });
    }
    await performUpdateRole(ctx, ME as any, { role_id: a._id, name: "Constitution lead", handle: "constitution" });
    await performUpdateRole(ctx, ME as any, { role_id: b._id, name: "Deals lead" });
    expect((await db.get("conv-alignment")).title).toBe("Constitution lead");
    expect((await db.get("conv-deals")).title).toBe("My deals desk");
  });
});

describe("orgRoles.reparentSession + retire", () => {
  const conv = (over: Record<string, any> = {}) => ({
    _id: "c".repeat(32),
    session_id: "sess1",
    user_id: ME,
    team_id: TEAM,
    status: "active",
    title: "Fix auth",
    agent_type: "claude_code",
    message_count: 3,
    last_message_role: "assistant",
    updated_at: NOW - 60_000,
    ...over,
  });

  test("a role target sets org_role_id and leaves owners alone; retire clears it", async () => {
    const db = fixtures({ conversations: [conv()] });
    const ctx = ctxOf(db);
    const role = await performCreateRole(ctx, ME as any, { name: "A", handle: "aa", team_id: TEAM });
    const res = await performReparentSession(ctx, ME as any, { session_id: "c".repeat(32), target: { kind: "role", role_id: role.short_id } });
    expect(res.org_role_id).toBe(role._id);
    expect(db._tables.conversations[0].org_role_id).toBe(role._id);
    expect(db._tables.session_owners.length).toBe(0);

    const retired = await performRetireRole(ctx, ME as any, { role_id: role._id });
    expect(retired.status).toBe("retired");
    expect(retired.cleared).toBe(1);
    expect(db._tables.conversations[0].org_role_id).toBeUndefined();
  });

  test("a stranger to the session cannot file it; a team role refuses a session outside its team", async () => {
    const db = fixtures({ conversations: [conv({ user_id: MATE, is_private: true })] });
    const ctx = ctxOf(db);
    const personal = await performCreateRole(ctx, ME as any, { name: "P", handle: "pp" });
    // Not the runner, not an owner, and a personal role grants no reshape over MATE's row.
    await expect(performReparentSession(ctx, ME as any, { session_id: "c".repeat(32), target: { kind: "role", role_id: personal._id } }))
      .rejects.toThrow(/not one of its owners/);
    const other = await performCreateRole(ctx, MATE as any, { name: "Q", handle: "qq" });
    db._tables.conversations[0].team_id = undefined;
    const teamRole = await performCreateRole(ctx, ME as any, { name: "T", handle: "tt", team_id: TEAM });
    await expect(performReparentSession(ctx, MATE as any, { session_id: "c".repeat(32), target: { kind: "role", role_id: teamRole._id } }))
      .rejects.toThrow(/not in the role's team/);
    void other;
  });

  test("a user target goes through the owner path and clears the pointer", async () => {
    const db = fixtures({ conversations: [conv()] });
    const ctx = ctxOf(db);
    const role = await performCreateRole(ctx, ME as any, { name: "A", handle: "aa", team_id: TEAM });
    await performReparentSession(ctx, ME as any, { session_id: "c".repeat(32), target: { kind: "role", role_id: role._id } });
    const res = await performReparentSession(ctx, ME as any, { session_id: "c".repeat(32), target: { kind: "user", user_id: MATE as any } });
    expect(res.org_role_id).toBeNull();
    expect(db._tables.conversations[0].org_role_id).toBeUndefined();
    expect(db._tables.session_owners.map((r: any) => r.user_id)).toEqual([MATE]);
    expect(db._tables.conversations[0].owner_user_id).toBe(MATE);
  });

  // org-staffing.md S11: the ownership menu and the chart are one gesture.
  test("adding an owner re-homes the session under that person and clears the role pointer; the session is told once", async () => {
    const db = fixtures({ conversations: [conv()], session_owners: [{ _id: "so1", conversation_id: "c".repeat(32), user_id: ME, added_by: ME, added_at: 1 }] });
    const ctx = ctxOf(db);
    const role = await performCreateRole(ctx, ME as any, { name: "Growth", handle: "growth", team_id: TEAM });
    const filed = await performReparentSession(ctx, ME as any, { session_id: "sess1", target: { kind: "role", role_id: role._id } });
    expect(filed.reports_to).toMatchObject({ kind: "role", name: "Growth" });
    expect(filed.told).toEqual({ sessions: 1, roles: 0 });

    // `cast own`: Mate is added, keeps Me as an owner, and the chart follows Mate.
    const res = await performReparentSession(ctx, ME as any, { session_id: "sess1", target: { kind: "user", owners: ["mate@x.ai"], mode: "add" }, handoff: "Take it from here." });
    expect(res.org_role_id).toBeNull();
    expect(db._tables.conversations[0].org_role_id).toBeUndefined();
    expect(db._tables.session_owners.map((r: any) => r.user_id).sort()).toEqual([ME, MATE].sort());
    expect(db._tables.conversations[0].owner_user_id).toBe(MATE);
    expect(res.reports_to).toEqual({ kind: "user", user_id: MATE, name: "Mate" });
    expect(res.told).toEqual({ sessions: 1, roles: 0 });

    // The line rides the session message rail, from the acting person, with
    // the note: who made the change, and every owner its questions go to now.
    const pending = db._tables.pending_messages;
    expect(pending).toHaveLength(2);
    expect(pending[0].content).toBe(`<session-message from="unknown" name="Me" intent="inform">\nMe made Growth (@growth) this session's role. You now report to Growth (@growth): what you need from a person goes to it first, and \`cast send @growth\` reaches it.\n</session-message>`);
    expect(pending[1].content).toBe(`<session-message from="unknown" name="Me" intent="inform">\nMe added Mate as an owner of this session. Its owners are now Me and Mate: your questions and decisions go to both of them. Note handed to Mate with this session: "Take it from here."\n</session-message>`);
    expect(pending[1].from_user_id).toBe(ME);
    expect(pending[1].conversation_id).toBe("c".repeat(32));

    // A move that changes nothing tells nobody.
    const again = await performReparentSession(ctx, ME as any, { session_id: "sess1", target: { kind: "user", owners: ["mate@x.ai"], mode: "add" } });
    expect(again.told).toEqual({ sessions: 0, roles: 0 });
    expect(db._tables.pending_messages).toHaveLength(2);

    // Removing an owner is not a re-homing: Mate leaves, Me is the line again, and the session hears it.
    const gone = await performReparentSession(ctx, ME as any, { session_id: "sess1", target: { kind: "user", owners: ["mate@x.ai"], mode: "remove" } });
    expect(gone.removed).toEqual([MATE]);
    expect(db._tables.conversations[0].owner_user_id).toBe(ME);
    expect(gone.told).toEqual({ sessions: 1, roles: 0 });
  });

  // Review findings on S11.
  test("a standing agent's own thread cannot be filed under a role, by any door", async () => {
    const db = fixtures({ conversations: [conv({ standing_role_id: "role-x", anchor_id: "anchor-x" }), conv({ _id: "e".repeat(32), session_id: "sess-anchor", anchor_id: "anchor-y" })] });
    const ctx = ctxOf(db);
    const role = await performCreateRole(ctx, ME as any, { name: "Growth", handle: "growth", team_id: TEAM });
    for (const ref of ["sess1", "sess-anchor"]) {
      await expect(performReparentSession(ctx, ME as any, { session_id: ref, target: { kind: "role", role_id: role._id } })).rejects.toThrow(/standing agent's own thread/);
    }
    expect(db._tables.conversations.every((c: any) => c.org_role_id === undefined)).toBe(true);
    expect(db._tables.pending_messages).toHaveLength(0);
  });

  test("a chart drop on a person adds them and re-homes the session; the other owner stays", async () => {
    const db = fixtures({ conversations: [conv()], session_owners: [{ _id: "so1", conversation_id: "c".repeat(32), user_id: ME, added_by: ME, added_at: 1 }] });
    const res = await performReparentSession(ctxOf(db), ME as any, { session_id: "sess1", target: { kind: "user", user_id: MATE as any } });
    expect(res.removed).toEqual([]);
    expect(db._tables.session_owners.map((r: any) => r.user_id).sort()).toEqual([ME, MATE].sort());
    expect(db._tables.conversations[0].owner_user_id).toBe(MATE);
    expect(res.reports_to).toMatchObject({ kind: "user", user_id: MATE });
    // The picker's whole-set form still replaces.
    const set = await performReparentSession(ctxOf(db), ME as any, { session_id: "sess1", target: { kind: "user", owners: ["mate@x.ai"] } });
    expect(set.removed).toEqual([ME]);
  });

  test("a session too stale to wake is not woken for one sentence: the line waits and rides its next turn", async () => {
    const stale = Date.now() - 2 * 60 * 60 * 1000;
    const db = fixtures({ conversations: [conv({ updated_at: stale, inbox_killed_at: stale, inbox_stashed_at: stale })] });
    const ctx = ctxOf(db);
    const res = await performReparentSession(ctx, ME as any, { session_id: "sess1", target: { kind: "user", user_id: MATE as any }, note: "Yours now." });
    expect(res.told).toEqual({ sessions: 0, roles: 0, deferred: 1 });
    const row = db._tables.pending_messages[0];
    expect(row.status).toBe("held");
    expect(row.content).toContain("Me added Mate as an owner of this session. Me no longer owns it. Its owner is now Mate: your questions and decisions go to them. Yours now.");
    // Not resurrected, not bumped. The stash comes off: the new owner has
    // never seen the session and it must appear in their inbox. A kill stays
    // (cast restore is the gesture for that).
    const c = db._tables.conversations[0];
    expect(c.inbox_killed_at).toBe(stale);
    expect(c.inbox_stashed_at).toBeUndefined();
    expect(c.updated_at).toBe(stale);
    expect(c.has_pending_messages).toBeUndefined();
    // The next real message releases it, and it is the older row, so it reads first.
    const { enqueuePendingMessage } = await import("./pendingMessages");
    await enqueuePendingMessage(ctx, c, ME as any, { content: "pick this up", human: true });
    expect(db._tables.pending_messages.map((p: any) => p.status)).toEqual(["pending", "pending"]);
    expect(db._tables.pending_messages[0].content).toContain("Its owner is now Mate:");
  });

  test("a reparent to a role keeps the stash: the role triages and the row nests under it without anyone's eyes", async () => {
    const stale = Date.now() - 2 * 60 * 60 * 1000;
    const db = fixtures({ conversations: [conv({ updated_at: stale, inbox_stashed_at: stale, inbox_stash_hidden: true })] });
    const ctx = ctxOf(db);
    const role = await performCreateRole(ctx, ME as any, { name: "A", handle: "aa", team_id: TEAM });
    await performReparentSession(ctx, ME as any, { session_id: "sess1", target: { kind: "role", role_id: role._id } });
    const c = db._tables.conversations[0];
    expect(c.org_role_id).toBe(role._id);
    expect(c.inbox_stashed_at).toBe(stale);
    expect(c.inbox_stash_hidden).toBe(true);
  });

  test("the acting person's own session signs the line; a bot still cannot own", async () => {
    const BOT = "u".repeat(31) + "b";
    const db = fixtures({
      conversations: [conv(), conv({ _id: "d".repeat(32), session_id: "sess2", short_id: "jxactor" })],
      users: [{ _id: ME, name: "Me", email: "me@x.ai" }, { _id: MATE, name: "Mate", email: "mate@x.ai" }, { _id: BOT, name: "Anchor", is_bot: true }],
    });
    db._tables.team_memberships.push({ _id: "m3", user_id: BOT, team_id: TEAM, role: "member", joined_at: 1 });
    const ctx = ctxOf(db);
    const res = await performReparentSession(ctx, ME as any, { session_id: "sess1", target: { kind: "user", user_id: MATE as any }, from_session: "jxactor" });
    expect(res.told.sessions).toBe(1);
    expect(db._tables.pending_messages[0].content).toBe(`<session-message from="jxactor" name="Me" intent="inform">\nSession jxactor, running as Me, added Mate as an owner of this session. Me no longer owns it. Its owner is now Mate: your questions and decisions go to them.\n</session-message>`);
    await expect(performReparentSession(ctx, ME as any, { session_id: "sess1", target: { kind: "user", owners: ["Anchor"], mode: "add" } }))
      .rejects.toThrow(/agent account/);
  });

  test("a role move wakes the role with the same line and rides each hand as a passive fact", async () => {
    const db = fixtures({
      anchors: [{ _id: "anchor-g", scope_type: "team", team_id: TEAM, bot_user_id: "bot-g", host_user_id: ME, name: "Growth", status: "active", conversation_id: "standing-g", org_role_id: "role-g" }],
      conversations: [
        conv({ _id: "standing-g", session_id: "s-g", standing_role_id: "role-g", anchor_id: "anchor-g" }),
        conv({ _id: "hand-1", session_id: "s-h1", short_id: "jxhand1", org_role_id: "role-g" }),
        conv({ _id: "hand-2", session_id: "s-h2", short_id: "jxhand2", org_role_id: "role-g", status: "completed" }),
      ],
      org_roles: [
        { _id: "role-g", short_id: "or-1", scope_type: "team", team_id: TEAM, host_user_id: ME, name: "Growth", handle: "growth", scope: { project_ids: [], plan_ids: [] }, reports_to: { kind: "user", user_id: ME }, status: "active", anchor_id: "anchor-g", created_by: ME, created_at: 1, updated_at: 1 },
        { _id: "role-o", short_id: "or-2", scope_type: "team", team_id: TEAM, host_user_id: ME, name: "Ops", handle: "ops", scope: { project_ids: [], plan_ids: [] }, reports_to: { kind: "user", user_id: ME }, status: "active", created_by: ME, created_at: 1, updated_at: 1 },
      ],
    });
    const scheduled: any[] = [];
    const ctx: any = { db, scheduler: { runAfter: async (delay: number, _fn: any, args: any) => { scheduled.push({ delay, args }); } } };
    const moved = await performReparentRole(ctx, ME as any, { role_id: "or-1", reports_to: { kind: "role", role_id: "role-o" as any }, note: "Ops owns growth now." });
    expect(moved.reports_to).toEqual({ kind: "role", role_id: "role-o" });
    expect(db._tables.org_role_history.filter((h: any) => h.action === "move")).toHaveLength(1);
    expect(scheduled).toHaveLength(0);
    // A no-op move logs nothing.
    await performReparentRole(ctx, ME as any, { role_id: "or-1", reports_to: { kind: "role", role_id: "role-o" as any } });
    expect(db._tables.org_role_history.filter((h: any) => h.action === "move")).toHaveLength(1);
  });
});

describe("org.tree", () => {
  test("personal workspace: the caller alone, rows inside the window, anchors under anchors and foreign standing rows dropped", async () => {
    const anchorConv = "a".repeat(32);
    const db = fixtures({
      anchors: [
        { _id: "anchors_mine", scope_type: "user", scope_user_id: ME, host_user_id: ME, bot_user_id: "b".repeat(32), conversation_id: anchorConv, name: "Anchor", status: "active", created_at: 1 },
      ],
      conversations: [
        { _id: "1".repeat(32), session_id: "s1", user_id: ME, status: "active", title: "Fresh", agent_type: "claude_code", message_count: 1, last_message_role: "assistant", updated_at: NOW - 1000 },
        { _id: "2".repeat(32), session_id: "s2", user_id: ME, status: "active", title: "Stale", agent_type: "claude_code", message_count: 1, last_message_role: "assistant", updated_at: NOW - 31 * 24 * 60 * 60 * 1000 },
        { _id: anchorConv, session_id: "s3", user_id: ME, status: "active", title: "Anchor", agent_type: "claude_code", message_count: 1, last_message_role: "assistant", updated_at: NOW - 500, anchor_id: "anchors_mine" },
        // A standing row whose anchor is not in this workspace (decommissioned).
        { _id: "4".repeat(32), session_id: "s4", user_id: ME, status: "active", title: "Old anchor", agent_type: "claude_code", message_count: 1, last_message_role: "assistant", updated_at: NOW - 400, anchor_id: "anchors_gone" },
      ],
    });
    const tree = await computeOrgTree(ctxOf(db), ME as any, undefined, NOW);
    expect(tree.workspace.kind).toBe("user");
    expect(tree.people.map((p: any) => p.user_id)).toEqual([ME]);
    expect(tree.people[0]!.sessions.map((s: any) => s.title)).toEqual(["Fresh"]);
    expect(tree.anchors.length).toBe(1);
    expect(tree.anchors[0].short_id ?? null).toBeNull();
    expect(tree.anchors[0].state).toBeDefined();
  });


  test("files a session under its role, the rest under their owner, and counts subagents", async () => {
    const parentId = "p".repeat(32);
    const db = fixtures({
      conversations: [
        { _id: parentId, session_id: "s1", user_id: ME, team_id: TEAM, status: "active", title: "Lead", agent_type: "claude_code", message_count: 4, last_message_role: "assistant", updated_at: NOW - 1000 },
        { _id: "k".repeat(32), session_id: "s2", user_id: ME, team_id: TEAM, status: "active", title: "Kid", agent_type: "claude_code", message_count: 2, last_message_role: "assistant", updated_at: NOW - 500, is_subagent: true, parent_conversation_id: parentId },
        { _id: "o".repeat(32), session_id: "s3", user_id: MATE, team_id: TEAM, status: "active", title: "Mate's", agent_type: "codex", is_private: false, message_count: 1, last_message_role: "user", updated_at: NOW - 2000 },
        // Killed and dismissed rows never enter the tree.
        { _id: "x".repeat(32), session_id: "s4", user_id: ME, team_id: TEAM, status: "active", title: "Dead", agent_type: "claude_code", message_count: 1, last_message_role: "assistant", updated_at: NOW - 100, inbox_killed_at: NOW - 50 },
      ],
    });
    const ctx = ctxOf(db);
    const role = await performCreateRole(ctx, ME as any, { name: "Growth", handle: "growth", team_id: TEAM });
    await performReparentSession(ctx, ME as any, { session_id: parentId, target: { kind: "role", role_id: role._id } });
    // Telling the session (S11) stamps it with the wall clock; the tree is
    // computed at the fixture's NOW, so put the row back inside the window.
    db._tables.conversations.find((c: any) => c._id === parentId)!.updated_at = NOW - 1000;

    const tree = await computeOrgTree(ctx, ME as any, TEAM, NOW);
    expect(tree.workspace).toEqual({ kind: "team", id: TEAM, name: "Acme" });
    expect(tree.truncated).toBe(false);

    const growth = tree.roles.find((r: any) => r.handle === "growth")!;
    expect(growth.total).toBe(1);
    expect(growth.sessions[0].title).toBe("Lead");
    expect(growth.sessions[0].subagent_count).toBe(1);
    expect(growth.sessions[0].org_role_id).toBe(role._id);
    expect(["needs_input", "working", "done", "dormant", "idle"]).toContain(growth.sessions[0].state);

    const me = tree.people.find((p: any) => p.user_id === ME)!;
    expect(me.is_me).toBe(true);
    expect(me.role).toBe("admin");
    expect(me.total).toBe(0); // its one session moved under the role; the killed row is gone
    const mate = tree.people.find((p: any) => p.user_id === MATE)!;
    expect(mate.total).toBe(1);
    expect(mate.sessions[0].title).toBe("Mate's");
    expect(mate.counts[mate.sessions[0].state]).toBe(1);
    // The subagent is counted, never emitted.
    const all = [...tree.people, ...tree.roles].flatMap((n: any) => n.sessions.map((s: any) => s.title));
    expect(all).not.toContain("Kid");
  });
});

describe("org.tree people", () => {
  test("a standing agent's bot account is never a person row", async () => {
    const BOT = "u".repeat(31) + "b";
    const db = fixtures({ users: [{ _id: ME, name: "Me", email: "me@x.ai" }, { _id: MATE, name: "Mate", email: "mate@x.ai" }, { _id: BOT, name: "Anchor", is_bot: true, bot_kind: "anchor" }] });
    db._tables.team_memberships.push({ _id: "m3", user_id: BOT, team_id: TEAM, role: "member", joined_at: 1 });
    const tree = await computeOrgTree(ctxOf(db), ME as any, TEAM, NOW);
    expect(tree.people.map((p: any) => p.name).sort()).toEqual(["Mate", "Me"]);
  });
});

describe("org.tree standing state", () => {
  // The 07:00 scene (docs/architecture/org-roles-standing.md): the phone
  // shows the anchor's line, and each lead is coloured by its own declared
  // status, not by a tally of its hands. The tree therefore carries the
  // standing session's pinned state on the anchor row and on its role.
  const anchorConv = "a".repeat(32);
  const quietConv = "q".repeat(32);
  const ANCHOR = "anchors_growth";
  const QUIET = "anchors_infra";

  test("a role and its anchor carry the standing session's line, status and stamp; a quiet standing row is read directly", async () => {
    const db = fixtures({
      org_roles: [
        { _id: "role_growth", short_id: "or-1", scope_type: "team", team_id: TEAM, host_user_id: ME, name: "Growth", handle: "growth", scope: { project_ids: [], plan_ids: [] }, reports_to: { kind: "user", user_id: ME }, status: "active", created_by: ME, created_at: 1, updated_at: 1 },
        { _id: "role_infra", short_id: "or-2", scope_type: "team", team_id: TEAM, host_user_id: ME, name: "Infra", handle: "infra", scope: { project_ids: [], plan_ids: [] }, reports_to: { kind: "user", user_id: ME }, status: "active", anchor_id: QUIET, created_by: ME, created_at: 1, updated_at: 1 },
        { _id: "role_bare", short_id: "or-3", scope_type: "team", team_id: TEAM, host_user_id: ME, name: "Bare", handle: "bare", scope: { project_ids: [], plan_ids: [] }, reports_to: { kind: "user", user_id: ME }, status: "active", created_by: ME, created_at: 1, updated_at: 1 },
      ],
      anchors: [
        // Names its role; its standing row is recent, so the scan holds it.
        { _id: ANCHOR, scope_type: "team", team_id: TEAM, host_user_id: ME, bot_user_id: "b".repeat(32), conversation_id: anchorConv, org_role_id: "role_growth", name: "Growth lead", status: "active", created_at: 1 },
        // Named by its role only; its standing row is older than the scan
        // window, so the tree must read it directly.
        { _id: QUIET, scope_type: "team", team_id: TEAM, host_user_id: ME, bot_user_id: "c".repeat(32), conversation_id: quietConv, name: "Infra lead", status: "active", created_at: 1 },
      ],
      conversations: [
        { _id: anchorConv, session_id: "s1", user_id: ME, team_id: TEAM, status: "active", title: "Growth lead", agent_type: "claude_code", message_count: 3, last_message_role: "assistant", updated_at: NOW - 500, anchor_id: ANCHOR,
          thread_state: "Status: Rewriting the weekly review\nNext: post it Friday", thread_state_status: "working", thread_state_at: NOW - 400 },
        { _id: quietConv, session_id: "s2", user_id: ME, team_id: TEAM, status: "active", title: "Infra lead", agent_type: "claude_code", message_count: 3, last_message_role: "assistant", updated_at: NOW - 40 * 24 * 60 * 60 * 1000, anchor_id: QUIET,
          thread_state: "Rotating the prod key\nBlocked: needs the new key from Ashot", thread_state_status: "blocked", thread_state_at: NOW - 3_600_000 },
      ],
    });
    const tree = await computeOrgTree(ctxOf(db), ME as any, TEAM, NOW);

    const growthAnchor = tree.anchors.find((a: any) => a.anchor_id === ANCHOR)!;
    expect(growthAnchor.state_line).toBe("Rewriting the weekly review"); // the label is dropped, the line stays
    expect(growthAnchor.state_status).toBe("working");
    expect(growthAnchor.state_at).toBe(NOW - 400);

    const growth = tree.roles.find((r: any) => r.handle === "growth")!;
    expect(growth.standing).toEqual({
      conversation_id: anchorConv, short_id: undefined, state: growthAnchor.state,
      state_line: "Rewriting the weekly review", state_status: "working", state_at: NOW - 400,
    });

    // The quiet standing row never entered the scan, yet its role and anchor
    // still carry its state, and the role's colour is its own declared status.
    const infra = tree.roles.find((r: any) => r.handle === "infra")!;
    expect(infra.standing?.state_line).toBe("Rotating the prod key");
    expect(infra.standing?.state_status).toBe("blocked");
    expect(infra.standing?.state).toBeUndefined();
    expect(tree.anchors.find((a: any) => a.anchor_id === QUIET)!.state_status).toBe("blocked");

    // A role with no standing agent says so, rather than borrowing a hand's state.
    expect(tree.roles.find((r: any) => r.handle === "bare")!.standing).toBeNull();
  });

  test("an unknown status word and an empty pinned state read as absent", () => {
    expect(stateOf({ thread_state: "\n\n", thread_state_status: "purple" })).toEqual({ state_line: null, state_status: null, state_at: null });
    expect(stateOf(null)).toEqual({ state_line: null, state_status: null, state_at: null });
  });
});

// org.roles: the tree without anything a session touches (ct-53363). The
// inbox, the owners badge and the task board name roles; they must get the
// same role and seat rows as org.tree, and must not read a single session,
// because every session read makes the subscription re-run on that
// session's every write.
describe("org.roles", () => {
  const SESSION_FIELDS = ["counts", "sessions", "total"];
  const ANCHOR_LIVE_FIELDS = ["short_id", "state", "state_line", "state_status", "state_at"];
  const without = (row: any, keys: string[]) => Object.fromEntries(Object.entries(row).filter(([k]) => !keys.includes(k)));
  const world = () => fixtures({
    org_roles: [
      { _id: "role_growth", short_id: "or-1", scope_type: "team", team_id: TEAM, host_user_id: ME, name: "Growth", handle: "growth", scope: { project_ids: ["projects_a"], plan_ids: [] }, reports_to: { kind: "user", user_id: ME }, status: "active", created_by: ME, created_at: 1, updated_at: 1 },
      { _id: "role_infra", short_id: "or-2", scope_type: "team", team_id: TEAM, host_user_id: ME, name: "Infra", handle: "infra", scope: { project_ids: [], plan_ids: [] }, reports_to: { kind: "role", role_id: "role_growth" }, status: "active", anchor_id: "anchors_infra", created_by: ME, created_at: 1, updated_at: 1 },
      { _id: "role_old", short_id: "or-3", scope_type: "team", team_id: TEAM, host_user_id: ME, name: "Old", handle: "old", scope: { project_ids: [], plan_ids: [] }, reports_to: { kind: "user", user_id: ME }, status: "retired", created_by: ME, created_at: 1, updated_at: 1 },
    ],
    projects: [{ _id: "projects_a", user_id: ME, team_id: TEAM, workspace: `team:${TEAM}`, title: "Alpha", short_id: "pj-1" }],
    anchors: [
      { _id: "anchors_growth", scope_type: "team", team_id: TEAM, host_user_id: ME, bot_user_id: "b".repeat(32), conversation_id: "a".repeat(32), org_role_id: "role_growth", name: "Growth lead", status: "active", created_at: 1 },
      { _id: "anchors_infra", scope_type: "team", team_id: TEAM, host_user_id: ME, bot_user_id: "c".repeat(32), conversation_id: "q".repeat(32), name: "Infra lead", status: "active", created_at: 1 },
    ],
    conversations: [
      { _id: "a".repeat(32), session_id: "s1", user_id: ME, team_id: TEAM, status: "active", title: "Growth lead", agent_type: "claude_code", message_count: 3, last_message_role: "assistant", updated_at: NOW - 500, anchor_id: "anchors_growth", thread_state: "Busy", thread_state_status: "working", thread_state_at: NOW - 400 },
      { _id: "w".repeat(32), session_id: "s2", user_id: ME, team_id: TEAM, status: "active", title: "Work", agent_type: "claude_code", message_count: 2, last_message_role: "assistant", updated_at: NOW - 300, org_role_id: "role_growth" },
    ],
  });

  test("the same role and seat rows as org.tree, without the session fields", async () => {
    const db = world();
    const tree = await computeOrgTree(ctxOf(db), ME as any, TEAM, NOW);
    const roles = await computeOrgRoles(ctxOf(db), ME as any, TEAM, NOW);
    expect(roles.roles_only).toBe(true);
    expect(roles.workspace).toEqual(tree.workspace);
    expect(roles.roles.map((r: any) => r._id)).toEqual(tree.roles.map((r: any) => r._id));
    for (const r of roles.roles) {
      const twin = tree.roles.find((t: any) => t._id === r._id)!;
      expect(without(r, ["standing"])).toEqual(without(twin, [...SESSION_FIELDS, "standing"]));
      for (const k of SESSION_FIELDS) expect(k in r).toBe(false);
      // The standing session is named, never read: its live state comes
      // from the last full tree on the client.
      expect(r.standing).toEqual(twin.standing ? { conversation_id: twin.standing.conversation_id } : null);
    }
    expect(roles.anchors.map((a: any) => without(a, ANCHOR_LIVE_FIELDS))).toEqual(tree.anchors.map((a: any) => without(a, ANCHOR_LIVE_FIELDS)));
    // Members as identity: the same people, without presence or sessions.
    expect(roles.people).toEqual(tree.people.map((p: any) => without(p, ["presence", ...SESSION_FIELDS])));
    expect(roles.roles.find((r: any) => r.handle === "growth")!.scope_names.projects).toEqual([{ id: "projects_a", title: "Alpha", short_id: "pj-1" }]);
  });

  test("reads no session at all", async () => {
    const db = world();
    const tables: string[] = [];
    const watched = new Proxy(db, {
      get(target: any, prop: string) {
        if (prop === "query") return (table: string) => { tables.push(table); return target.query(table); };
        if (prop === "get") return (id: any) => { tables.push(`get:${String(id)}`); return target.get(id); };
        return target[prop];
      },
    });
    await computeOrgRoles(ctxOf(watched), ME as any, TEAM, NOW);
    expect(tables.filter((t) => t === "conversations" || t === "managed_sessions" || t === "messages")).toEqual([]);
    expect(tables.filter((t) => t.startsWith("get:") && (t.includes("a".repeat(32)) || t.includes("w".repeat(32))))).toEqual([]);
  });
});
