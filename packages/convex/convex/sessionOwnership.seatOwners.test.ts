import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { performCreateRole } from "./orgRoles";
import { listSessionOwnerIds, stampSeatOwners } from "./sessionOwners";
import { performApplyOwnersChange, performListOwners, performRemoveSessionOwner } from "./sessionOwnership";

// A role's own session is owned by whom the role reports to (S28). Adding a
// person there from the header makes them one of the role's managers, so the
// chart and the inbox stay in agreement (org-people.md P3).

const ADMIN = "u".repeat(31) + "a";
const LEAD = "u".repeat(31) + "l";
const TEAM = "teams_acme" as any;

function fixtures() {
  const member = (id: string, user: string, role = "member") => ({ _id: id, user_id: user, team_id: TEAM, role, joined_at: 1, visibility: "full" });
  return makeFakeDb({
    users: [{ _id: ADMIN, name: "Admin", email: "a@x.ai" }, { _id: LEAD, name: "Lead", email: "l@x.ai" }],
    team_memberships: [member("m1", ADMIN, "admin"), member("m2", LEAD)],
    teams: [{ _id: TEAM, name: "Acme", features: { org: true, session_owners: true, team_sessions: true } }],
    counters: [], org_roles: [], org_role_history: [], conversations: [], session_owners: [], session_team_owners: [], managed_sessions: [], messages: [],
    user_presence: [], pending_messages: [], devices: [], anchors: [], agent_tasks: [], docs: [], projects: [], plans: [], org_changes: [],
    session_owner_audit: [], notifications: [], session_decisions: [],
  });
}
const ctxOf = (db: any) => ({ db, scheduler: { runAfter: async () => null } }) as any;

async function seat() {
  const db = fixtures();
  const eng = await performCreateRole(ctxOf(db), ADMIN as any, { name: "eng", handle: "eng", team_id: TEAM, reports_to: { kind: "user", user_id: LEAD as any } });
  await db.insert("conversations", { _id: "conv_seat", short_id: "jxseat1", user_id: LEAD, team_id: TEAM, session_id: "s", status: "active", is_private: false, team_visibility: "full", standing_role_id: eng._id, anchor_id: "anchors_eng" } as any);
  await db.insert("anchors", { _id: "anchors_eng", conversation_id: "conv_seat", team_id: TEAM } as any);
  await db.patch(eng._id, { anchor_id: "anchors_eng" });
  await stampSeatOwners(ctxOf(db), "conv_seat" as any, await db.get(eng._id), ADMIN as any);
  return { db, eng };
}
const owners = async (db: any) => (await listSessionOwnerIds(ctxOf(db), "conv_seat" as any)).map(String).sort();

describe("owners of a role's own session", () => {
  test("adding myself makes me one of the role's managers and an owner; the drawn line stays", async () => {
    const { db, eng } = await seat();
    const result = await performApplyOwnersChange(ctxOf(db), ADMIN as any, { session_id: "jxseat1", add: ["me"] });
    expect(result.added.map(String)).toEqual([ADMIN]);
    expect(await owners(db)).toEqual([ADMIN, LEAD].sort());
    const role = await db.get(eng._id);
    expect(role.reports_to).toEqual({ kind: "user", user_id: LEAD });
    expect(role.also_reports_to).toEqual([{ kind: "user", user_id: ADMIN }]);
  });

  test("removing myself takes me off the managers; the last manager cannot be removed", async () => {
    const { db, eng } = await seat();
    await performApplyOwnersChange(ctxOf(db), ADMIN as any, { session_id: "jxseat1", add: ["me"] });
    await performRemoveSessionOwner(ctxOf(db), ADMIN as any, { session_id: "jxseat1", owner: "me" });
    expect(await owners(db)).toEqual([LEAD]);
    expect((await db.get(eng._id)).also_reports_to).toBeUndefined();
    await expect(performApplyOwnersChange(ctxOf(db), ADMIN as any, { session_id: "jxseat1", remove: [LEAD] })).rejects.toThrow("needs someone to report to");
  });

  test("moving it to a role or taking it over stays refused", async () => {
    const { db } = await seat();
    await expect(performApplyOwnersChange(ctxOf(db), ADMIN as any, { session_id: "jxseat1", take_over: true })).rejects.toThrow("own session");
  });

  test("only an admin of the role may edit its owners, so a member's menu offers nothing it would refuse", async () => {
    const { db } = await seat();
    expect((await performListOwners(ctxOf(db), ADMIN as any, "jxseat1") as any).can_edit).toBe(true);
    expect((await performListOwners(ctxOf(db), LEAD as any, "jxseat1") as any).can_edit).toBe(false);
    await expect(performApplyOwnersChange(ctxOf(db), LEAD as any, { session_id: "jxseat1", add: [ADMIN] })).rejects.toThrow();
  });
});
