// The ownership rule's readers on the server (org-staffing.md S26, S35): what
// a task or a session is working on, as contracts/orgLead ownerOf reads it,
// which sessions a role may take by the rule, and the hold a binding gives or
// takes. It also reads the people a role keeps and its agenda eligibility.
// A leaf over the db and the shared rule, so org.ts, orgInit.ts,
// orgRoles.ts, tasks.ts, plans.ts and orgLine.ts all import it without
// closing a cycle.

import { roleRunner } from "./seatPlace";
import type { Id } from "../_generated/dataModel";
import { coverDepth, isWholeWorkspaceRole, ownerOf, ownsWork, type OwnedWork } from "@codecast/shared/contracts/orgLead";
import { rolesInBoundary } from "./orgAccess";
import { priorityOfOwnSession } from "./prioritySessionRow";

type Ctx = { db: any; scheduler?: any };

// The work a task or a session is doing, as the ownership rule reads it
// (contracts/orgLead ownerOf, org-staffing.md S26): the plan it is filed
// under and the project it belongs to. A session's is its active task's,
// else its plan's. Its folder is not part of the work (S35): a session bound
// to nothing has no owner by the rule, whatever directory it runs in.
export async function taskWork(ctx: Ctx, t: { project_id?: any; plan_id?: any }): Promise<OwnedWork> {
  if (t.project_id || !t.plan_id) return { project_id: t.project_id, plan_id: t.plan_id };
  return { plan_id: t.plan_id, project_id: (await ctx.db.get(t.plan_id))?.project_id };
}

// `seen` caches rows across one caller's loop (a takeover reads 440 sessions
// bound to a handful of plans), so a plan or task is read once, not per session.
export async function sessionWork(ctx: Ctx, c: any, seen?: Map<string, any>): Promise<OwnedWork> {
  const get = async (id: any) => {
    if (!seen) return ctx.db.get(id);
    const key = String(id);
    if (!seen.has(key)) seen.set(key, await ctx.db.get(id));
    return seen.get(key);
  };
  const task = c.active_task_id ? await get(c.active_task_id) : null;
  if (task) return task.project_id || !task.plan_id ? { project_id: task.project_id, plan_id: task.plan_id } : { plan_id: task.plan_id, project_id: (await get(task.plan_id))?.project_id };
  const planId = c.active_plan_id ?? c.plan_ids?.[0];
  if (planId) return { plan_id: planId, project_id: (await get(planId))?.project_id };
  return {};
}

/** A session is bound when it names a task or a plan (S35 "bound"). */
export const isBoundSession = (c: any): boolean => !!(c.active_task_id || c.active_plan_id || (c.plan_ids ?? []).length);

// Of the candidate sessions, the ones `role` owns by the rule and may take
// (S26): sitting with no role, or with a wider role that also covers them. A
// whole workspace role never takes a session a narrower role covers, and a
// session a person filed under a role that does not cover it stays where
// they put it. `roles` is the boundary's roles as the change leaves them,
// `role` among them.
export async function sessionsOwnedBy<T extends { raw: any }>(ctx: Ctx, role: any, roles: any[], candidates: T[]): Promise<T[]> {
  const byId = new Map(roles.map((r) => [String(r._id), r]));
  const seen = new Map<string, any>();
  const out: T[] = [];
  for (const entry of candidates) {
    const c = entry.raw;
    if (c.org_role_id && String(c.org_role_id) === String(role._id)) continue;
    const work = await sessionWork(ctx, c, seen);
    if (!ownsWork(role, work, roles)) continue;
    const filed = c.org_role_id ? byId.get(String(c.org_role_id)) : null;
    if (c.org_role_id && (!filed || filed.status === "retired" || coverDepth(filed, work) < 0)) continue;
    out.push(entry);
  }
  return out;
}

// Of the tasks in `role`'s scope, the open ones it takes by the rule (S26):
// assigned to a wider live role that also covers them, and owned by `role`
// now. The reverse of a retire's hand back (tasks.handOpenTasksUpChain).
export async function tasksOwnedBy(ctx: Ctx, role: any, roles: any[], tasks: any[]): Promise<Array<{ task: any; from: any }>> {
  const byAssignee = new Map<string, any>();
  for (const r of roles) if (r.status !== "retired") { byAssignee.set(String(r._id), r); byAssignee.set(`agent:${r.handle}`, r); }
  const out: Array<{ task: any; from: any }> = [];
  for (const task of tasks) {
    if (task.status === "done" || task.status === "dropped") continue;
    const from = task.assignee ? byAssignee.get(String(task.assignee)) : null;
    if (!from || String(from._id) === String(role._id)) continue;
    const work = await taskWork(ctx, task);
    if (coverDepth(from, work) < 0 || !ownsWork(role, work, roles)) continue;
    out.push({ task, from });
  }
  return out;
}

// ── The hold a binding gives or takes (org-staffing.md S35) ─────────────────
//
// A role holds a session for two reasons only: it is BOUND to work the role
// owns, or a person or role FILED it there (`conversations.org_role_hold`).
// This is read whenever a session's binding changes (a task start, a task
// closed, a plan bound or unbound, a session created on a task) and says what
// the hold should become now:
// - `file`: it sits under no role and a lead owns its work, so the lead takes
//   it, held as bound.
// - `move`: it is held as bound and another lead now owns its work.
// - `release`: it is held as bound and no lead owns its work any more (the
//   binding ended, or only the whole workspace covers it), so it returns to
//   whoever started it.
// - `keep`: nothing changes. A session a person filed is never moved by a
//   binding; a standing session, a done one and a killed one stay put; a
//   session whose host is not the lead's stays with its host, as the takeover
//   leaves it (rehomeSessions).
export type HoldChange =
  | { kind: "keep"; why: string }
  | { kind: "file" | "move"; role: any }
  | { kind: "release"; from: any };

/** A role's standing session: its seat (an anchor's or a standing role's), not work it was handed. */
export const isStandingSession = (c: { standing_role_id?: unknown; anchor_id?: unknown }): boolean => !!(c.standing_role_id || c.anchor_id);

export async function holdChangeFor(ctx: Ctx, c: any): Promise<HoldChange> {
  if (!c) return { kind: "keep", why: "no session" };
  if (isStandingSession(c)) return { kind: "keep", why: "standing session" };
  // A priority's own session is its owner's, whatever team plan it binds (design doc pl-1202).
  if (await priorityOfOwnSession(ctx, c)) return { kind: "keep", why: "a priority's own session" };
  if (c.inbox_killed_at || c.status === "done" || c.status === "killed") return { kind: "keep", why: "done" };
  if (c.org_role_id && c.org_role_hold !== "bound") return { kind: "keep", why: "filed" };
  const roles = await rolesInBoundary(ctx, c.team_id ? { team_id: c.team_id } : { scope_user_id: c.user_id });
  const owner = ownerOf(await sessionWork(ctx, c), roles);
  const lead = owner.kind === "owner" && !isWholeWorkspaceRole(owner.role) ? owner.role : null;
  const hostOf = String(c.owner_user_id ?? c.user_id);
  const leadRunner = lead ? String(await roleRunner(ctx, lead)) : null;
  if (c.org_role_id) {
    if (lead && String(lead._id) === String(c.org_role_id)) return { kind: "keep", why: "still bound to its area" };
    if (lead && leadRunner === hostOf) return { kind: "move", role: lead };
    const from = roles.find((r) => String(r._id) === String(c.org_role_id)) ?? { _id: c.org_role_id };
    return { kind: "release", from };
  }
  if (!lead) return { kind: "keep", why: isBoundSession(c) ? "no lead owns its work" : "unbound" };
  if (leadRunner !== hostOf) return { kind: "keep", why: "another person's session" };
  return { kind: "file", role: lead };
}

/** A manager: a person or a role, the shape `org_roles.reports_to` uses. */
export type OrgParty = { kind: "user"; user_id: Id<"users"> } | { kind: "role"; role_id: Id<"org_roles"> };

export const partyKey = (p: OrgParty) => (p.kind === "user" ? `user:${p.user_id}` : `role:${p.role_id}`);

/** Everyone a member reports to, as stored: `managers`, else the one person
 *  a row from before it named. Keeps only managers still there: a person who
 *  left or a retired role reads as gone, so nothing chases deletes. */
export function managersOf(m: any, members: Set<string>, liveRoleIds: Set<string>): OrgParty[] {
  const raw: OrgParty[] = m?.managers ?? (m?.reports_to_user_id ? [{ kind: "user", user_id: m.reports_to_user_id }] : []);
  const seen = new Set<string>();
  return raw.filter((p) => {
    const k = partyKey(p);
    if (seen.has(k)) return false;
    seen.add(k);
    return p.kind === "role" ? liveRoleIds.has(String(p.role_id)) : String(p.user_id) !== String(m.user_id) && members.has(String(p.user_id));
  });
}

/** Every member of a team mapped to their managers (managersOf). A role's
 *  own list is not read here: it holds only the people whose goals the role
 *  keeps without them reporting to it (rolePeopleIds reads it). */
export function managersMap(memberships: any[], liveRoleIds: Set<string>, _roles?: any[]): Map<string, OrgParty[]> {
  const members = new Set(memberships.map((m) => String(m.user_id)));
  return new Map(memberships.map((m) => [String(m.user_id), managersOf(m, members, liveRoleIds)]));
}

/** The people a role keeps: everyone who reports to it (their managers name
 *  it), then everyone its own list names, whose goals it keeps without them
 *  reporting to it. */
export function rolePeopleIds(role: any, memberships: any[], roles: any[]): string[] {
  const live = new Set(roles.filter((r) => r.status !== "retired").map((r) => String(r._id)));
  const members = new Set(memberships.map((m) => String(m.user_id)));
  const out: string[] = [];
  for (const [uid, list] of managersMap(memberships, live, roles)) {
    if (list.some((p) => p.kind === "role" && String(p.role_id) === String(role._id))) out.push(uid);
  }
  if (live.has(String(role._id))) for (const u of role.reports_user_ids ?? []) if (members.has(String(u)) && !out.includes(String(u))) out.push(String(u));
  return out;
}

/** rolePeopleIds, read from the database: a team role's people from the
 *  memberships, a personal role's from its own list. */
export async function rolePeopleIdsOf(ctx: Ctx, role: any): Promise<string[]> {
  if (!role?.team_id) return (role?.reports_user_ids ?? []).map(String);
  const [memberships, roles] = await Promise.all([
    ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", role.team_id)).collect(),
    teamRolesOf(ctx, role.team_id),
  ]);
  return rolePeopleIds(role, memberships, roles);
}

export async function teamRolesOf(ctx: Ctx, teamId: Id<"teams">): Promise<any[]> {
  return ctx.db.query("org_roles").withIndex("by_team", (q: any) => q.eq("team_id", teamId)).collect();
}

/** An active role with people reporting to it has a morning agenda. */
export async function roleAgendaWanted(ctx: Ctx, role: any): Promise<boolean> {
  return role?.status === "active" && (await rolePeopleIdsOf(ctx, role)).length > 0;
}
