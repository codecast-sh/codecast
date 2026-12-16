import { internalMutation, mutation, query } from "./functions";
import { chainReaches, currentManagers, dropLegacyEntry, mayEditManagersAs, rolePeopleIds, writeManagers } from "./orgPeople";
import { roleRunner } from "./lib/seatPlace";
import { internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { applyPause, applyReactivate, applyResume, applyRunNow, applyTaskUpdate, cancelTasksOriginatingFrom, patchTask, ensureRoleEventTriggers, refreshArmedTriggerKind } from "./agentTasks";
import { insertTask } from "./lib/triggerInsert";
import { handRoleTriggersToRunner } from "./lib/agentTaskRows";
import { HEAD_OF_PEOPLE_JOB } from "@codecast/shared/contracts/headOfPeoplePrompt";
import { defaultAvatarFor, isAvatarKey } from "@codecast/shared/contracts/orgAvatars";
import { retiredFlowLine } from "@codecast/shared/contracts/flowPool";
import { DEFAULT_LINE_SLUG, LINE_SLUG_RE, andList, lineSlugOf, orgAuthorityGrantsError, authorityWords, orgEveryToMs, orgTenureError, type OrgAuthorityGrant } from "@codecast/shared/contracts/orgProposal";
import { WAKE_TUNE, briefBudget, briefOverBudgetMessage, msToEvery, roleWakeOf, wakeTuneRefusal, type RoleWake } from "@codecast/shared/contracts/rolePlaybook";
import { intervalMs } from "@codecast/shared/contracts/orgTemplateManifest";
import { standingDropRefusal } from "@codecast/shared/contracts/briefStanding";
import { EXECUTIVE_ASSISTANT_HANDLE, EXECUTIVE_ASSISTANT_NAME, leadScopeChange, type AssistantReach } from "@codecast/shared/contracts/orgLead";
import { EXECUTIVE_ASSISTANT_JOB } from "@codecast/shared/contracts/executiveAssistantPrompt";
import { roleIdentity } from "@codecast/shared/contracts/orgIdentity";
import { cleanCharacterName } from "@codecast/shared/contracts/sessionCharacter";
import { v } from "convex/values";
import { requireWorkspaceFeature } from "./lib/teamFeatureGuard";
import { Id } from "./_generated/dataModel";
import { getAuthenticatedActor, getAuthenticatedUserId } from "./pendingMessages";
import { nextShortId } from "./counters";
import { HEAD_OF_PEOPLE_HANDLE, isHeadOfPeopleRole, headOfPeopleIn, liveRolesByHandle, requireRole, resolveRoleRef, rolesInBoundary, userCanAccessRole, userCanAdminRole } from "./lib/orgAccess";
import { performRehomeSessions, performReparentSession, personName, roleMayHoldSession } from "./sessionOwnership";
import { sessionsOwnedBy } from "./lib/orgOwnership";
import { notifySessionAssigned, notifySessionOwnershipChanged } from "./sessionAssignmentNotifications";
import { callerFirst, findConversationByAnyRefWhere } from "./conversationSessionLookup";
import { recordAuthorityEvent } from "./lib/authorityEvents";

// The agent session that asked for a trust, cap or authority change, for its
// audit row; a reference that resolves to nothing records no actor session.
async function actorConversationFor(ctx: any, fromSession: string): Promise<{ actor_conversation_id?: Id<"conversations"> }> {
  const conv = await findConversationByAnyRefWhere(ctx, fromSession, () => true).catch(() => null);
  return conv ? { actor_conversation_id: conv._id } : {};
}
import { checkConversationAccess } from "./privacy";
import { canAccessPlan, canAccessProject, isTeamMember, workspaceForResource, workspaceKey } from "./lib/access";
import { charterPatch } from "./lib/orgCharter";
// Used inside handlers only: orgInit imports this module, and a cycle is safe
// for hoisted functions called at run time, never for values read at load.
import { takeOverSessionsSoon, takeoverPhrase } from "./orgInit";
import { performArchiveAll } from "./orgProposals";
import { reroutePendingDecisionsForConversation } from "./sessionDecisions";
import { handOpenTasksUpChain } from "./tasks";
import { EMPTY_SCOPE, isScopeless, keepsReportsInside, normalizeScope, outsideKeptArea, sameScope, scopeIds, scopeOutside, scopeOverlap, type PlanProjectOf, type Scope } from "./lib/orgScope";
import { areaMoves, areasOf, beginAreaHandoff, handOverAreaMoves, ownerSnapshot } from "./orgHandoff";
import { syncRoleAgenda } from "./orgAgenda";
import { syncInboxLook } from "./orgInbox";
import { roleMergeAllowance } from "./lib/regretRead";
import { announceSeating, decommissionAnchorRow, provisionStandingAgent, roleBootstrapOf, seatTitlePatch, userCanAdminAnchor, workspaceAnchorFor } from "./anchors";
import { clearHasPendingIfQuiet, enqueuePendingMessage, formatSessionMessage, tellRole, performSessionSend } from "./pendingMessages";
import { isFencedPendingMessage } from "./executionBindings";
import { byQueueOrder, queueOrder } from "./lib/sessionQueue";
import { standingReportsToFields } from "./lib/standingSeat";
import { stampSeatOwners } from "./sessionOwners";
import { doorArgs, sharedOwnersReads, withOwnersAudit } from "./lib/ownersAudit";
import { enqueueKillAndResume, resolveRestartTarget } from "./conversations";
import { performSetThreadState } from "./lib/threadStateWrite";
import { performReparentSessionToDevice } from "./devices";
import { ACTIVE_AGENT_STATUSES, isBootstrapPrompt, normalizeThreadState, parseThreadStateStatus } from "@codecast/shared/contracts";
import { siteUrl } from "./lib/siteUrl";
import { movedFields, type OrgLogFields } from "@codecast/shared/contracts/orgChange";
import { labelsOf, noteOrgChange, noteRoleChange, recordSubject, roleSubject, whereOfRecord, whereOfRole, withOrgChange } from "./lib/orgChangeLog";
import { capsFor, countersNow, roleStartsOnItsOwn, trustOf } from "./lib/orgCaps";
import { cliDocWriter, docRevision, writeDocBody } from "./lib/docBody";
import { defaultCharter, insertCharterDoc, roleCharterOf, writeRoleCharter } from "./lib/roleCharter";
import { DEVICE_ONLINE_MS } from "./deviceRouting";
import { COMPANY_REVIEW_EVERY_MS, COMPANY_REVIEW_PROMPT, COMPANY_REVIEW_TITLE, ROLE_CHECK_EVERY_MS, ROLE_CHECK_PROMPT, findRoleNeedsInputTrigger, findRoleRoutine, findRoleRoutineInAnyStatus, isLiveTrigger, liveRoutinesOf, roleRoutineFor } from "./lib/orgRoutine";
import { autonomyChangeWords, defaultTrustFor, switchFromStageWord, trustForSwitch } from "@codecast/shared/contracts/roleAutonomy";

// Org roles: named seats in the reporting structure (docs/architecture/
// org-roles.md S1, S2, S5). A role has no standing session in this slice; it is
// the node sessions and other roles report to, plus the scope it owns.
//
// Every mutation is a thin wrapper over a `perform*` function that takes the
// db and the caller, so the fake-db tests drive the same code the mutation
// runs. Access is the anchor rule (lib/orgAccess): a team role is visible to
// its members and reshaped by its host or a team admin; a personal role is its
// owner's alone.

export const HANDLE_RE = /^[a-z0-9-]{2,32}$/;
// Reparent walks up through role parents this far before calling it a cycle.
export const MAX_ROLE_DEPTH = 32;

type Ctx = { db: any; auth?: any };
type ReportsTo = { kind: "user"; user_id: Id<"users"> } | { kind: "role"; role_id: Id<"org_roles"> };

const reportsToValidator = v.union(
  v.object({ kind: v.literal("user"), user_id: v.id("users") }),
  v.object({ kind: v.literal("role"), role_id: v.id("org_roles") }),
);
const scopeValidator = v.object({ project_ids: v.array(v.id("projects")), plan_ids: v.array(v.id("plans")) });
// An Executive Assistant's reach (org-staffing.md S30), as the schema stores it.
const assistantValidator = v.union(
  v.object({ reach: v.literal("global") }),
  v.object({ reach: v.literal("team"), team_id: v.id("teams") }),
);
// Tenure as the CLI and a proposal carry it: refs are strings (pl-N, a
// project ref), resolved to ids by resolveTenure inside the boundary.
const tenureValidator = v.union(
  v.object({ kind: v.literal("standing") }),
  v.object({
    kind: v.literal("program"),
    ends: v.union(v.object({ plan: v.string() }), v.object({ project: v.string() }), v.object({ date: v.number() })),
    then: v.union(v.literal("retire"), v.literal("review")),
  }),
);

function requireHandle(handle: string): string {
  const h = handle.trim().toLowerCase();
  if (!HANDLE_RE.test(h)) throw new Error("Handle must be 2 to 32 characters of a-z, 0-9 and -");
  return h;
}

// The role lookup and its gate live in lib/orgAccess so the session
// reparent core (sessionOwnership.ts) can use them without importing this
// module. Re-exported for the callers that read them from here.
export { HEAD_OF_PEOPLE_HANDLE, isHeadOfPeopleRole, resolveRoleRef, rolesInBoundary };

// Two rows share an access boundary when they are the same team role space or
// the same personal space. A role may only report to a role in its boundary.
function sameBoundary(a: { team_id?: any; scope_user_id?: any }, b: { team_id?: any; scope_user_id?: any }): boolean {
  if (a.team_id || b.team_id) return !!a.team_id && !!b.team_id && a.team_id.toString() === b.team_id.toString();
  return !!a.scope_user_id && !!b.scope_user_id && a.scope_user_id.toString() === b.scope_user_id.toString();
}

// Handles are unique among the boundary's live roles: a retired role's handle
// is free to reuse, the way a retired seat's title is.
// The Head of People holds both its handle and the one it had before the
// rename (orgAccess.rolesByHandle), so no other role can take either, and an
// Executive Assistant never can: a lookup by them finds the Head of People alone.
async function handleTaken(ctx: Ctx, boundary: { team_id?: any; scope_user_id?: any }, handle: string, of: { _id?: any; assistant?: unknown } = {}): Promise<boolean> {
  if (of.assistant && isHeadOfPeopleRole({ handle })) return true;
  return (await liveRolesByHandle(ctx, boundary, handle)).some((r) => !of._id || r._id.toString() !== of._id.toString());
}

async function resolveReportsTo(ctx: Ctx, userId: Id<"users">, boundary: { team_id?: any; scope_user_id?: any }, target: ReportsTo): Promise<ReportsTo> {
  if (target.kind === "user") {
    // A person parent must be inside the boundary too: a team member for a
    // team role, the owner for a personal role. Otherwise the tree draws a
    // role whose parent is not in `people`.
    const inside = boundary.team_id
      ? await isTeamMember(ctx as any, target.user_id, boundary.team_id)
      : !!boundary.scope_user_id && target.user_id.toString() === boundary.scope_user_id.toString();
    if (!inside) throw new Error("A role can only report to a person in the same workspace");
    return { kind: "user", user_id: target.user_id };
  }
  const parent = await requireRole(ctx, userId, target.role_id.toString(), "access");
  if (!sameBoundary(boundary, parent)) throw new Error("A role can only report to a role in the same workspace");
  if (parent.status === "retired") throw new Error("That role is retired");
  return { kind: "role", role_id: parent._id };
}

// ── Scope (docs/architecture/scopes-and-feed.md F1) ──────────────────────────

export type ScopeOverlap = {
  role_id: Id<"org_roles">;
  short_id: string;
  handle: string;
  name: string;
  project_ids: string[];
  plan_ids: string[];
};

const boundaryKey = (seat: { team_id?: any; scope_user_id?: any }): string =>
  seat.team_id ? `team:${seat.team_id}` : `user:${seat.scope_user_id}`;

// The plan → project edge for every plan named by these scopes, read once.
export async function planProjectsOf(ctx: Ctx, scopes: Scope[]): Promise<PlanProjectOf> {
  const out: PlanProjectOf = new Map();
  for (const scope of scopes) {
    for (const id of scope.plan_ids) {
      const key = String(id);
      if (out.has(key)) continue;
      const plan = await ctx.db.get(id);
      out.set(key, plan?.project_id ? String(plan.project_id) : null);
    }
  }
  return out;
}

// Sibling overlap for one role: the roles reporting to the same parent that
// watch a project or plan this scope also watches. Allowed, shown as a warning.
export function overlapsAmong(role: { _id: any; reports_to: any; scope: Scope }, siblings: any[], planProjectOf: PlanProjectOf): ScopeOverlap[] {
  const parentKey = JSON.stringify(role.reports_to);
  const mine = scopeIds(role.scope);
  const out: ScopeOverlap[] = [];
  for (const other of siblings) {
    if (other._id.toString() === role._id.toString()) continue;
    if (JSON.stringify(other.reports_to) !== parentKey) continue;
    const shared = scopeOverlap(mine, scopeIds(other.scope), planProjectOf);
    if (shared.project_ids.length === 0 && shared.plan_ids.length === 0) continue;
    out.push({ role_id: other._id, short_id: other.short_id, handle: other.handle, name: other.name, ...shared });
  }
  return out;
}

async function scopeNames(ctx: Ctx, ids: { project_ids: string[]; plan_ids: string[] }): Promise<string[]> {
  const names: string[] = [];
  for (const id of ids.project_ids) names.push(`project ${(await ctx.db.get(id))?.title ?? id}`);
  for (const id of ids.plan_ids) names.push(`plan ${(await ctx.db.get(id))?.short_id ?? id}`);
  return names;
}

async function refuseOutside(ctx: Ctx, outside: { project_ids: string[]; plan_ids: string[] }, who: string): Promise<never> {
  throw new Error(`${who}: ${(await scopeNames(ctx, outside)).join(", ")}`);
}

// Validate a scope for `role`: every id resolves inside the role's boundary.
// Containment holds only where a role keeps its reports inside its area
// (lib/orgScope keepsReportsInside, off by default): then the result sits
// inside such a parent's scope, and every child still fits inside this role's
// when this role keeps them. Returns the normalized scope, the sibling
// overlaps to warn about, and the children whose work falls outside it.
export async function checkScope(
  ctx: Ctx,
  userId: Id<"users">,
  role: any,
  scope: Scope,
): Promise<{ scope: Scope; overlaps: ScopeOverlap[]; outside_children: Array<{ role_id: Id<"org_roles">; short_id: string; handle: string }> }> {
  const key = boundaryKey(role);
  for (const id of scope.project_ids) {
    const project = await ctx.db.get(id);
    if (!project || workspaceKey(workspaceForResource(project)) !== key || !(await canAccessProject(ctx as any, userId, project))) {
      throw new Error(`Project ${project?.title ?? id} is not in this workspace`);
    }
  }
  for (const id of scope.plan_ids) {
    const plan = await ctx.db.get(id);
    if (!plan || workspaceKey(workspaceForResource(plan)) !== key || !(await canAccessPlan(ctx as any, userId, plan))) {
      throw new Error(`Plan ${id} is not in this workspace`);
    }
  }
  const siblings = await rolesInBoundary(ctx, role);
  const parent = role.reports_to?.kind === "role" ? siblings.find((r) => r._id.toString() === role.reports_to.role_id.toString()) ?? null : null;
  const children = siblings.filter((r) => r.reports_to?.kind === "role" && r.reports_to.role_id.toString() === role._id.toString());
  const planProjectOf = await planProjectsOf(ctx, [scope, ...siblings.map((r) => r.scope)]);
  const next = normalizeScope(scope, planProjectOf);
  const nextIds = scopeIds(next);

  if (parent) {
    const outside = outsideKeptArea(parent, nextIds, planProjectOf);
    if (outside.project_ids.length || outside.plan_ids.length) {
      await refuseOutside(ctx, outside, `Outside the scope of @${parent.handle}, which this role reports to`);
    }
  }
  const outside_children: Array<{ role_id: Id<"org_roles">; short_id: string; handle: string }> = [];
  const keeps: string[] = [];
  if (!isScopeless(nextIds)) {
    for (const child of children) {
      const outside = scopeOutside(nextIds, scopeIds(child.scope), planProjectOf);
      if (!outside.project_ids.length && !outside.plan_ids.length) continue;
      outside_children.push({ role_id: child._id, short_id: child.short_id, handle: child.handle });
      keeps.push(`@${child.handle} looks after ${andList(await scopeNames(ctx, outside))}`);
    }
  }
  // A role that keeps its reports inside its area: the refusal names what
  // each report would lose and the two ways out.
  if (outside_children.length && keepsReportsInside(role)) {
    const one = outside_children.length === 1;
    const handles = andList(outside_children.map((c) => `@${c.handle}`));
    throw new Error(`${andList(keeps)}, and ${one ? "reports" : "they report"} to @${role.handle}, so @${role.handle} has to keep that work. Take it off ${handles}, or have ${one ? "it" : "them"} report to someone else, before this change can apply.`);
  }
  return { scope: next, overlaps: overlapsAmong({ ...role, scope: next }, siblings, planProjectOf), outside_children };
}

// A ref from the CLI: "project:<short id | id | title>" or "plan:<pl-N | id>",
// resolved inside the role's boundary.
export async function resolveScopeRef(ctx: Ctx, role: any, ref: string): Promise<{ kind: "project"; id: Id<"projects"> } | { kind: "plan"; id: Id<"plans"> }> {
  const m = /^(project|plan):(.+)$/.exec(ref.trim());
  if (!m) throw new Error(`Scope refs look like project:<ref> or plan:<ref>, not "${ref}"`);
  const kind = m[1] as "project" | "plan";
  const needle = m[2].trim();
  const table = kind === "project" ? "projects" : "plans";
  const key = boundaryKey(role);
  const inBoundary = (row: any) => !!row && workspaceKey(workspaceForResource(row)) === key;
  const byShort = await ctx.db.query(table).withIndex("by_short_id", (q: any) => q.eq("short_id", needle)).first();
  if (inBoundary(byShort)) return { kind, id: byShort._id };
  const id = typeof ctx.db.normalizeId === "function" ? ctx.db.normalizeId(table, needle) : needle;
  if (id) {
    const row = await ctx.db.get(id).catch(() => null);
    if (inBoundary(row)) return { kind, id: row._id };
  }
  if (kind === "project") {
    const rows: any[] = role.team_id
      ? await ctx.db.query("projects").withIndex("by_team_id", (q: any) => q.eq("team_id", role.team_id)).collect()
      : await ctx.db.query("projects").withIndex("by_user_id", (q: any) => q.eq("user_id", role.scope_user_id)).collect();
    const lc = needle.toLowerCase();
    const hits = rows.filter((r) => inBoundary(r) && r.title.toLowerCase().includes(lc));
    // A title named in full wins over titles that merely contain it: "test" is the "test" project, not also "issue-sync-test".
    const exact = hits.filter((r) => r.title.trim().toLowerCase() === lc);
    if (exact.length === 1) return { kind, id: exact[0]._id };
    if (hits.length === 1) return { kind, id: hits[0]._id };
    if (hits.length > 1) throw new Error(`"${needle}" matches ${hits.length} projects: ${hits.map((h) => h.short_id ?? h.title).join(", ")}`);
  }
  throw new Error(`No ${kind} "${needle}" in this workspace`);
}

// ── Tenure and avatar (org-staffing.md S10, S13) ────────────────────────────
export type TenureSpec =
  | { kind: "standing" }
  | { kind: "program"; ends: { plan: string } | { project: string } | { date: number }; then: "retire" | "review" };

/** A tenure spec (refs) → the stored tenure (ids). Validates the shape, then
 *  resolves a plan or project ref inside the boundary the way scope refs
 *  resolve; a date passes through. Throws on a bad shape or an unknown ref. */
export async function resolveTenure(ctx: Ctx, boundary: { team_id?: any; scope_user_id?: any }, spec: TenureSpec): Promise<any> {
  const fault = orgTenureError(spec);
  if (fault) throw new Error(fault);
  if (spec.kind === "standing") return { kind: "standing" };
  const e: any = spec.ends;
  if (e.date !== undefined) return { kind: "program", ends: { date: e.date }, then: spec.then };
  const which = e.plan !== undefined ? "plan" : "project";
  const ref = await resolveScopeRef(ctx, boundary, `${which}:${e[which]}`);
  return { kind: "program", ends: which === "plan" ? { plan: ref.id } : { project: ref.id }, then: spec.then };
}

/** A chosen avatar key, else the stable default for the handle. An empty
 *  string clears back to the default. */
export function normalizeAvatar(avatar: string | undefined, handle: string): string {
  if (avatar === undefined) return defaultAvatarFor(handle);
  const trimmed = avatar.trim();
  if (!trimmed) return defaultAvatarFor(handle);
  if (!isAvatarKey(trimmed)) throw new Error(`"${trimmed}" is not an avatar key (see shared/contracts/orgAvatars)`);
  return trimmed;
}

// `cast role scope <handle> --add project:<ref> --remove plan:<ref>`: edit the
// scope by refs, then run the update path with its rules and its log entry.
export async function performSetRoleScope(
  ctx: Ctx,
  userId: Id<"users">,
  args: { role_id: string; add?: string[]; remove?: string[]; from_session?: string; human_decision?: string; leave_sessions?: boolean },
): Promise<any> {
  const role = await requireRole(ctx, userId, args.role_id, "admin");
  const projects = new Set(role.scope.project_ids.map(String));
  const plans = new Set(role.scope.plan_ids.map(String));
  for (const ref of args.remove ?? []) {
    const r = await resolveScopeRef(ctx, role, ref);
    (r.kind === "project" ? projects : plans).delete(String(r.id));
  }
  for (const ref of args.add ?? []) {
    const r = await resolveScopeRef(ctx, role, ref);
    (r.kind === "project" ? projects : plans).add(String(r.id));
  }
  return performUpdateRole(ctx, userId, {
    role_id: args.role_id,
    scope: { project_ids: Array.from(projects) as any, plan_ids: Array.from(plans) as any },
    from_session: args.from_session,
    human_decision: args.human_decision,
    leave_sessions: args.leave_sessions,
  });
}

export async function performCreateRole(
  ctx: Ctx,
  userId: Id<"users">,
  args: CreateRoleArgs,
): Promise<any> {
  return withOrgChange(ctx, userId, { kind: "role" }, () => performCreateRoleCore(ctx, userId, args));
}

export type CreateRoleArgs = {
  name: string; handle: string; team_id?: Id<"teams">; scope?: Scope; reports_to?: ReportsTo; charter?: string; review_backend?: string; tenure?: TenureSpec; avatar?: string; host_user_id?: Id<"users">;
  /** The person like name (org-staffing.md S30); absent, the role wears its face's character name. */
  given_name?: string;
  /** An Executive Assistant (S30): what it reaches. An assistant owns no work, so a scope is refused. */
  assistant?: AssistantReach;
  /** False when the caller runs the knowledge handoff itself (a split, S34):
   *  by default a role born onto an area takes its lines from the role that
   *  owned it (S32). */
  handoff?: boolean;
};

async function performCreateRoleCore(
  ctx: Ctx,
  userId: Id<"users">,
  args: CreateRoleArgs,
): Promise<any> {
  const name = args.name.trim();
  if (!name) throw new Error("A role needs a name");
  const handle = requireHandle(args.handle);
  const boundary = args.team_id
    ? { scope_type: "team" as const, team_id: args.team_id }
    : { scope_type: "user" as const, scope_user_id: userId };
  // Creating inside a team is a member's act; the creator becomes the host.
  if (args.team_id && !(await userCanAccessRole(ctx, userId, { team_id: args.team_id }))) {
    throw new Error("You are not a member of that team");
  }
  if (await handleTaken(ctx, boundary, handle, { assistant: args.assistant })) throw new Error(`Handle @${handle} is already taken in this workspace`);
  const reports_to = await resolveReportsTo(ctx, userId, boundary, args.reports_to ?? { kind: "user", user_id: userId });
  // Standing or program (S10) and the face (S13): tenure refs resolve to ids
  // inside the boundary; the avatar defaults to the handle's own face.
  const tenure = args.tenure ? await resolveTenure(ctx, { team_id: args.team_id, scope_user_id: args.team_id ? undefined : userId }, args.tenure) : undefined;
  const avatar = normalizeAvatar(args.avatar, handle);
  const now = Date.now();
  // A role born with a scope ("Add a lead" on a project page) obeys the same
  // containment rule as an edit; overlaps are the caller's to show.
  if (args.assistant && args.scope && !isScopeless(args.scope)) throw new Error("An Executive Assistant owns no area: it names no scope");
  if (args.assistant?.reach === "team" && !(await userCanAccessRole(ctx, userId, { team_id: args.assistant.team_id as Id<"teams"> }))) {
    throw new Error("You are not a member of the team that Executive Assistant would reach");
  }
  const scope = args.scope && !isScopeless(args.scope)
    ? (await checkScope(ctx, userId, { _id: "new", ...boundary, reports_to, scope: EMPTY_SCOPE }, args.scope)).scope
    : EMPTY_SCOPE;
  // Who owned the new role's areas until now (org-staffing.md S32): a lead
  // hired onto an area takes it from a wider role, whose lines come along.
  const bornAreas = areasOf([{ scope }]);
  const ownersBefore = bornAreas.length && args.handoff !== false ? await ownerSnapshot(ctx, boundary, bornAreas) : null;
  const given_name = cleanCharacterName(args.given_name) ?? undefined;
  // The host is whoever runs the role's session. A role named on a session a
  // teammate runs (R2) is hosted by that teammate, not by the admin who
  // accepted it: the standing session runs under its runner's token, and a
  // host who is someone else makes the role's own writes read as that
  // person's and its takeover move the wrong person's sessions.
  const host = args.host_user_id ?? userId;
  if (String(host) !== String(userId) && !(args.team_id && await isTeamMember(ctx as any, host, args.team_id))) {
    throw new Error("A role's host must be a member of its team");
  }
  const short_id = await nextShortId(ctx.db, "or");
  const id = await ctx.db.insert("org_roles", {
    short_id,
    ...boundary,
    host_user_id: host,
    name,
    handle,
    scope,
    reports_to,
    status: "active",
    review_backend: normalizeBackend(args.review_backend),
    // The switch (org-staffing.md S23.1): on for every role a person hires.
    trust: defaultTrustFor({ handle }),
    tenure,
    avatar,
    ...(given_name ? { given_name } : {}),
    ...(args.assistant ? { assistant: args.assistant } : {}),
    created_by: userId,
    created_at: now,
    updated_at: now,
  });
  // The charter's one home is its doc (lib/roleCharter), made with the role.
  const { scopeNames, parentName } = await roleBootstrapOf(ctx, await ctx.db.get(id));
  const charter = args.charter?.trim() || defaultCharter({ name }, scopeNames, parentName);
  await ctx.db.patch(id, { charter_doc_id: await insertCharterDoc(ctx, userId, { name, team_id: args.team_id }, charter) });
  const created = await ctx.db.get(id);
  await noteRoleChange(ctx, userId, "role", null, { ...created, charter });
  // The practical face (S13): drawn after the hire commits, so the generator
  // sees the role and every sibling icon as they stand.
  await (ctx as any).scheduler?.runAfter(0, internal.roleIcons.generateForRole, { role_id: id });
  if (ownersBefore) await handOverAreaMoves(ctx, userId, areaMoves(bornAreas, ownersBefore, await ownerSnapshot(ctx, boundary, bornAreas)), "scope");
  return created;
}

type UpdateRoleArgs = { role_id: string; name?: string; given_name?: string | null; handle?: string; scope?: Scope; charter?: string; status?: "active" | "paused" | "retired"; tenure?: TenureSpec; avatar?: string; from_session?: string; review_backend?: string; api_token?: string; human_decision?: string; leave_sessions?: boolean };

// One role update is one row of the org log (org-staffing.md S21): the fields
// that moved, with the takeover a gained scope ran folded into the same row.
export async function performUpdateRole(ctx: Ctx, userId: Id<"users">, args: UpdateRoleArgs): Promise<any> {
  return withOrgChange(ctx, userId, { door: args.from_session || args.api_token ? "cli" : "settings", gesture: args.from_session || args.api_token ? "command" : "save" }, () => updateRole(ctx, userId, args));
}

async function updateRole(
  ctx: Ctx,
  userId: Id<"users">,
  args: UpdateRoleArgs,
): Promise<any> {
  const role = await requireRole(ctx, userId, args.role_id, "admin");
  // A retired seat is closed: its handle may already belong to a live role
  // and its area has fallen back (org-staffing.md S26). Create a new one.
  if (role.status === "retired") throw new Error("That role is retired");
  // Tenure (S10) and the avatar (S13) are set freely at create and edited
  // the same way here: the host sets whether a seat is standing or a
  // program, like its name.
  // Retiring through update is the retire path: sessions must fall back to
  // their owners, not keep pointing at a hidden seat.
  if (args.status === "retired") return performRetireRole(ctx, userId, { role_id: args.role_id });
  const patch: Record<string, any> = { updated_at: Date.now() };
  if (args.review_backend !== undefined) patch.review_backend = normalizeBackend(args.review_backend);
  if (args.tenure !== undefined) patch.tenure = await resolveTenure(ctx, role, args.tenure);
  if (args.avatar !== undefined) { const t = args.avatar.trim(); patch.avatar = t ? normalizeAvatar(t, role.handle) : defaultAvatarFor(role.handle); }
  if (args.name !== undefined) {
    const name = args.name.trim();
    if (!name) throw new Error("A role needs a name");
    patch.name = name;
  }
  // The person like name (S30): a cleared one falls back to the face's
  // character name, so the role is never nameless.
  if (args.given_name !== undefined) patch.given_name = cleanCharacterName(args.given_name) ?? undefined;
  if (args.handle !== undefined) {
    const handle = requireHandle(args.handle);
    // The switch ceiling and the one seat per company rule both key on the
    // handle (org-staffing.md S6), so the seat keeps it: retire or hire.
    if (handle !== role.handle && (isHeadOfPeopleRole(role) || handle === HEAD_OF_PEOPLE_HANDLE)) {
      throw new Error("The Head of People keeps its handle: retire it with cast role retire, or hire one with cast org staff");
    }
    if (handle !== role.handle && (await handleTaken(ctx, role, handle, role))) {
      throw new Error(`Handle @${handle} is already taken in this workspace`);
    }
    patch.handle = handle;
    if (handle !== role.handle) patch.previous_handles = [...(role.previous_handles ?? []).filter((h: string) => h !== role.handle && h !== handle), role.handle];
  }
  let overlaps: ScopeOverlap[] | undefined;
  // Reports whose work this scope no longer covers: allowed on an open org,
  // and said back so the edit's caller can show it.
  let reports_outside: Array<{ role_id: Id<"org_roles">; short_id: string; handle: string }> = [];
  const before = JSON.stringify(scopeIds(role.scope));
  if (args.scope !== undefined) {
    const checked = await checkScope(ctx, userId, role, args.scope);
    if (!sameScope(scopeIds(checked.scope), scopeIds(role.scope))) patch.scope = checked.scope;
    overlaps = checked.overlaps;
    reports_outside = checked.outside_children;
  }
  if (args.status !== undefined) patch.status = args.status;
  // The charter is its doc's text (lib/roleCharter): the edit writes the doc,
  // and the log reads the text before and after.
  const charterBefore = args.charter !== undefined ? await roleCharterOf(ctx, role) : undefined;
  if (args.charter !== undefined) {
    const created = await writeRoleCharter(ctx as any, userId, role, args.charter, args.from_session);
    if (created) patch.charter_doc_id = created;
  }
  // The areas this edit touches, and who owned each before it (S32).
  const touched = patch.scope ? areasOf([role, { scope: patch.scope }]) : [];
  const ownersBefore = touched.length ? await ownerSnapshot(ctx, role, touched) : null;
  await ctx.db.patch(role._id, patch);
  // The standing session is titled after the role at seating: a rename carries
  // it along, unless a person has titled that thread something else since.
  if (patch.name && patch.name !== role.name) {
    const standing = await standingConversationOf(ctx, role);
    if (standing && standing.title === role.name) await ctx.db.patch(standing._id, { title: patch.name, updated_at: patch.updated_at });
  }
  const handoffs = ownersBefore ? await handOverAreaMoves(ctx, userId, areaMoves(touched, ownersBefore, await ownerSnapshot(ctx, role, touched)), "scope") : [];
  // The log entry (F1): the charter is free text in this slice, so the edit
  // lands as a task_history style row on the role until it becomes a doc.
  if (patch.scope) {
    await ctx.db.insert("org_role_history", {
      role_id: role._id,
      user_id: userId,
      actor_type: "user",
      action: "scope",
      field: "scope",
      old_value: before,
      new_value: JSON.stringify(scopeIds(patch.scope)),
      created_at: patch.updated_at,
    });
  }
  const updated = await ctx.db.get(role._id);
  const charterAfter = charterBefore !== undefined ? await roleCharterOf(ctx, updated) : undefined;
  await noteRoleChange(ctx, userId, patch.scope ? "scope" : "role_edit", { ...role, charter: charterBefore }, { ...updated, charter: charterAfter });
  // A live role that GAINS scope takes over the sessions in it that report to
  // its host and to no role (org-roles-run-work.md R1). Here, in the one role
  // update, so every door that widens a scope inherits the takeover and the
  // person's one edit (`leave_sessions`): the editor in Settings, `cast role
  // scope`, a project's lead, an initiative's owner, a move. A door that
  // called the takeover beside this write is a door that can forget it, and
  // Settings did: its edit never moved a session.
  const was = scopeIds(role.scope);
  const gained = !!patch.scope && (scopeIds(patch.scope).project_ids.some((id) => !was.project_ids.includes(id)) || scopeIds(patch.scope).plan_ids.some((id) => !was.plan_ids.includes(id)));
  const took = gained ? await takeOverSessionsSoon(ctx, userId, role._id, { leave: args.leave_sessions }) : null;
  return { ...updated, ...(overlaps ? { overlaps } : {}), ...(reports_outside.length ? { reports_outside } : {}), ...(took ? { took_over: { ...took, phrase: takeoverPhrase(updated.handle, took, true) } } : {}), ...(handoffs.length ? { handoffs } : {}) };
}


export async function performReparentRole(
  ctx: Ctx,
  userId: Id<"users">,
  args: { role_id: string; reports_to: ReportsTo; note?: string; from_session?: string },
): Promise<any> {
  return withOrgChange(ctx, userId, { kind: "move" }, () => performReparentRoleCore(ctx, userId, args));
}

async function performReparentRoleCore(
  ctx: Ctx,
  userId: Id<"users">,
  args: { role_id: string; reports_to: ReportsTo; note?: string; from_session?: string },
): Promise<any> {
  const role = await requireRole(ctx, userId, args.role_id, "admin");
  const reports_to = await resolveReportsTo(ctx, userId, role, args.reports_to);
  if (reports_to.kind === "role") {
    const parent = await ctx.db.get(reports_to.role_id);
    if (await chainReaches(ctx, role.team_id, reports_to, { kind: "role", role_id: role._id })) {
      throw new Error(`Cycle: ${parent.short_id} already reports to ${role.short_id}`);
    }
    // Containment (F1) holds across a move too, under a parent that keeps
    // its reports inside its area: the role's scope must fit inside it.
    const planProjectOf = await planProjectsOf(ctx, [role.scope, parent.scope]);
    const outside = outsideKeptArea(parent, scopeIds(role.scope), planProjectOf);
    if (outside.project_ids.length || outside.plan_ids.length) {
      await refuseOutside(ctx, outside, `Outside the scope of @${parent.handle}`);
    }
  } else if (await chainReaches(ctx, role.team_id, reports_to, { kind: "role", role_id: role._id })) {
    // A person may report to a role (org-people.md P2): a role cannot move
    // under someone who already reports up to it.
    throw new Error(`Cycle: that person already reports up to @${role.handle}`);
  }
  const now = Date.now();
  // The move lands in the role's history: org.health reads the newest row as
  // last_move_at for the stability cooldown. A no-op reparent logs nothing,
  // so it does not restart the clock. Read the old value before the patch.
  const before = role.reports_to;
  const same = before?.kind === reports_to.kind
    && String(reports_to.kind === "role" ? before.role_id : before.user_id) === String(reports_to.kind === "role" ? reports_to.role_id : reports_to.user_id);
  // A move redraws one line and keeps the role's other managers (org-people.md
  // P3); the new line leaves the others' list if it was there.
  const also = (role.also_reports_to ?? []).filter((p: ReportsTo) => !samePartyRef(p, reports_to));
  await ctx.db.patch(role._id, { reports_to, also_reports_to: also.length ? also : undefined, updated_at: now });
  if (!same) {
    await ctx.db.insert("org_role_history", {
      role_id: role._id,
      user_id: userId,
      actor_type: "user",
      action: "move",
      field: "reports_to",
      old_value: JSON.stringify(before),
      new_value: JSON.stringify(reports_to),
      created_at: now,
    });
  }
  const moved = await ctx.db.get(role._id);
  await stampStandingReportsTo(ctx, moved, userId);
  await noteRoleChange(ctx, userId, "move", role, moved, { door: args.from_session ? "cli" : "chart", gesture: args.from_session ? "command" : "drag" });
  return moved;
}

const samePartyRef = (a: ReportsTo, b: ReportsTo) =>
  a.kind === b.kind && String(a.kind === "user" ? a.user_id : a.role_id) === String(b.kind === "user" ? (b as any).user_id : (b as any).role_id);

export const MAX_ROLE_MANAGERS = 6;

/**
 * Set everyone a role reports to, all equal (org-people.md P3): the first is
 * the line the chart draws it on (`reports_to`), the rest `also_reports_to`.
 * Each is inside the role's workspace, none closes a loop through people or
 * roles, and the standing session's owners become every person among them.
 */
export async function performSetRoleManagers(
  ctx: Ctx,
  userId: Id<"users">,
  args: { role_id: string; managers: ReportsTo[]; note?: string; from_session?: string },
): Promise<any> {
  return withOrgChange(ctx, userId, { kind: "move" }, async () => {
    const role = await requireRole(ctx, userId, args.role_id, "admin");
    const list = args.managers.filter((p, i) => args.managers.findIndex((q) => samePartyRef(p, q)) === i);
    if (!list.length) throw new Error("A role reports to at least one person or role");
    if (list.length > MAX_ROLE_MANAGERS) throw new Error(`A role reports to at most ${MAX_ROLE_MANAGERS} managers`);
    const extras: ReportsTo[] = [];
    for (const p of list.slice(1)) {
      const resolved = await resolveReportsTo(ctx, userId, role, p);
      if (resolved.kind === "role" && String(resolved.role_id) === String(role._id)) throw new Error("A role cannot report to itself");
      if (await chainReaches(ctx, role.team_id, resolved, { kind: "role", role_id: role._id })) throw new Error(`Cycle: that manager already reports up to @${role.handle}`);
      extras.push(resolved);
    }
    const before = role.also_reports_to ?? [];
    const changed = before.length !== extras.length || extras.some((p) => !before.some((q: ReportsTo) => samePartyRef(p, q)));
    await ctx.db.patch(role._id, { also_reports_to: extras.length ? extras : undefined });
    if (changed) {
      await ctx.db.insert("org_role_history", {
        role_id: role._id, user_id: userId, actor_type: "user", action: "move", field: "also_reports_to",
        old_value: JSON.stringify(before), new_value: JSON.stringify(extras), created_at: Date.now(),
      });
    }
    const moved = await performReparentRoleCore(ctx, userId, { role_id: args.role_id, reports_to: list[0], note: args.note, from_session: args.from_session });
    // The core keeps the others; put back the exact list asked for.
    const others = extras.filter((p) => !samePartyRef(p, moved.reports_to));
    await ctx.db.patch(role._id, { also_reports_to: others.length ? others : undefined });
    const final = await ctx.db.get(role._id);
    await stampStandingReportsTo(ctx, final, userId);
    return final;
  });
}

export type UnseatChoice = "keep" | "retire";

const RETIRE_FALLBACK_NOTE = "The role that looked after this area was retired. This role looks after it now.";

// `fall_back: false` is the reset's (S27): the area goes to no other role, so
// every session returns to its owner.
// `handoff` (org-staffing.md S32): "wait" (default) begins the knowledge
// handoff to the roles that inherit the area and retires when it completes
// or its deadline passes; "skip" retires now; "done" is the handoff's own
// call once it has completed.
type RetireArgs = { role_id: string; standing_session?: UnseatChoice; fall_back?: boolean; handoff?: "wait" | "skip" | "done" };

export async function performRetireRole(ctx: any, userId: Id<"users">, args: RetireArgs): Promise<any> {
  return withOrgChange(ctx, userId, { kind: "retire" }, () => performRetireRoleCore(ctx, userId, args));
}

async function performRetireRoleCore(ctx: any, userId: Id<"users">, args: RetireArgs): Promise<any> {
  const role = await requireRole(ctx, userId, args.role_id, "admin");
  if (role.status === "retired") return { ...role, cleared: 0, sessions_released: 0, rehomed: 0, interrupted: 0, cancelled_triggers: 0, standing_session: "kept" };
  const now = Date.now();
  // A retire waits for the knowledge handoff (S32) when the area moves to
  // another live role: the heirs get the lines now, the outgoing role gets a
  // trigger to hand over the rest, and the seat comes down when that lands
  // or the deadline passes (orgHandoff.closeHandoff calls back with "done").
  if ((args.handoff ?? "wait") === "wait" && args.fall_back !== false) {
    if (role.handing_over?.retire) return { ...role, deferred: true, handoff: role.handing_over, cleared: 0, sessions_released: 0, rehomed: 0, interrupted: 0, cancelled_triggers: 0, standing_session: "kept" };
    const areas = areasOf([role]);
    if (areas.length) {
      const moves = areaMoves(areas, await ownerSnapshot(ctx, role, areas), await ownerSnapshot(ctx, role, areas, role));
      const begun = await beginAreaHandoff(ctx, userId, role, moves, "retire", { now, retire: { standing_session: args.standing_session } });
      if (begun) {
        await noteRoleChange(ctx, userId, "role_edit", role, await ctx.db.get(role._id), { effects: { handoff: { reason: "retire", deadline: begun.deadline, receivers: begun.receivers } } as any });
        return { ...(await ctx.db.get(role._id)), deferred: true, handoff: begun, cleared: 0, sessions_released: 0, rehomed: 0, interrupted: 0, cancelled_triggers: 0, standing_session: "kept" };
      }
    }
  }
  if (role.handing_over) await ctx.db.patch(role._id, { handing_over: undefined });
  // Unseating the head of people (org-staffing.md S16) keeps the workspace's
  // standing agent by default: the person is never left without the
  // assistant they had. Any other seat goes down with its role unless asked
  // to stay.
  const keepStanding = (args.standing_session ?? (isHeadOfPeopleRole(role) ? "keep" : "retire")) === "keep";
  // Live hands hear it first (before org_role_id is cleared, or handsOf finds
  // nothing): stop at a safe point; the session now reports to its owner.
  const interrupted = await interruptHands(ctx, role, userId, "role-retired",
    `Your role ${role.name} (@${role.handle}) was retired. Stop at a safe point, pin your state with cast state, and end your turn. This session now reports to the role that looks after its area, or to its owner.`);
  // The standing session goes down with the seat: its routines are cancelled
  // (or they would fire into a dead role and spend the host's account), its
  // held and pending turns dropped, its anchor decommissioned (kill command,
  // status completed, bot off the team roster).
  // Kept (S16), the thread is the assistant the person had before the hire:
  // only the seat's own routine goes, every trigger they armed on it stays,
  // and a held note is delivered as written.
  let cancelledTriggers = 0;
  const standing = await standingConversationOf(ctx, role);
  // What the org log needs to put this back (org-staffing.md S21), read
  // before the writes below change it: the routines that are live on the
  // seat, and the open tasks the role holds.
  const liveRoutines: any[] = standing ? (await ctx.db.query("agent_tasks").withIndex("by_originating_conversation", (q: any) => q.eq("originating_conversation_id", standing._id)).collect()).filter((t: any) => !["cancelled", "completed", "failed"].includes(t.status)) : [];
  const heldTasks: any[] = (await ctx.db.query("tasks").withIndex("by_assignee_updated", (q: any) => q.eq("assignee", String(role._id))).collect()).filter((t: any) => t.status !== "done" && t.status !== "dropped");
  if (standing) {
    cancelledTriggers += await cancelTasksOriginatingFrom(ctx, standing._id, now, keepStanding ? (t) => t.title === roleRoutineFor(role).title || String(t.role_id ?? "") === String(role._id) : undefined);
    const held: any[] = await ctx.db.query("pending_messages")
      .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", standing._id).eq("status", "held")).collect();
    for (const p of held) await ctx.db.patch(p._id, keepStanding ? { status: "pending" } : { status: "cancelled", cancelled_at: now });
  }
  const anchor = role.anchor_id ? await ctx.db.get(role.anchor_id) : null;
  if (keepStanding) {
    // The session runs on as a plain standing agent: the anchors row drops
    // the role pointer and answers as the workspace anchor again, the bot
    // is an anchor again, and the thread takes its old title back.
    if (anchor && anchor.status !== "decommissioned") {
      await ctx.db.patch(anchor._id, { org_role_id: undefined, updated_at: now });
      await ctx.db.patch(anchor.bot_user_id, { bot_kind: "anchor" });
    }
    if (standing) {
      const prev = standing.seat_previous;
      await ctx.db.patch(standing._id, {
        standing_role_id: undefined,
        updated_at: now,
        ...(prev ? { title: prev.title, title_is_custom: prev.title_is_custom, seat_previous: undefined } : {}),
      });
    }
  } else {
    if (anchor && anchor.status !== "decommissioned") await decommissionAnchorRow(ctx, anchor);
    // The seat's markers come off the session here, the one site that knows the
    // row was a role's seat (a plain workspace anchor keeps anchor_id so its
    // history still renders under the bot). Without this an adopted session
    // stays "another role's standing session" forever (org-staffing.md S6).
    if (standing) await ctx.db.patch(standing._id, { standing_role_id: undefined, anchor_id: undefined, acting_user_id: undefined, updated_at: now });
  }
  const filed: any[] = await ctx.db
    .query("conversations")
    .withIndex("by_org_role", (q: any) => q.eq("org_role_id", role._id))
    .collect();
  // An open decision follows its session (S28): the retired role leaves the
  // route, and the card goes to the people who now answer for the session.
  // The role coming off is an owners change of each (lib/ownersAudit).
  const shared = sharedOwnersReads(ctx);
  for (const conv of filed) {
    await withOwnersAudit(ctx, conv, { user_id: userId }, "role_retired", () => ctx.db.patch(conv._id, { org_role_id: undefined, org_role_hold: undefined }), {
      rowsUnchanged: true, read: shared.read, ownersModel: await shared.ownersModel(conv),
    });
    await reroutePendingDecisionsForConversation(ctx, conv._id, now);
  }
  // Child roles re-home to the retired role's own parent, the way its sessions
  // fall back to their owners: the tree hides retired roles, so a child left
  // pointing here would draw with no parent. No cycle is possible: the parent
  // was already above this role.
  const children = (await rolesInBoundary(ctx, role)).filter(
    (r) => r.reports_to?.kind === "role" && r.reports_to.role_id.toString() === role._id.toString(),
  );
  for (const child of children) {
    await ctx.db.patch(child._id, { reports_to: role.reports_to, updated_at: now });
    await stampStandingReportsTo(ctx, { ...child, reports_to: role.reports_to }, userId);
  }
  // Its open tasks go the same way, up to whoever it reported to
  // (org-roles-run-work.md R5): the work is the company's, not the seat's.
  const tasksHanded = await handOpenTasksUpChain(ctx, role, userId);
  await ctx.db.patch(role._id, { status: "retired", updated_at: now });
  const retired = await ctx.db.get(role._id);
  // The area falls back (org-staffing.md S26): a released session whose work
  // another live role now owns by the one rule goes to it, the head of people
  // for what no narrower role covers, the way a lead's gain took it; the rest
  // stay with their owners.
  const remaining = args.fall_back === false ? [] : await rolesInBoundary(ctx, role);
  let pool: Array<{ raw: any }> = (await Promise.all(filed.map((c: any) => ctx.db.get(c._id)))).filter(Boolean).map((raw: any) => ({ raw }));
  for (const heir of remaining) {
    if (!pool.length) break;
    const owned = await sessionsOwnedBy(ctx, heir, remaining, pool);
    if (!owned.length) continue;
    await performRehomeSessions(ctx, userId, heir, owned, { note: RETIRE_FALLBACK_NOTE, by_rule: true });
    pool = pool.filter((e) => !owned.includes(e));
  }
  const stopped: any[] = [];
  for (const t of liveRoutines) if ((await ctx.db.get(t._id))?.status === "cancelled") stopped.push({ agent_task_id: String(t._id), title: t.title });
  const handed: any[] = [];
  for (const t of heldTasks) { const to = (await ctx.db.get(t._id))?.assignee; if (to && to !== String(role._id)) handed.push({ task_id: String(t._id), short_id: t.short_id, from: String(role._id), to: String(to) }); }
  await noteRoleChange(ctx, userId, "retire", role, retired, {
    label_ids: handed.map((t) => t.to),
    effects: {
      ...(standing ? { seat: { conversation_id: String(standing._id), short_id: standing.short_id ?? String(standing._id).slice(0, 7), kept: keepStanding, ...(standing.seat_previous?.title ? { previous_title: standing.seat_previous.title } : {}) } } : {}),
      ...(stopped.length ? { routines_stopped: stopped } : {}),
      ...(handed.length ? { tasks_handed: handed } : {}),
      ...(children.length ? { children_moved: children.map((c: any) => ({ role_id: String(c._id), handle: c.handle, before: { kind: "role" as const, role_id: String(role._id) } })) } : {}),
      ...(filed.length ? { sessions_released: filed.map((c: any) => ({ conversation_id: String(c._id), short_id: c.short_id ?? String(c._id).slice(0, 7), before: { owner_user_ids: [String(c.owner_user_id ?? c.user_id)], org_role_id: String(role._id) } })) } : {}),
    },
  });
  return { ...retired, cleared: filed.length, sessions_released: filed.filter((c: any) => !c.standing_role_id).length, rehomed: children.length, tasks_handed: tasksHanded, interrupted, cancelled_triggers: cancelledTriggers, standing_session: standing ? (keepStanding ? "kept" : "retired") : "none" };
}

// A reset clears the org (org-staffing.md S27): every role is retired with
// its standing session and its triggers, the sessions under it return to
// their owners, and every proposal is withdrawn and archived. One act for the
// CLI and the web, gated on whoever may reshape the workspace: a team admin,
// or the owner of a personal workspace.
export type ResetOrgResult = { roles: Array<{ short_id: string; handle: string; name: string }>; sessions_returned: number; triggers_cancelled: number; proposals_archived: number };

export async function performResetOrg(ctx: any, userId: Id<"users">, args: { team_id?: Id<"teams"> }): Promise<ResetOrgResult> {
  const boundary = args.team_id ? { team_id: args.team_id } : { scope_user_id: userId };
  if (!(await userCanAdminRole(ctx, userId, boundary))) throw new Error("Only a team admin can reset the team's org");
  const out: ResetOrgResult = { roles: [], sessions_returned: 0, triggers_cancelled: 0, proposals_archived: 0 };
  for (const role of await rolesInBoundary(ctx, boundary)) {
    const retired = await performRetireRole(ctx, userId, { role_id: String(role._id), standing_session: "retire", fall_back: false });
    out.roles.push({ short_id: role.short_id, handle: role.handle, name: role.name });
    out.sessions_returned += retired.sessions_released;
    out.triggers_cancelled += retired.cancelled_triggers;
  }
  out.proposals_archived = (await performArchiveAll(ctx, boundary)).archived;
  return out;
}

/** What a reset would remove, for the confirmation a person reads first. */
export async function resetOrgPreview(ctx: any, userId: Id<"users">, args: { team_id?: Id<"teams"> }): Promise<{ roles: Array<{ short_id: string; handle: string; name: string; sessions: number }>; proposals: number }> {
  const boundary = args.team_id ? { team_id: args.team_id } : { scope_user_id: userId };
  if (!(await userCanAdminRole(ctx, userId, boundary))) throw new Error("Only a team admin can reset the team's org");
  const roles = [];
  for (const role of await rolesInBoundary(ctx, boundary)) roles.push({ short_id: role.short_id, handle: role.handle, name: role.name, sessions: (await handsOf(ctx, role)).length });
  return { roles, proposals: (await performArchiveAll(ctx, boundary, { dry: true })).archived };
}

// Moving a session in the tree is the ownership gesture (org-staffing.md
// S11): one core in sessionOwnership.ts serves the org page, the ownership
// menu and `cast own`/`cast disown`, and it is the one place session_owners
// and org_role_id change together. Re-exported so the org callers keep
// their import.
export { performReparentSession };

// ── Mutations (S5) ────────────────────────────────────────────────────────────

async function requireCaller(ctx: any, apiToken?: string): Promise<Id<"users">> {
  const userId = await getAuthenticatedUserId(ctx, apiToken);
  if (!userId) throw new Error("Authentication failed: invalid token or session");
  return userId;
}

// Staffing is a person's act (org-staffing.md S1, S4): the chart changes by a
// person's hand on the org page or through a proposal a person accepted
// (orgInit.applyOrgChange calls the perform functions directly and carries
// the decision). The same gate as trust, caps and proposal decisions.
export const create = mutation({
  args: {
    api_token: v.optional(v.string()),
    from_session: v.optional(v.string()),
    name: v.string(),
    handle: v.string(),
    team_id: v.optional(v.id("teams")),
    scope: v.optional(scopeValidator),
    reports_to: v.optional(reportsToValidator),
    charter: v.optional(v.string()),
    review_backend: v.optional(v.string()),
    tenure: v.optional(tenureValidator),
    avatar: v.optional(v.string()),
    given_name: v.optional(v.string()),
    assistant: v.optional(assistantValidator),
    // `cast role create` provisions the standing session in the same call
    // unless --no-session; these ride along to provisionStandingAgent.
    provision: v.optional(v.boolean()),
    model: v.optional(v.string()),
    project_path: v.optional(v.string()),
    agent_type: v.optional(v.string()),
    // "Make this a role" on a session (org-roles-run-work.md R2): the session
    // becomes the role's standing session, so no new one starts. A session
    // that cannot be seated throws, and the role is not created either.
    adopt_conversation_id: v.optional(v.string()),
    // A role hired with projects or plans gains a scope, so it takes over the
    // sessions in it like every other scope gain (R1); this is the person's
    // one edit on the hire: the role starts and the sessions stay with them.
    leave_sessions: v.optional(v.boolean()),
  },
  handler: async (ctx, { api_token, from_session, provision, model, project_path, agent_type, adopt_conversation_id, leave_sessions, ...args }) => {
    const userId = await requireCaller(ctx, api_token);
    await requireWorkspaceFeature(ctx, { team_id: args.team_id, user_id: userId }, "org");
    return performHireRole(ctx, userId, args, { provision, model, project_path, agent_type, adopt_conversation_id, leave_sessions });
  },
});

// The hire as one act: the role, its standing session when asked for, and the
// takeover of the sessions in its scope. The takeover runs after the seat
// exists, so the seated session is never a candidate (R1, as applyRole).
export async function performHireRole(
  ctx: Ctx,
  userId: Id<"users">,
  args: Parameters<typeof performCreateRole>[2],
  opts: { provision?: boolean; model?: string; project_path?: string; agent_type?: string; adopt_conversation_id?: string; leave_sessions?: boolean } = {},
): Promise<any> {
  return withOrgChange(ctx, userId, { kind: "role" }, () => hireRoleCore(ctx, userId, args, opts));
}

async function hireRoleCore(
  ctx: Ctx,
  userId: Id<"users">,
  args: Parameters<typeof performCreateRole>[2],
  opts: { provision?: boolean; model?: string; project_path?: string; agent_type?: string; adopt_conversation_id?: string; leave_sessions?: boolean } = {},
): Promise<any> {
  const role = await performCreateRole(ctx, userId, args);
  const provisioned = opts.provision || opts.adopt_conversation_id
    ? await performProvisionRole(ctx, userId, { role_id: String(role._id), model: opts.model, project_path: opts.project_path, agent_type: opts.agent_type, adopt_conversation_id: opts.adopt_conversation_id })
    : undefined;
  const took = await takeOverSessionsSoon(ctx, userId, role._id, { leave: opts.leave_sessions });
  return {
    ...(provisioned ? { ...(await ctx.db.get(role._id)), provisioned } : role),
    ...(took ? { took_over: { ...took, phrase: takeoverPhrase(role.handle, took, true) } } : {}),
  };
}

export const update = mutation({
  args: {
    api_token: v.optional(v.string()),
    role_id: v.string(),
    name: v.optional(v.string()),
    handle: v.optional(v.string()),
    scope: v.optional(scopeValidator),
    charter: v.optional(v.string()),
    status: v.optional(v.union(v.literal("active"), v.literal("paused"), v.literal("retired"))),
    tenure: v.optional(tenureValidator),
    avatar: v.optional(v.string()),
    // The person like name (S30); null clears it back to the face's default.
    given_name: v.optional(v.union(v.string(), v.null())),
    // The session the CLI runs inside, when any: marks the call as an agent's.
    from_session: v.optional(v.string()),
    review_backend: v.optional(v.string()),
    // With a scope that gains refs (R1): the scope lands and the sessions in
    // it stay with their owner.
    leave_sessions: v.optional(v.boolean()),
  },
  handler: async (ctx, { api_token, ...args }) => performUpdateRole(ctx, await requireCaller(ctx, api_token), { ...args, api_token }),
});

// `cast role scope <handle> --add project:<ref> --remove plan:<ref>` (F1).
export const setScope = mutation({
  args: {
    api_token: v.optional(v.string()),
    role_id: v.string(),
    add: v.optional(v.array(v.string())),
    remove: v.optional(v.array(v.string())),
    from_session: v.optional(v.string()),
    // The person's one edit (org-roles-run-work.md R1): the scope lands and
    // the sessions in it stay with their owner.
    leave_sessions: v.optional(v.boolean()),
  },
  // A role that gains scope takes over the sessions in it (R1), in the same
  // write (performUpdateRole), and the answer's `took_over` says what moved
  // so the caller can tell the person.
  handler: async (ctx, { api_token, ...args }) => performSetRoleScope(ctx, await requireCaller(ctx, api_token), args),
});

// Naming a project's lead from the project page (org-roles-run-work.md R4):
// one gesture that writes `owner_role_id` and, when the role's scope does not
// list the project, adds it. The owner goes through the charter's own patch
// (the workspace boundary, the retired check) and the scope through the one
// role update (containment, the history row, the role's wake), so neither rule
// is restated here. What happens to the scope is `leadScopeChange`, the same
// answer the web gave the person when they clicked, and a person who may set
// the owner but not reshape the role still names the lead: the scope is left
// for an admin, and the answer says so.
type SetProjectLeadResult = { owner_role_id: string | null; scope: "added" | "listed" | "whole_workspace" | "outside_parent" | "not_admin" | "cleared"; took_over?: string };

// One lead is one row of the org log (org-staffing.md S21): the owner that
// moved, with the scope the role gained and the sessions it took over folded
// into the same row.
export async function performSetProjectLead(ctx: Ctx, userId: Id<"users">, args: { project_id: Id<"projects">; role_id: string | null; leave_sessions?: boolean }): Promise<SetProjectLeadResult> {
  return withOrgChange(ctx, userId, { kind: "lead", door: "project_page", gesture: "save" }, () => applyProjectLead(ctx, userId, args));
}

async function applyProjectLead(
  ctx: Ctx,
  userId: Id<"users">,
  args: { project_id: Id<"projects">; role_id: string | null; leave_sessions?: boolean },
): Promise<{ owner_role_id: string | null; scope: "added" | "listed" | "whole_workspace" | "outside_parent" | "not_admin" | "cleared"; took_over?: string }> {
  const project = await ctx.db.get(args.project_id);
  if (!project || !(await canAccessProject(ctx as any, userId, project))) throw new Error("Project not found");
  const patch = await charterPatch(ctx, project, { owner: args.role_id }, "projects");
  await ctx.db.patch(project._id, { ...patch, updated_at: Date.now() });
  if ("owner_role_id" in patch) {
    const owner = (id: any) => (id ? String(id) : null);
    await noteOrgChange(ctx, userId, whereOfRecord(project), {
      kind: "lead",
      subject: recordSubject("project", project),
      ...movedFields({ owner_role_id: owner(project.owner_role_id) }, { owner_role_id: owner(patch.owner_role_id) }),
      labels: await labelsOf(ctx, [owner(project.owner_role_id), owner(patch.owner_role_id)]),
    });
  }
  if (!patch.owner_role_id) return { owner_role_id: null, scope: "cleared" };
  const role = await ctx.db.get(patch.owner_role_id as Id<"org_roles">);
  const cover = await performCoverProjects(ctx, userId, role._id, [project._id], { leave_sessions: args.leave_sessions });
  return { owner_role_id: String(role._id), scope: cover.added.length ? "added" : cover.listed.length ? "listed" : cover.skipped[0].reason, took_over: cover.took_over };
}

// A role comes to answer for projects: a project's lead is named (R4), or an
// initiative's owner becomes a role and gains every project of the initiative
// (initiatives-projects-role-page.md I1 "The org"). ONE scope write for both:
// what happens to each project is `leadScopeChange`, the projects the scope
// does not list are added in one role update (containment, the history row,
// the role's wake), and the role takes over the sessions in them once. Safe to
// call with projects the scope already lists, and a person who may not reshape
// the role is told so instead of refused, so the caller's own write stands.
export type CoverProjectsResult = {
  added: string[];
  listed: string[];
  skipped: Array<{ project_id: string; reason: "whole_workspace" | "outside_parent" | "not_admin" }>;
  /** The sentence a person reads when the role took over sessions in the added projects. */
  took_over?: string;
};

export async function performCoverProjects(
  ctx: Ctx,
  userId: Id<"users">,
  roleId: Id<"org_roles">,
  projectIds: Id<"projects">[],
  // The person's one edit (R1): the scope lands, the sessions stay.
  opts: { leave_sessions?: boolean } = {},
): Promise<CoverProjectsResult> {
  const role = await ctx.db.get(roleId);
  if (!role || role.status === "retired") throw new Error("Role not found");
  const out: CoverProjectsResult = { added: [], listed: [], skipped: [] };
  const roles = await rolesInBoundary(ctx, role);
  const toAdd: Id<"projects">[] = [];
  for (const id of new Set(projectIds)) {
    const change = leadScopeChange(id, role, roles);
    if (change.kind === "add") toAdd.push(id);
    else if (change.kind === "listed") out.listed.push(String(id));
    else out.skipped.push({ project_id: String(id), reason: change.kind });
  }
  if (!toAdd.length) return out;
  if (!(await userCanAdminRole(ctx, userId, role))) {
    out.skipped.push(...toAdd.map((id) => ({ project_id: String(id), reason: "not_admin" as const })));
    return out;
  }
  // The role update takes over the sessions in the gained scope (R1) unless
  // the person said to leave them; its sentence is theirs to read once the
  // write lands.
  const updated = await performUpdateRole(ctx, userId, { role_id: String(role._id), scope: { project_ids: [...role.scope.project_ids, ...toAdd], plan_ids: role.scope.plan_ids }, leave_sessions: opts.leave_sessions });
  out.added = toAdd.map(String);
  out.took_over = updated.took_over?.phrase || undefined;
  return out;
}

export const setProjectLead = mutation({
  // `leave_sessions` is the person's one edit on the gesture (R1): the lead
  // is named, the scope widens, and the sessions in it stay where they are.
  args: { project_id: v.id("projects"), role_id: v.union(v.string(), v.null()), leave_sessions: v.optional(v.boolean()) },
  handler: async (ctx, args) => performSetProjectLead(ctx, await requireCaller(ctx), args),
});

// ── Line (the-line.md L2) ────────────────────────────────────────────────────
// A scope owns one workflow; absent means the shipped "line" template. The
// sweep that starts it lives in orgLine.ts.
export { DEFAULT_LINE_SLUG, LINE_SLUG_RE, lineSlugOf };


export function normalizeLineSlug(raw: string): string {
  const slug = raw.trim().toLowerCase().replace(/\.cast$/, "");
  if (!LINE_SLUG_RE.test(slug)) throw new Error("A line slug is 1 to 64 characters of a-z, 0-9 and -, like line or feature");
  return slug;
}

// Changing the line is a scope edit: logged to org_role_history,
// and the role wakes at once so its next frame reads it.
export async function performSetLine(
  ctx: any,
  userId: Id<"users">,
  args: { role_id: string; slug: string; from_session?: string; api_token?: string; human_decision?: string },
): Promise<any> {
  const role = await requireRole(ctx, userId, args.role_id, "admin");
  if (role.status === "retired") throw new Error("That role is retired");
  const slug = normalizeLineSlug(args.slug);
  const retired = retiredFlowLine(slug);
  if (retired) throw new Error(retired);
  const previous = lineSlugOf(role);
  const now = Date.now();
  if (slug !== previous) {
    await ctx.db.patch(role._id, { line_workflow_slug: slug, updated_at: now });
    await ctx.db.insert("org_role_history", {
      role_id: role._id,
      user_id: userId,
      actor_type: "user",
      action: "line",
      field: "line_workflow_slug",
      old_value: previous,
      new_value: slug,
      created_at: now,
    });
  }
  const updated = await ctx.db.get(role._id);
  return { ...updated, line_workflow_slug: lineSlugOf(updated), previous_line_workflow_slug: previous };
}

export async function lineOfRole(ctx: any, userId: Id<"users">, args: { role_id: string }): Promise<any> {
  const role = await requireRole(ctx, userId, args.role_id, "access");
  return { role_id: role._id, short_id: role.short_id, handle: role.handle, name: role.name, line_workflow_slug: lineSlugOf(role), merge: await roleMergeAllowance(ctx, role, Date.now(), true) };
}

// `cast role line <handle> [--set <slug>]` (L2).
export const line = query({
  args: { api_token: v.optional(v.string()), role_id: v.string() },
  handler: async (ctx, { api_token, ...args }) => lineOfRole(ctx, await requireCaller(ctx, api_token), args),
});
export const setLine = mutation({
  args: { api_token: v.optional(v.string()), role_id: v.string(), slug: v.string(), from_session: v.optional(v.string()) },
  handler: async (ctx, { api_token, ...args }) => performSetLine(ctx, await requireCaller(ctx, api_token), { ...args, api_token }),
});

export const reparent = mutation({
  args: { api_token: v.optional(v.string()), role_id: v.string(), reports_to: reportsToValidator, note: v.optional(v.string()), from_session: v.optional(v.string()) },
  handler: async (ctx, { api_token, ...args }) => {
    return performReparentRole(ctx, await requireCaller(ctx, api_token), args);
  },
});

// A person's managers changed (orgPeople.reparentPerson): each role they
// joined or left brings its morning agenda in line with who reports to it.
export const syncAgendas = internalMutation({
  args: { role_ids: v.array(v.id("org_roles")) },
  handler: async (ctx, { role_ids }) => {
    for (const id of new Set(role_ids.map(String))) {
      const role = await ctx.db.get(id as Id<"org_roles">);
      if (role) await syncRoleAgenda(ctx, role, await standingConversationOf(ctx, role), Date.now());
    }
  },
});

// Everyone a role reports to, as a whole list (org-people.md P3): `cast org
// reparent @role --to a,b` and the role page's managers control.
export const setManagers = mutation({
  args: { api_token: v.optional(v.string()), role_id: v.string(), managers: v.array(reportsToValidator), note: v.optional(v.string()), from_session: v.optional(v.string()) },
  handler: async (ctx, { api_token, ...args }) => {
    return performSetRoleManagers(ctx, await requireCaller(ctx, api_token), args);
  },
});

export const retire = mutation({
  args: { api_token: v.optional(v.string()), from_session: v.optional(v.string()), role_id: v.string(), standing_session: v.optional(v.union(v.literal("keep"), v.literal("retire"))) },
  handler: async (ctx, { api_token, from_session, ...args }) => {
    return performRetireRole(ctx, await requireCaller(ctx, api_token), args);
  },
});

// `cast org reset` and the org page's reset (S27). `dry_run` answers what it would remove and changes
// nothing, which is what the confirmation shows.
export const reset = mutation({
  args: { api_token: v.optional(v.string()), from_session: v.optional(v.string()), team_id: v.optional(v.id("teams")), dry_run: v.optional(v.boolean()) },
  handler: async (ctx, { api_token, from_session: _from, team_id, dry_run }) => {
    const userId = await requireCaller(ctx, api_token);
    return dry_run ? { dry_run: true as const, ...(await resetOrgPreview(ctx, userId, { team_id })) } : { dry_run: false as const, ...(await performResetOrg(ctx, userId, { team_id })) };
  },
});

export const reparentSession = mutation({
  args: {
    api_token: v.optional(v.string()),
    conversation_id: v.string(),
    target: v.union(
      v.object({
        kind: v.literal("user"),
        user_id: v.optional(v.id("users")),
        owners: v.optional(v.array(v.string())),
        mode: v.optional(v.union(v.literal("set"), v.literal("add"), v.literal("remove"))),
      }),
      v.object({ kind: v.literal("role"), role_id: v.string() }),
    ),
    note: v.optional(v.string()),
    from_session: v.optional(v.string()),
  },
  handler: async (ctx, { api_token, conversation_id, ...args }) => {
    const actor = await getAuthenticatedActor(ctx, api_token);
    if (!actor) throw new Error("Authentication failed: invalid token or session");
    const authUserId = actor.userId;
    // The chart's drag and the owners menu of a team without the session
    // owners feature: each click lands here (web useOwners.toggle).
    const result = await performReparentSession(ctx, authUserId, { session_id: conversation_id, ...args, ...doorArgs(actor.tokenId, "reparent") });
    // The ownership menu now reaches the core through here (org-staffing.md
    // S11), so this path must notify the assignee exactly as addSessionOwner
    // did: the "assigned to you" push and inbox row, and the ownership-changed
    // notice. Without these an owner added from the chart or the menu would
    // hear nothing. notifySessionAssigned skips the actor and an empty set.
    await notifySessionAssigned(ctx, result.conversation_id, [...result.added, ...result.shared_with], authUserId, args.note?.trim());
    await notifySessionOwnershipChanged(ctx, result.conversation_id, result, authUserId);
    return result;
  },
});

// ── Standing agent (org-roles-standing.md T1, T2, T4) ────────────────────────

const BACKENDS = new Set(["claude", "claude_code", "codex", "cursor", "gemini", "opencode", "pi", "grok", "muse", "antigravity"]);
function normalizeBackend(raw: string | undefined): string | undefined {
  const b = (raw ?? "").trim().toLowerCase();
  if (!b) return undefined;
  if (!BACKENDS.has(b)) throw new Error(`Unknown review backend "${raw}"; use one of claude, codex, cursor, opencode, pi, grok, muse, gemini`);
  return b === "claude_code" ? "claude" : b;
}


export const TRUST_STAGES = ["understand", "decide", "direct"] as const;

function briefTemplate(role: { name: string }): string {
  return [
    `${role.name}: new, has not run yet`,
    `Status: waiting for its first turn`,
    `Next: read the charter, then post a one line hello`,
  ].join("\n");
}

async function insertBriefDoc(ctx: Ctx, userId: Id<"users">, role: any, content: string): Promise<Id<"docs">> {
  const now = Date.now();
  return await ctx.db.insert("docs", {
    user_id: userId,
    team_id: role.team_id ?? undefined,
    title: `Brief: ${role.name}`,
    content,
    doc_type: "brief",
    source: "agent",
    created_at: now,
    updated_at: now,
  });
}

// The conversation an adopt names must be the caller's own plain session: not
// another role's hand (it reports to a seat already) and not another role's
// standing session. The role's own standing session is accepted, so a repeat is a no-op.
// A lead hired for a project takes over the session the project was already
// being talked to in (session-projects.md SP4): the canonical session of the
// one scope project that has one. Several, or none, start a fresh seat.
async function projectSessionToSeat(ctx: Ctx, role: any): Promise<string | undefined> {
  const sessions: string[] = [];
  for (const id of role.scope?.project_ids ?? []) {
    const project = await ctx.db.get(id);
    if (project?.default_session_id && (await ctx.db.get(project.default_session_id))) sessions.push(String(project.default_session_id));
  }
  return sessions.length === 1 ? sessions[0] : undefined;
}

async function requireAdoptable(ctx: Ctx, userId: Id<"users">, role: any, ref: string): Promise<any> {
  // The workspace anchor's session (org-staffing.md S12) is the company's,
  // not only its host's: whoever may reshape the anchor may seat it.
  const conv = await findConversationByAnyRefWhere(ctx, ref, async (c: any) => {
    const access = await checkConversationAccess(ctx, userId, c);
    if (access === "owner") return true;
    // A teammate's session the team can see, seated by someone who may
    // reshape the role, on a role its own runner hosts (R2: the analyzer names
    // a session somebody else has run for weeks and an admin accepts it).
    if (access === "team" && String(c.user_id) === String(await roleRunner(ctx, role)) && await roleMayHoldSession(ctx, role, c) && await userCanAdminRole(ctx, userId, role)) return true;
    const anchor = c.anchor_id && !c.standing_role_id ? await ctx.db.get(c.anchor_id) : null;
    return !!anchor && anchor.status !== "decommissioned" && (await userCanAdminAnchor(ctx, userId, anchor));
  }, callerFirst(userId));
  if (!conv) throw new Error("Session not found, or you are not one of its owners");
  // A hand of this same role may become its seat (a continuation an older
  // handoff filed as the seat's hand, ct-104725); seating unnests it.
  if (conv.org_role_id && String(conv.org_role_id) !== String(role._id)) throw new Error("That session already reports to a role, so it cannot become a role's standing session");
  // A pointer at a live role refuses; one left by a seat retired before
  // retire learned to clear it is stale and the row is free.
  if (conv.standing_role_id && String(conv.standing_role_id) !== String(role._id)) {
    const holder = await ctx.db.get(conv.standing_role_id);
    if (holder && holder.status !== "retired") throw new Error("That session is already another role's standing session");
  }
  if (role.team_id && (conv.team_id?.toString() ?? null) !== role.team_id.toString()) throw new Error("That session is not in the role's team");
  return conv;
}

// provision — the role becomes a live agent: charter and brief docs, a bot
// identity, an anchors row with org_role_id, and a persistent session
// carrying standing_role_id. Idempotent per role. With `adopt_conversation_id`
// (org-staffing.md S6) the given session becomes the standing session instead
// of a new one being started.
export async function performProvisionRole(
  ctx: any,
  userId: Id<"users">,
  args: ProvisionRoleArgs,
): Promise<any> {
  return withOrgChange(ctx, userId, { kind: "adopt" }, () => performProvisionRoleCore(ctx, userId, args));
}

// `fresh` always starts a new session: a project's session is never seated.
// `host_user_id` runs and bills the new session when it is not the caller (a
// restart keeps the seat on its runner); the caller is still who is authorized.
// `target_device_id` places a new session on that machine. `carry_from` is
// a fresh restart's old seat: its triggers and queued turns move onto the new
// session before the role's routines arm there (carrySeat).
type ProvisionRoleArgs = { role_id: string; model?: string; project_path?: string; agent_type?: string; adopt_conversation_id?: string; announce?: string; fresh?: boolean; host_user_id?: Id<"users">; target_device_id?: string; carry_from?: Id<"conversations"> };

// `authorized`: the role row, when the caller was already allowed to reseat
// it by another door (a handoff from the seat's own runner, reseatRole).
async function performProvisionRoleCore(
  ctx: any,
  userId: Id<"users">,
  args: ProvisionRoleArgs,
  authorized?: any,
): Promise<any> {
  const role = authorized ?? await requireRole(ctx, userId, args.role_id, "admin");
  if (role.status === "retired") throw new Error("That role is retired");
  const projectSession = args.adopt_conversation_id || args.fresh ? undefined : await projectSessionToSeat(ctx, role);
  const adopt = args.adopt_conversation_id
    ? await requireAdoptable(ctx, userId, role, args.adopt_conversation_id)
    : projectSession ? await requireAdoptable(ctx, userId, role, projectSession).catch(() => undefined) : undefined;
  const bootstrap = await roleBootstrapOf(ctx, role);
  const { scopeNames, parentName } = bootstrap;
  const patch: Record<string, any> = { updated_at: Date.now() };
  if (!role.charter_doc_id) patch.charter_doc_id = await insertCharterDoc(ctx, userId, role, defaultCharter(role, scopeNames, parentName));
  if (!role.brief_doc_id) patch.brief_doc_id = await insertBriefDoc(ctx, userId, role, briefTemplate(role));
  if (!role.trust) patch.trust = defaultTrustFor(role);
  const agentType = args.agent_type ? (normalizeBackend(args.agent_type) === "claude" ? "claude_code" : normalizeBackend(args.agent_type)) : undefined;
  const provisioned = await provisionStandingAgent(ctx, args.host_user_id ?? userId, {
    scope_type: role.scope_type,
    team_id: role.team_id ?? undefined,
    name: role.name,
    project_path: args.project_path ?? adopt?.project_path ?? undefined,
    model: args.model,
    agent_type: agentType as any,
    target_device_id: args.target_device_id,
    role: { _id: role._id, bootstrap, adopt, announce: adopt ? args.announce : undefined, actor: userId },
  });
  patch.anchor_id = provisioned.anchor_id;
  await ctx.db.patch(role._id, patch);
  const standing = await standingConversationOf(ctx, { ...role, ...patch });
  if (standing && args.carry_from) await carrySeat(ctx, role, args.carry_from, standing);
  // The role's one scheduled wake (org-staffing.md S25): a recurring trigger
  // on its standing session, the same row a person arms with `cast trigger`.
  if (standing) await ensureRoleRoutine(ctx, { ...role, ...patch }, standing);
  if (!provisioned.already_existed) {
    if (standing) await noteOrgChange(ctx, userId, whereOfRole(role), {
      kind: "adopt", subject: roleSubject(role),
      before: { standing_session: null },
      after: { standing_session: { conversation_id: String(standing._id), short_id: standing.short_id ?? String(standing._id).slice(0, 7) } },
      effects: { seat: { conversation_id: String(standing._id), short_id: standing.short_id ?? String(standing._id).slice(0, 7), ...(adopt?.title ? { previous_title: adopt.title } : {}) } },
    });
  }
  return { ...provisioned, role_id: role._id, role_short_id: role.short_id, handle: role.handle, adopted: !!adopt && !provisioned.already_existed };
}

export const provision = mutation({
  args: {
    api_token: v.optional(v.string()),
    role_id: v.string(),
    model: v.optional(v.string()),
    project_path: v.optional(v.string()),
    agent_type: v.optional(v.string()),
    adopt_conversation_id: v.optional(v.string()),
  },
  handler: async (ctx, { api_token, ...args }) => performProvisionRole(ctx, await requireCaller(ctx, api_token), args),
});

// ── The Head of People (docs/architecture/org-staffing.md S6) ────────────────
//
// One role per company, handle `head-of-people`, scope the whole company,
// its switch off and never on: it reads how work flows, proposes the
// chart, and applies nothing. `performStaff` creates it, provisions or adopts
// its standing session, arms the weekly company review on that session and
// runs the first review at once. Idempotent per company.

export const HEAD_OF_PEOPLE_NAME = "Head of People";
export { COMPANY_REVIEW_TITLE, COMPANY_REVIEW_EVERY_MS, COMPANY_REVIEW_PROMPT, ROLE_CHECK_EVERY_MS, ROLE_CHECK_PROMPT, roleRoutineFor };

/** The head of people's charter: its job, in the words of its own prompt. */
export function headOfPeopleCharter(person: string): string {
  return HEAD_OF_PEOPLE_JOB.split("{person}").join(person);
}

// The seating note (org-staffing.md S16): one message from the person who
// seated the agent, read before the briefing. It names the new job in a
// sentence, links the role page, and says what did not change, so a thread
// the person already talks to never reads as taken over.
export function seatingNote(role: { short_id: string; handle: string; name: string }, workspaceName: string): string {
  return [
    `You are now the ${role.name} of ${workspaceName} (@${role.handle}): ${siteUrl()}/org/${role.short_id}.`,
    `Your job now is to read how work flows across the company and propose the organization that lets it flow better; the weekly company review is part of it.`,
    `Nothing else changed: your memory, your handle, your chat and Slack bindings and this thread are as they were.`,
    `The next message is your briefing. Once you have read it, restate your job in your own words.`,
  ].join("\n");
}

// The role's routine, brought up to the current prompt: the routine holds
// its own copy of the text, so a prompt change reaches a seat already hired
// only through here. Keyed on its title, so a repeat staff call or a
// re-provision never arms a second one. Null when the role has none live.
export async function roleRoutineOf(ctx: Ctx, role: any, standing: any): Promise<any | null> {
  return refreshRoutine(ctx, role, standing, (await liveRoutinesOf(ctx, standing)).find((t) => t.title === roleRoutineFor(role).title) ?? null);
}

async function refreshRoutine(ctx: Ctx, role: any, standing: any, live: any | null): Promise<any | null> {
  const spec = roleRoutineFor(role);
  if (live && live.prompt !== spec.prompt) await applyTaskUpdate(ctx, live, { prompt: spec.prompt }, { userId: standing.user_id, source: "cli" });
  // Stamped with the role only when its owner already runs the seat: a
  // teammate's trigger armed under the check's title must not become the
  // role's and follow the seat to the runner's machine (roleTriggerRunnerOf).
  if (live && String(live.role_id ?? "") !== String(role._id) && String(live.user_id) === String(standing.user_id)) await ctx.db.patch(live._id, { role_id: role._id });
  return live;
}

export async function ensureRoleRoutine(ctx: Ctx, role: any, standing: any, everyMs?: number): Promise<{ id: Id<"agent_tasks">; short_id?: string; created: boolean }> {
  const spec = roleRoutineFor(role);
  // The seat's triggers fire as whoever runs it now (roleTriggerRunnerOf).
  await handRoleTriggersToRunner(ctx, standing._id);
  // The morning agenda (S33) and the Head of People's inbox look (S43) arm with the routine, from every door.
  await syncRoleAgenda(ctx, role, standing);
  await syncInboxLook(ctx, role, standing);
  const interval = Math.max(60_000, Math.round(everyMs || spec.every_ms));
  // Found in any status (S25): a routine the person cancelled stays
  // cancelled, whatever door arms the role again.
  const found = await findRoleRoutineInAnyStatus(ctx, role, standing);
  const live = found && isLiveTrigger(found) ? await refreshRoutine(ctx, role, standing, found) : null;
  // The route up is armed with the routine (S28), and the Head of People's
  // area change trigger with it (S29), so every door that arms one arms all.
  if (found && !live) {
    await ensureRoleEventTriggers(ctx, role, standing);
    return { id: found._id, short_id: found.short_id, created: false };
  }
  if (live) {
    // A cadence the caller named reaches a routine already armed.
    if (everyMs && live.interval_ms !== interval) await applyTaskUpdate(ctx, live, { interval_ms: interval }, { userId: standing.user_id, source: "cli" });
    await ensureRoleEventTriggers(ctx, role, standing);
    return { id: live._id, short_id: live.short_id, created: false };
  }
  const created = await insertTask(ctx, standing.user_id, {
    title: spec.title,
    prompt: spec.prompt,
    originating_conversation_id: String(standing._id),
    project_path: standing.project_path ?? undefined,
    schedule_type: "recurring",
    interval_ms: interval,
    run_at: Date.now() + interval,
    mode: "apply",
    role_id: role._id,
  });
  await ensureRoleEventTriggers(ctx, role, standing);
  return { ...created, created: true };
}

export type SeatChoice = "existing" | "fresh";

export async function performStaff(
  ctx: any,
  userId: Id<"users">,
  args: { team_id?: Id<"teams">; reports_to?: Id<"users">; adopt_conversation_id?: string; every_ms?: number; project_path?: string; seat?: SeatChoice; model?: string },
): Promise<{
  role: { _id: Id<"org_roles">; short_id: string; handle: string; name: string };
  standing: { conversation_id: Id<"conversations">; short_id?: string } | null;
  routine: { id: Id<"agent_tasks">; short_id?: string } | null;
  created: boolean;
  adopted: boolean;
  already_existed: boolean;
  // What happened to the workspace's standing agent (S16): the existing one
  // was seated, or a fresh session was started and the old one retired.
  seated: SeatChoice;
  conversation_short_id: string | null;
  previous_title: string | null;
  // The retired standing agent's thread, kept and linked from the role page.
  previous_standing: { conversation_id: Id<"conversations">; short_id?: string } | null;
}> {
  const boundary = args.team_id ? { team_id: args.team_id } : { scope_user_id: userId };
  const existing = (await rolesInBoundary(ctx, boundary)).find((r) => isHeadOfPeopleRole(r));
  const role = existing ?? await performCreateRole(ctx, userId, {
    name: HEAD_OF_PEOPLE_NAME,
    handle: HEAD_OF_PEOPLE_HANDLE,
    team_id: args.team_id,
    reports_to: { kind: "user", user_id: args.reports_to ?? userId },
    charter: headOfPeopleCharter(personName(await ctx.db.get(args.reports_to ?? userId))),
  });
  const created = !existing;
  // A seat that already stands is left as it is: the standing session, its
  // routine and its first review happened once. Only a seat with no session
  // yet (created earlier without provisioning) is provisioned now.
  // A seat whose anchor was decommissioned on its own (`cast anchor rm`) is
  // empty again: staff fills it rather than reporting a dead head as hired.
  const seatAnchor = existing?.anchor_id ? await ctx.db.get(existing.anchor_id) : null;
  const already_existed = !!seatAnchor && seatAnchor.status !== "decommissioned";
  if (already_existed && args.adopt_conversation_id) {
    const named = await findConversationByAnyRefWhere(ctx, args.adopt_conversation_id, async () => true, callerFirst(userId));
    if (!named || String(named._id) !== String(seatAnchor.conversation_id)) {
      throw new Error("The Head of People already runs in another session; retire it first to use this one");
    }
  }
  // The head of people IS the workspace's standing agent (S12, S16). With a
  // standing agent already in the workspace and no session named, the
  // default seats it: nothing restarts, the anchors row gains the role
  // pointer. `fresh` starts a new session and retires the old agent in the
  // same act, its thread kept and linked from the role, so the workspace
  // never ends with two root agents.
  const anchor = already_existed ? null : await workspaceAnchorFor(ctx, boundary);
  const seat: SeatChoice = args.seat ?? (args.adopt_conversation_id || anchor ? "existing" : "fresh");
  if (already_existed && args.seat && args.seat !== "existing") {
    throw new Error("The Head of People already has a session; retire it first to start a fresh one");
  }
  let previousStanding: { conversation_id: Id<"conversations">; short_id?: string } | null = null;
  let adoptId = args.adopt_conversation_id;
  let previousTitle: string | null = null;
  if (!already_existed) {
    if (seat === "existing" && !adoptId && anchor?.conversation_id) adoptId = String(anchor.conversation_id);
    if (seat === "fresh") {
      adoptId = undefined;
      if (anchor && anchor.status !== "decommissioned") {
        if (!(await userCanAdminAnchor(ctx, userId, anchor))) throw new Error("Only the standing agent's host or a team admin can retire it to start a fresh session");
        const old = anchor.conversation_id ? await ctx.db.get(anchor.conversation_id) : null;
        await decommissionAnchorRow(ctx, anchor);
        if (old) {
          previousStanding = { conversation_id: old._id, short_id: old.short_id ?? undefined };
          await ctx.db.patch(role._id, { previous_standing_conversation_id: old._id, updated_at: Date.now() });
        }
      }
    }
    if (adoptId) {
      const adopting = await findConversationByAnyRefWhere(ctx, adoptId, async () => true, callerFirst(userId));
      previousTitle = adopting?.title ?? null;
    }
  }
  const workspaceName = args.team_id ? ((await ctx.db.get(args.team_id))?.name ?? "the team") : "your workspace";
  const provisioned = already_existed
    ? null
    : await performProvisionRole(ctx, userId, {
      role_id: String(role._id),
      adopt_conversation_id: adoptId,
      project_path: args.project_path ?? (anchor?.conversation_id ? (await ctx.db.get(anchor.conversation_id))?.project_path : undefined) ?? undefined,
      model: args.model,
      announce: seatingNote(role, workspaceName),
    });
  const fresh = await ctx.db.get(role._id);
  const standing = await standingConversationOf(ctx, fresh);
  let routine: { id: Id<"agent_tasks">; short_id?: string } | null = null;
  if (standing) {
    const ensured = await ensureRoleRoutine(ctx, fresh, standing, args.every_ms);
    routine = { id: ensured.id, short_id: ensured.short_id };
    // The first review runs at once, through the trigger itself.
    if (provisioned) await applyRunNow(ctx, (await ctx.db.get(ensured.id))!);
  }
  return {
    role: { _id: fresh._id, short_id: fresh.short_id, handle: fresh.handle, name: fresh.name },
    standing: standing ? { conversation_id: standing._id, short_id: standing.short_id ?? undefined } : null,
    routine,
    created,
    adopted: !!provisioned?.adopted,
    already_existed,
    seated: already_existed ? "existing" : seat,
    conversation_short_id: standing?.short_id ?? (standing ? String(standing._id).slice(0, 7) : null),
    previous_title: previousTitle,
    previous_standing: previousStanding ?? (fresh.previous_standing_conversation_id
      ? { conversation_id: fresh.previous_standing_conversation_id, short_id: (await ctx.db.get(fresh.previous_standing_conversation_id))?.short_id ?? undefined }
      : null),
  };
}

// ── The Executive Assistant (org-staffing.md S30) ────────────────────────────
//
// The person's right hand: a role marked `assistant`, no scope, no review. Where
// its row lives is ACCESS (a global or a personal per team assistant in the
// person's own boundary, a team assistant in the team's); `reach` is what it
// looks across. `performHireAssistant` creates it, provisions or adopts its
// standing session and arms its routine. Idempotent per boundary and reach.

/** The assistant's charter: its job paragraph, with the person filled in. */
export function executiveAssistantCharter(person: string): string {
  return EXECUTIVE_ASSISTANT_JOB.split("{person}").join(person).split("{reach}").join("what they work on");
}

/** The default handle of an assistant in a boundary: `executive-assistant` for the
 *  first, `executive-assistant-<team slug>` for a person's own assistant for one team,
 *  then a numbered one, so several can stand in one boundary. */
export function defaultAssistantHandle(reach: AssistantReach<unknown>, personal: boolean, teamName: string | null, taken: (h: string) => boolean): string {
  const slug = (teamName ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 16);
  const base = reach.reach === "team" && personal && slug ? `${EXECUTIVE_ASSISTANT_HANDLE}-${slug}` : EXECUTIVE_ASSISTANT_HANDLE;
  if (!taken(base)) return base;
  for (let n = 2; n < 100; n++) if (!taken(`${base}-${n}`)) return `${base}-${n}`;
  throw new Error("No free handle for an Executive Assistant in this workspace");
}

/** The live assistants of one boundary. */
export async function assistantsIn(ctx: Ctx, boundary: { team_id?: any; scope_user_id?: any }): Promise<any[]> {
  return (await rolesInBoundary(ctx, boundary)).filter((r) => r.assistant);
}

export async function performHireAssistant(
  ctx: any,
  userId: Id<"users">,
  args: {
    reach: AssistantReach<Id<"teams">>;
    /** A team reach in the person's own boundary: their own assistant for that team. Global is always personal. */
    personal?: boolean;
    given_name?: string;
    handle?: string;
    avatar?: string;
    adopt_conversation_id?: string;
    seat?: SeatChoice;
    project_path?: string;
    model?: string;
  },
): Promise<{
  role: { _id: Id<"org_roles">; short_id: string; handle: string; name: string; given_name: string };
  standing: { conversation_id: Id<"conversations">; short_id?: string } | null;
  routine: { id: Id<"agent_tasks">; short_id?: string } | null;
  created: boolean;
  adopted: boolean;
  already_existed: boolean;
}> {
  const personal = args.reach.reach === "global" || !!args.personal;
  const teamId = args.reach.reach === "team" ? args.reach.team_id : undefined;
  const boundary = personal ? { scope_user_id: userId } : { team_id: teamId! };
  const team = teamId ? await ctx.db.get(teamId) : null;
  if (teamId && !team) throw new Error("Team not found");
  const sameReach = (r: any) => r.assistant && r.assistant.reach === args.reach.reach && String(r.assistant.team_id ?? "") === String(teamId ?? "");
  const existing = (await assistantsIn(ctx, boundary)).find(sameReach);
  const inBoundary = await rolesInBoundary(ctx, boundary);
  const role = existing ?? await performCreateRole(ctx, userId, {
    name: EXECUTIVE_ASSISTANT_NAME,
    handle: args.handle ?? defaultAssistantHandle(args.reach, personal, team?.name ?? null, (h) => inBoundary.some((r) => r.handle === h)),
    given_name: args.given_name,
    avatar: args.avatar,
    team_id: personal ? undefined : teamId,
    reports_to: { kind: "user", user_id: userId },
    charter: executiveAssistantCharter(personName(await ctx.db.get(userId))),
    assistant: args.reach,
  });
  const seatAnchor = existing?.anchor_id ? await ctx.db.get(existing.anchor_id) : null;
  const already_existed = !!seatAnchor && seatAnchor.status !== "decommissioned";
  const identity = roleIdentity(role, { teamName: team?.name ?? null });
  const provisioned = already_existed
    ? null
    : await performProvisionRole(ctx, userId, {
      role_id: String(role._id),
      adopt_conversation_id: args.adopt_conversation_id,
      project_path: args.project_path,
      model: args.model,
      announce: args.adopt_conversation_id ? assistantSeatingNote(role, identity.name, team?.name ?? null) : undefined,
    });
  const fresh = await ctx.db.get(role._id);
  const standing = await standingConversationOf(ctx, fresh);
  let routine: { id: Id<"agent_tasks">; short_id?: string } | null = null;
  if (standing) {
    const ensured = await ensureRoleRoutine(ctx, fresh, standing);
    routine = { id: ensured.id, short_id: ensured.short_id };
  }
  return {
    role: { _id: fresh._id, short_id: fresh.short_id, handle: fresh.handle, name: fresh.name, given_name: identity.name },
    standing: standing ? { conversation_id: standing._id, short_id: standing.short_id ?? undefined } : null,
    routine,
    created: !existing,
    adopted: !!provisioned?.adopted,
    already_existed,
  };
}

/** The seating note when a thread a person already talks to becomes their assistant (S16 shape). */
export function assistantSeatingNote(role: { short_id: string; handle: string }, name: string, teamName: string | null): string {
  return [
    `You are now ${name}, Executive Assistant${teamName ? ` for ${teamName}` : " across every workspace"} (@${role.handle}): ${siteUrl()}/org/${role.short_id}.`,
    `Your job now is to be the right hand: keep the goals in view, answer anything, route what a lead owns to that lead, and bring every decision with a recommendation.`,
    `Nothing else changed: your memory, your handle, your chat and Slack bindings and this thread are as they were.`,
    `The next message is your briefing. Once you have read it, restate your job in your own words.`,
  ].join("\n");
}

export const hireAssistant = mutation({
  args: {
    api_token: v.optional(v.string()),
    reach: assistantValidator,
    personal: v.optional(v.boolean()),
    given_name: v.optional(v.string()),
    handle: v.optional(v.string()),
    avatar: v.optional(v.string()),
    adopt_conversation_id: v.optional(v.string()),
    seat: v.optional(v.union(v.literal("existing"), v.literal("fresh"))),
    project_path: v.optional(v.string()),
    model: v.optional(v.string()),
  },
  handler: async (ctx, { api_token, ...args }) => performHireAssistant(ctx, await requireCaller(ctx, api_token), args),
});

// One-time backfill (S16): a Head of People seated before seating learned to explain
// itself sits in a thread still titled after the anchor, with no note. Bring
// every such seat up to the shipped behaviour: keep the current title in
// seat_previous, retitle after the role, and post the seating note from the
// role's host. Idempotent: a thread that carries seat_previous is skipped.
// Run once on prod: `packages/convex/run.sh orgRoles:backfillSeatedHeads '{"dry_run":true}'`, then without.
export async function performBackfillSeatedHeads(ctx: any, dryRun: boolean): Promise<{ dry_run: boolean; updated: Array<{ role: string; conversation: string | null; previous_title: string | null; title: string; workspace: string }>; skipped: number }> {
  const roles: any[] = await ctx.db.query("org_roles").collect();
  const updated: Array<{ role: string; conversation: string | null; previous_title: string | null; title: string; workspace: string }> = [];
  let skipped = 0;
  for (const role of roles) {
    if (!isHeadOfPeopleRole(role) || role.status === "retired" || !role.anchor_id) continue;
    const standing = await standingConversationOf(ctx, role);
    // Refresh only: a routine a person cancelled stays cancelled.
    if (standing && !dryRun) await roleRoutineOf(ctx, role, standing);
    // Nothing to explain: already explained (seat_previous is the mark), a
    // thread born as the role (a fresh seat was never anyone's assistant, and
    // its title is the role's from its first row), or a note already waiting.
    const bornAsRole = !!standing && standing.title === role.name && standing.title_is_custom === true;
    const noteWaiting = !!standing && (await ctx.db.query("pending_messages")
      .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", standing._id).eq("status", "pending")).collect())
      .some((p: any) => typeof p.client_id === "string" && p.client_id.startsWith("seat:"));
    if (!standing || standing.seat_previous || bornAsRole || noteWaiting) { skipped++; continue; }
    const workspace = role.team_id ? ((await ctx.db.get(role.team_id))?.name ?? "the team") : "your workspace";
    if (!dryRun) {
      await ctx.db.patch(standing._id, { ...seatTitlePatch(standing, role.name), updated_at: Date.now() });
      await announceSeating(ctx, standing._id, role.host_user_id, seatingNote(role, workspace));
    }
    updated.push({ role: role.short_id, conversation: standing.short_id ?? null, previous_title: standing.title ?? null, title: role.name, workspace });
  }
  return { dry_run: dryRun, updated, skipped };
}

export const backfillSeatedHeads = internalMutation({
  args: { dry_run: v.optional(v.boolean()) },
  handler: async (ctx, args) => performBackfillSeatedHeads(ctx, !!args.dry_run),
});

// What each seated Head of People's thread looks like now: for verifying the backfill.
export const seatedHeads = internalQuery({
  args: {},
  handler: async (ctx) => {
    const roles: any[] = await ctx.db.query("org_roles").collect();
    const out: any[] = [];
    for (const role of roles) {
      if (!isHeadOfPeopleRole(role) || role.status === "retired") continue;
      const standing = await standingConversationOf(ctx, role);
      const pending: any[] = standing
        ? await ctx.db.query("pending_messages").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", standing._id).eq("status", "pending")).collect()
        : [];
      const note = pending.find((p) => typeof p.client_id === "string" && p.client_id.startsWith("seat:"));
      out.push({
        role: role.short_id, workspace: role.team_id ? ((await ctx.db.get(role.team_id as Id<"teams">))?.name ?? null) : "personal", status: role.status,
        conversation: standing?.short_id ?? null, title: standing?.title ?? null, title_is_custom: standing?.title_is_custom ?? null, seat_previous: standing?.seat_previous ?? null,
        seating_note: note ? { status: note.status, head: String(note.content).split("\n").slice(0, 2).join(" | ") } : null,
      });
    }
    return out;
  },
});

/** The team a staff write acts on, from the shape `cast anchor create`
 *  posts: a team scope names its team outright, "user" is the personal
 *  workspace whatever the caller's active team, and nothing is guessed from
 *  a pointer (CLAUDE.md: writes must be explicit). */
export function staffTeamFor(scopeType: "team" | "user" | undefined, teamId: Id<"teams"> | undefined): Id<"teams"> | undefined {
  if (scopeType === "team" && !teamId) throw new Error("A team scope needs its team: pass team_id");
  return scopeType === "user" ? undefined : teamId;
}

export const staff = mutation({
  args: {
    api_token: v.optional(v.string()),
    team_id: v.optional(v.id("teams")),
    reports_to: v.optional(v.id("users")),
    adopt_conversation_id: v.optional(v.string()),
    every_ms: v.optional(v.number()),
    project_path: v.optional(v.string()),
    seat: v.optional(v.union(v.literal("existing"), v.literal("fresh"))),
    model: v.optional(v.string()),
    from_session: v.optional(v.string()),
    // The workspace by kind (org-staffing.md S22), the shape `cast anchor
    // create` posts. A write names its workspace outright: a team scope
    // carries its team id, and "user" is the personal workspace whatever the
    // caller's active team; nothing is guessed from a pointer here.
    scope_type: v.optional(v.union(v.literal("team"), v.literal("user"))),
  },
  handler: async (ctx, { api_token, from_session: _from, scope_type, ...args }) => {
    const userId = await requireCaller(ctx, api_token);
    const teamId = staffTeamFor(scope_type, args.team_id);
    await requireWorkspaceFeature(ctx, { team_id: teamId, user_id: userId }, "org");
    const out = await performStaff(ctx, userId, { ...args, team_id: teamId });
    // The shape an older `cast anchor create` reads back.
    return { ...out, short_id: out.conversation_short_id, conversation_id: out.standing?.conversation_id ?? null };
  },
});

// The standing session behind a role, or null when none was provisioned.
export async function standingConversationOf(ctx: Ctx, role: any): Promise<any | null> {
  const anchor = role.anchor_id ? await ctx.db.get(role.anchor_id) : null;
  return anchor?.conversation_id ? await ctx.db.get(anchor.conversation_id) : null;
}

// The role's hands: its sessions, never a child role's standing session,
// which carries the role's id only to ride its card (S28).
async function handsOf(ctx: Ctx, role: any): Promise<any[]> {
  return (await sessionsUnder(ctx, role)).filter((c) => !c.standing_role_id);
}

/** Every live session that reports to the role: its hands, and the standing
 *  sessions of the roles that report to it. */
async function sessionsUnder(ctx: Ctx, role: any): Promise<any[]> {
  const rows: any[] = await ctx.db.query("conversations").withIndex("by_org_role", (q: any) => q.eq("org_role_id", role._id)).collect();
  return rows.filter((c) => c.status === "active" && !c.inbox_killed_at);
}

// The standing session follows the role's parent (S28, lib/standingSeat):
// stamped when the role moves, when a retire re-homes its children, and by
// the backfill for roles seated before the rule.
export async function stampStandingReportsTo(ctx: Ctx, role: any, actor?: Id<"users">): Promise<boolean> {
  const standing = await standingConversationOf(ctx, role);
  if (!standing) return false;
  const { org_role_id } = standingReportsToFields(role);
  // The seat's owners follow the role: one audited owners change.
  return withOwnersAudit(ctx, standing, { user_id: actor ?? role.host_user_id }, "role_moved", async () => {
    const moved = String(standing.org_role_id ?? "") !== String(org_role_id ?? "");
    if (moved) await ctx.db.patch(standing._id, { org_role_id });
    const owners = await stampSeatOwners(ctx, standing._id, role, actor ?? role.host_user_id);
    return moved || owners;
  });
}

// pause — flush holds; hands get one interrupt; the spawn path refuses new
// hands. resume — held rows ship as one wake.
export async function performPauseRole(ctx: any, userId: Id<"users">, args: { role_id: string }): Promise<any> {
  return withOrgChange(ctx, userId, { kind: "role_edit" }, () => performPauseRoleCore(ctx, userId, args));
}

async function performPauseRoleCore(ctx: any, userId: Id<"users">, args: { role_id: string }): Promise<any> {
  const role = await requireRole(ctx, userId, args.role_id, "admin");
  if (role.status === "retired") throw new Error("That role is retired");
  // Idempotent: a second pause changes nothing and interrupts nobody twice.
  if (role.status === "paused") return { ...role, interrupted: 0 };
  await ctx.db.patch(role._id, { status: "paused", updated_at: Date.now() });
  await noteRoleChange(ctx, userId, "role_edit", role, await ctx.db.get(role._id));
  // Pausing a role pauses its triggers (org-staffing.md S25) and stamps each
  // one it paused, so resume brings back those and no other: a trigger the
  // person paused by hand was not running, is not stamped, and stays paused.
  const standing = await standingConversationOf(ctx, role);
  for (const t of standing ? await liveRoutinesOf(ctx, standing) : []) {
    if (await applyPause(ctx, t)) await ctx.db.patch(t._id, { paused_by_role_id: role._id });
  }
  const interrupted = await interruptHands(ctx, role, userId, "role-paused",
    `Your role ${role.name} (@${role.handle}) was paused. Stop at a safe point: finish the step in flight, pin your state with cast state, and end your turn.`);
  return { ...(await ctx.db.get(role._id)), interrupted };
}

// Tell every LIVE hand of a role to stop at a safe point. Only a hand whose
// agent is producing is told; a dormant hand would be woken for one turn
// just to be told to rest. Shared by pause and retire.
// The note is a session message from the person who acted, the frame every
// thread already draws, so nobody reads a raw tag or a role id.
export async function interruptHands(ctx: any, role: any, userId: Id<"users">, tag: string, text: string): Promise<number> {
  let interrupted = 0;
  const content = formatSessionMessage("unknown", text, { name: personName(await ctx.db.get(userId)) });
  for (const hand of await handsOf(ctx, role)) {
    const managed = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", hand._id)).first();
    if (!managed || !ACTIVE_AGENT_STATUSES.has(managed.agent_status ?? "")) continue;
    await enqueuePendingMessage(ctx, hand, userId, {
      content,
      client_id: `${tag}:${role._id}:${hand._id}`,
    });
    interrupted++;
  }
  return interrupted;
}

export async function performResumeRole(ctx: any, userId: Id<"users">, args: { role_id: string }): Promise<any> {
  return withOrgChange(ctx, userId, { kind: "role_edit" }, () => performResumeRoleCore(ctx, userId, args));
}

async function performResumeRoleCore(ctx: any, userId: Id<"users">, args: { role_id: string }): Promise<any> {
  const role = await requireRole(ctx, userId, args.role_id, "admin");
  if (role.status !== "paused") return await ctx.db.get(role._id);
  await ctx.db.patch(role._id, { status: "active", updated_at: Date.now() });
  const standing = await standingConversationOf(ctx, role);
  // Only the triggers the role's pause paused (S25). A pause by hand clears
  // the stamp (agentTasks.applyPause), so one the person paused since stays.
  for (const t of standing ? await liveRoutinesOf(ctx, standing) : []) {
    if (String(t.paused_by_role_id ?? "") !== String(role._id)) continue;
    await applyResume(ctx, t);
    await ctx.db.patch(t._id, { paused_by_role_id: undefined });
  }
  // A session that began waiting while the role was paused fired nothing:
  // its check runs again now that the trigger is armed.
  for (const under of await sessionsUnder(ctx, role)) await ctx.scheduler?.runAfter(0, internal.notifications.checkNeedsInput, { conversation_id: under._id });
  await noteRoleChange(ctx, userId, "role_edit", role, await ctx.db.get(role._id));
  return await ctx.db.get(role._id);
}

// restart — kill and resume the standing session. `fresh` moves the seat to
// a new conversation seeded the way a first standing session is, and retires
// the old one (reseatRole).
const FRESH_SEAT_START_MS = 2 * 60_000;

async function latestRestartSeated(ctx: any, role: any, conv: any): Promise<boolean> {
  const row = await ctx.db.query("org_changes").withIndex("by_subject", (q: any) => q.eq("subject.id", String(role._id))).order("desc").first();
  return !!row?.effects?.restarted_fresh && String(row.after?.standing_session?.conversation_id ?? "") === String(conv._id);
}

/** A seat's start still on its way: under two minutes old, and neither the
 *  row nor its start command reports that it failed. */
async function seatStartPending(ctx: any, conv: any): Promise<boolean> {
  const startedAt = conv.started_at ?? 0;
  if (conv.session_error || Date.now() - startedAt >= FRESH_SEAT_START_MS) return false;
  const executed: any[] = await ctx.db.query("daemon_commands").withIndex("by_user_pending", (q: any) => q.eq("user_id", conv.user_id).gte("executed_at", startedAt)).collect();
  return !executed.some((c) => c.command === "start_session" && c.error && String(JSON.parse(c.args ?? "{}").conversation_id ?? "") === String(conv._id));
}

/** The machine a seat ran on, while it is online; else routing chooses. */
async function onlineDeviceOf(ctx: any, conv: any): Promise<string | undefined> {
  if (!conv.owner_device_id) return undefined;
  const devices: any[] = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", conv.user_id)).collect();
  const device = devices.find((d) => d.device_id === conv.owner_device_id);
  return device && Date.now() - device.last_seen < DEVICE_ONLINE_MS ? device.device_id : undefined;
}

/** The turns a session has not taken yet: sent and waiting, or parked. */
async function queuedTurnsOf(ctx: any, conversationId: Id<"conversations">): Promise<any[]> {
  const rows: any[] = [];
  for (const status of ["pending", "held"] as const) {
    rows.push(...await ctx.db.query("pending_messages").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversationId).eq("status", status)).collect());
  }
  return rows.sort(byQueueOrder);
}

/** A trigger a role's own fault stopped (failed slots, or completed with a
 *  killed session) rather than a person's cancel. */
const faultStopped = (t: any) => t.status === "failed" || (t.status === "completed" && !!t.canceled_on_kill_at);

// A fresh restart's old seat hands its work to the new one before the role's
// routines arm there, so they find their own rows instead of arming new ones.
// Every live trigger the old seat armed (inline, its runs posting back, or a
// --spawn whose runs report to it) points at the new seat. The role's own
// check, agenda, inbox look and event triggers move in whatever state they
// stand: one the person cancelled stays cancelled, one they paused stays
// paused, one a fault stopped comes back armed (S25). Its queued turns, a
// person's parked message included, wait behind the new seat's opening; an
// opening the old seat never took is the new one's twin and stays. A turn
// typed into the old pane or failed there goes with the kill, and finished
// triggers stay on the old thread.
async function carrySeat(ctx: any, role: any, fromId: Id<"conversations">, to: any): Promise<void> {
  const from = String(fromId);
  const repoint = (t: any) => ({
    ...(String(t.originating_conversation_id ?? "") === from ? { originating_conversation_id: to._id } : {}),
    ...(String(t.target_conversation_id ?? "") === from ? { target_conversation_id: to._id } : {}),
    ...(String(t.created_by_conversation_id ?? "") === from ? { created_by_conversation_id: to._id } : {}),
  });
  const inline: any[] = await ctx.db.query("agent_tasks").withIndex("by_originating_conversation", (q: any) => q.eq("originating_conversation_id", fromId)).collect();
  for (const trigger of inline) {
    const rolesOwn = String(trigger.role_id ?? "") === String(role._id) && trigger.status !== "cancelled";
    if (!isLiveTrigger(trigger) && !rolesOwn) continue;
    await patchTask(ctx, trigger, repoint(trigger));
    if (rolesOwn && faultStopped(trigger)) await applyReactivate(ctx, (await ctx.db.get(trigger._id))!);
  }
  const spawned: any[] = await ctx.db.query("agent_tasks").withIndex("by_created_by_conversation", (q: any) => q.eq("created_by_conversation_id", fromId)).collect();
  for (const trigger of spawned) if (isLiveTrigger(trigger)) await patchTask(ctx, trigger, repoint(trigger));
  await refreshArmedTriggerKind(ctx, to._id);

  const queued = (await queuedTurnsOf(ctx, fromId)).filter((row) => !isBootstrapPrompt(row.content));
  if (!queued.length) return;
  const ahead: any[] = await ctx.db.query("pending_messages").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", to._id)).collect();
  const after = Math.max(Date.now(), ...ahead.map(queueOrder)) + 1;
  for (const [i, row] of queued.entries()) {
    await ctx.db.patch(row._id, { conversation_id: to._id, owner_user_id: to.user_id, kill_generation: to.pending_kill_generation ?? 0, queue_at: after + i, moved_from_conversation_id: row.moved_from_conversation_id ?? fromId });
  }
  if (queued.some((row) => row.status === "pending")) await ctx.db.patch(to._id, { has_pending_messages: true });
  await clearHasPendingIfQuiet(ctx, fromId);
}

export async function performRestartRole(ctx: any, userId: Id<"users">, args: { role_id: string; fresh?: boolean }): Promise<any> {
  const role = await requireRole(ctx, userId, args.role_id, "admin");
  const conv = await standingConversationOf(ctx, role);
  if (!conv) throw new Error("This role has no standing session yet (cast role create provisions one, or run cast role provision)");
  if (!args.fresh) {
    // A restart is a person's gesture: it brings a closed, stashed or killed
    // seat back to the list the way a session's Restart does.
    const { conv: seat } = await resolveRestartTarget(ctx, conv.user_id, conv._id, {});
    await enqueueKillAndResume(ctx, conv.user_id, seat);
    return { role_id: role._id, conversation_id: conv._id, short_id: conv.short_id };
  }
  refuseReseat(role, "restart it fresh");
  const shortOf = (c: any) => c.short_id ?? String(c._id).slice(0, 7);
  // A second press: the seat a fresh restart started moments ago, whose start
  // is still on its way, is already the fresh session. The role's latest log
  // row must be that restart, so an old previous_standing never matches. A
  // seat that failed to start, or never did, is restarted again for real.
  if (role.previous_standing_conversation_id && String(role.previous_standing_conversation_id) !== String(conv._id)
    && !conv.message_count && await seatStartPending(ctx, conv)
    && await latestRestartSeated(ctx, role, conv)) {
    const prev = await ctx.db.get(role.previous_standing_conversation_id);
    return { role_id: role._id, conversation_id: conv._id, short_id: shortOf(conv), fresh: true, already_fresh: true, previous_conversation_id: role.previous_standing_conversation_id, previous_short_id: prev ? shortOf(prev) : undefined };
  }
  // The new seat is hosted by the old seat's runner, who must still be on the team.
  if (role.scope_type === "team" && role.team_id) {
    const member = await ctx.db.query("team_memberships").withIndex("by_user_team", (q: any) => q.eq("user_id", conv.user_id).eq("team_id", role.team_id)).first();
    if (!member) throw new Error(`${personName(await ctx.db.get(conv.user_id))}, who runs @${role.handle}'s seat, is no longer on the team: run cast role move @${role.handle} on a team member's machine first, then restart it fresh`);
  }
  return reseatRole(ctx, userId, role, conv, { fresh: true });
}

// A role that is retired has no seat to move, and a paused one would start
// its routines and opening on the new seat as if it ran.
function refuseReseat(role: any, then: string): void {
  if (role.status === "retired") throw new Error("That role is retired");
  if (role.status === "paused") throw new Error(`@${role.handle} is paused: resume it first (cast role resume @${role.handle}), then ${then}`);
}

// The one way a role's seat moves to another session, for a fresh restart,
// `cast role adopt` and a handoff from the seat (moveSeatToContinuation).
// The old seat retires: its anchor decommissioned, its seat markers cleared,
// its thread kept as the role's previous standing session, and its session
// killed once its work has moved. The new seat is either a fresh session
// seeded like a first standing session, run where the old one ran (its runner
// and its machine, not the caller's), or an existing session that becomes the
// seat the way provision --adopt seats one. Either way it keeps the old seat's
// Slack channels, a project whose canonical session was the old seat points at
// it, and what the old seat was waiting on moves with the role (carrySeat):
// its triggers in the state they stood in and its queued turns. The kill then
// takes only what was the old process's own. It cannot be undone from the org
// history: the old session is already killed.
type NewSeat = { fresh: true } | { adopt: any; via: "adopt" | "handoff" };

async function reseatRole(ctx: any, userId: Id<"users">, role: any, conv: any, to: NewSeat): Promise<any> {
  const shortOf = (c: any) => c.short_id ?? String(c._id).slice(0, 7);
  // A message on the fenced delivery path holds a place in the old session's
  // own sequence, so it cannot move to another session.
  const verb = "fresh" in to ? "restart it fresh" : to.via === "handoff" ? "hand it off" : "adopt a session";
  const fenced = (await queuedTurnsOf(ctx, conv._id)).filter(isFencedPendingMessage).length;
  if (fenced) throw new Error(`@${role.handle}'s seat has ${fenced} queued message${fenced === 1 ? "" : "s"} that cannot move to a new session: let ${fenced === 1 ? "it" : "them"} deliver, or cancel ${fenced === 1 ? "it" : "them"}, then ${verb}`);
  return withOrgChange(ctx, userId, { kind: "adopt" }, async () => {
    const now = Date.now();
    const anchor = await ctx.db.get(role.anchor_id);
    const retiring = anchor && anchor.status !== "decommissioned" ? anchor : null;
    const previous = { conversation_id: String(conv._id), short_id: shortOf(conv) };
    await noteOrgChange(ctx, userId, whereOfRole(role), { kind: "adopt", subject: roleSubject(role), before: { standing_session: previous }, effects: "fresh" in to ? { restarted_fresh: { previous } } : { reseated: { previous, via: to.via } } });
    const channels: any[] = anchor ? await ctx.db.query("anchor_channels").withIndex("by_anchor", (q: any) => q.eq("anchor_id", anchor._id)).collect() : [];
    // The old anchor steps aside so the role can hold a new one; its session
    // is killed only once its work has moved (carrySeat).
    if (retiring) await ctx.db.patch(retiring._id, { status: "decommissioned", updated_at: now });
    await ctx.db.patch(conv._id, { standing_role_id: undefined, anchor_id: undefined, acting_user_id: undefined, updated_at: now });
    await ctx.db.patch(role._id, { previous_standing_conversation_id: conv._id, updated_at: now });
    const seat = "fresh" in to
      ? {
        project_path: conv.project_path ?? undefined,
        model: conv.model ?? anchor?.model ?? undefined,
        // A backend a device can start (not the hosted assistant's).
        agent_type: BACKENDS.has(conv.agent_type) ? conv.agent_type : undefined,
        fresh: true,
        host_user_id: conv.user_id,
        target_device_id: await onlineDeviceOf(ctx, conv),
      }
      : { adopt_conversation_id: String(to.adopt._id), host_user_id: to.adopt.user_id };
    const reread = await ctx.db.get(role._id);
    const provisioned = await withOrgChange(ctx, userId, { kind: "adopt" }, () =>
      performProvisionRoleCore(ctx, userId, { role_id: String(role._id), ...seat, carry_from: conv._id }, reread));
    if (retiring) await decommissionAnchorRow(ctx, retiring, { keepChannels: true });
    for (const ch of channels) await ctx.db.patch(ch._id, { anchor_id: provisioned.anchor_id });
    if (provisioned.conversation_id) {
      // Any workspace, past the access chokepoint: each project already named this seat as its session.
      const pointing: any[] = await ctx.db.query("projects").withIndex("by_default_session", (q: any) => q.eq("default_session_id", conv._id)).collect();
      for (const project of pointing) await ctx.db.patch(project._id, { default_session_id: provisioned.conversation_id });
    }
    return { role_id: role._id, conversation_id: provisioned.conversation_id, short_id: provisioned.short_id, ...("fresh" in to ? { fresh: true } : { adopted: true }), previous_conversation_id: conv._id, previous_short_id: previous.short_id };
  });
}

// adopt — `cast role adopt <handle> <session>`: an existing session becomes
// the role's standing session, and the old seat retires the way a fresh
// restart retires it. The session must pass what provision --adopt asks of
// one (requireAdoptable: the caller's own, or a teammate's the role's runner
// runs; in the role's team; not a hand and not another role's seat). Naming
// the seat it already has is a no-op. A role with no seat yet is provisioned
// onto the session, which is what `cast role provision --adopt` does.
export async function performAdoptRole(ctx: any, userId: Id<"users">, args: { role_id: string; session: string }): Promise<any> {
  const role = await requireRole(ctx, userId, args.role_id, "admin");
  refuseReseat(role, "adopt a session");
  const target = await requireAdoptable(ctx, userId, role, args.session);
  const conv = await standingConversationOf(ctx, role);
  const shortOf = (c: any) => c.short_id ?? String(c._id).slice(0, 7);
  if (conv && String(conv._id) === String(target._id)) return { role_id: role._id, conversation_id: conv._id, short_id: shortOf(conv), already: true };
  if (!conv) {
    const provisioned = await performProvisionRole(ctx, userId, { role_id: String(role._id), adopt_conversation_id: String(target._id) });
    return { role_id: role._id, conversation_id: provisioned.conversation_id, short_id: provisioned.short_id, adopted: true };
  }
  return reseatRole(ctx, userId, role, conv, { adopt: target, via: "adopt" });
}

export const adopt = mutation({
  args: { api_token: v.optional(v.string()), role_id: v.string(), session: v.string() },
  handler: async (ctx, { api_token, ...args }) => performAdoptRole(ctx, await requireCaller(ctx, api_token), args),
});

// A role's standing session handed off to a continuation (handoff.start, in
// the mutation that created it): the role moves there. The caller already
// runs or owns the seat (findHandoffSource), which is what lets it hand the
// seat on, so no role admin check stands between a seat and its successor.
// A session that is not a live role's seat changes nothing.
export async function moveSeatToContinuation(ctx: any, userId: Id<"users">, source: any, childId: Id<"conversations">): Promise<void> {
  if (!source.standing_role_id) return;
  const role = await ctx.db.get(source.standing_role_id);
  if (!role || role.status === "retired") return;
  const seat = await standingConversationOf(ctx, role);
  if (!seat || String(seat._id) !== String(source._id)) return;
  refuseReseat(role, "hand it off");
  await reseatRole(ctx, userId, role, seat, { adopt: await ctx.db.get(childId), via: "handoff" });
}

// move — run a role on the caller's machine: its standing session is pulled
// onto the caller's device the way `cast pull` does it, and across accounts
// it then runs and bills under the caller. Nothing on the role or its anchor
// changes: who runs the role and in which folder are read from that session
// (lib/seatPlace), and the destination daemon resolves the folder to its own
// checkout of the same repo.
// Any move clears the failover line (roleFailover.ts), since a person or the
// sweep has now chosen where it runs.
export async function performMoveRole(ctx: any, userId: Id<"users">, args: { role_id: string; device_id: string }): Promise<any> {
  return moveStandingSession(ctx, userId, await requireRole(ctx, userId, args.role_id, "admin"), args.device_id);
}

/** The move itself, for a caller already allowed to move this role: an admin
 *  (performMoveRole), or the prior runner taking it back onto their own
 *  machine after a failover (roleFailover.performMoveRoleBack). */
export async function moveStandingSession(ctx: any, userId: Id<"users">, role: any, deviceId: string): Promise<any> {
  const standing = await standingConversationOf(ctx, role);
  if (!standing) throw new Error("This role has no standing session yet (cast role provision seats one)");
  const moved = await performReparentSessionToDevice(ctx, userId, { session_id: String(standing._id), device_id: deviceId });
  if (role.failover) await ctx.db.patch(role._id, { failover: undefined });
  return { role_id: role._id, handle: role.handle, conversation_id: standing._id, label: moved.label, device_id: moved.device_id, cross_user: moved.cross_user };
}

// The switch (org-staffing.md S23.1): Starts work on its own, logged on the charter as a doc entry. `on` is the switch; `trust` is the
// stage word one release of clients still sends, read through the same
// mapping (understand is off, decide and direct are on, and decide is never
// written again).
export type SetTrustArgs = { role_id: string; on?: boolean; trust?: string; from_session?: string; api_token?: string; human_decision?: string };
export async function performSetTrust(ctx: any, userId: Id<"users">, args: SetTrustArgs): Promise<any> {
  return withOrgChange(ctx, userId, { kind: "trust" }, () => performSetTrustCore(ctx, userId, args));
}

async function performSetTrustCore(ctx: any, userId: Id<"users">, args: SetTrustArgs): Promise<any> {
  const role = await requireRole(ctx, userId, args.role_id, "admin");
  const on = typeof args.on === "boolean" ? args.on : typeof args.trust === "string" ? switchFromStageWord(args.trust) : null;
  if (on === null) throw new Error(`Say on or off${args.trust ? ` (not "${args.trust}")` : ""}: cast role autonomy @${role.handle} on|off`);
  const previous = trustOf(role);
  const previousOn = roleStartsOnItsOwn(role);
  const trust = trustForSwitch(on);
  const now = Date.now();
  await ctx.db.patch(role._id, { trust, updated_at: now });
  await recordAuthorityEvent(ctx, {
    kind: "org_role_trust_changed", actor_user_id: userId, team_id: role.team_id, role_id: role._id,
    ...(args.from_session ? await actorConversationFor(ctx, args.from_session) : {}),
    detail: { before: { trust: previous }, after: { trust } },
  });
  if (role.charter_doc_id && previousOn !== on) {
    const charter = await ctx.db.get(role.charter_doc_id);
    if (charter) {
      const user = await ctx.db.get(userId);
      const entries = [...(charter.entries ?? []), { type: "note", timestamp: now, content: `${user?.name ?? "A person"} ${autonomyChangeWords(on)}`, author: user?.name ?? "a person" }];
      await ctx.db.patch(charter._id, { entries, updated_at: now });
    }
  }
  const updated = await ctx.db.get(role._id);
  await noteRoleChange(ctx, userId, "trust", role, updated);
  return { ...updated, on, previous_on: previousOn, previous_trust: previous };
}

// A daily limit is a number a person sets, or null to lift it (no limit);
// undefined leaves the stored value as it is.
type SetCapsArgs = { role_id: string; hands?: number | null; wakes?: number | null; tokens?: number | null; cards?: number; line_on?: boolean; from_session?: string; api_token?: string; human_decision?: string };

export async function performSetCaps(ctx: any, userId: Id<"users">, args: SetCapsArgs): Promise<any> {
  return withOrgChange(ctx, userId, { kind: "budget" }, () => performSetCapsCore(ctx, userId, args));
}

async function performSetCapsCore(ctx: any, userId: Id<"users">, args: SetCapsArgs): Promise<any> {
  const role = await requireRole(ctx, userId, args.role_id, "admin");
  const caps = capsFor(role);
  const pos = (n: number | undefined, name: string) => {
    if (n === undefined) return undefined;
    if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non negative number`);
    return Math.floor(n);
  };
  const daily = (n: number | null | undefined, name: string, stored: number | undefined) => (n === null ? undefined : pos(n, name) ?? stored);
  const limits = { hands_per_day: daily(args.hands, "--hands", caps.hands_per_day), wakes_per_day: daily(args.wakes, "--wakes", caps.wakes_per_day), tokens_per_day: daily(args.tokens, "--tokens", caps.tokens_per_day) };
  const next = {
    ...Object.fromEntries(Object.entries(limits).filter(([, n]) => n !== undefined)),
    ...(args.cards !== undefined || role.caps?.cards !== undefined ? { cards: pos(args.cards, "--cards") ?? role.caps?.cards } : {}),
    // The line's start switch (learning-loop.md LL5), kept as stored unless a person sets it.
    ...(args.line_on !== undefined || role.caps?.line_on !== undefined ? { line_on: args.line_on ?? role.caps?.line_on } : {}),
  };
  await ctx.db.patch(role._id, { caps: next, updated_at: Date.now() });
  await recordAuthorityEvent(ctx, {
    kind: "org_role_caps_changed", actor_user_id: userId, team_id: role.team_id, role_id: role._id,
    ...(args.from_session ? await actorConversationFor(ctx, args.from_session) : {}),
    detail: { before: { caps }, after: { caps: next } },
  });
  const capped = await ctx.db.get(role._id);
  await noteRoleChange(ctx, userId, "budget", role, capped);
  return { ...capped, caps: next };
}

// authority — what the role may do OUTSIDE codecast (org-hire.md H4). The
// list is replaced whole: a grant is given by a person and revoked by a person,
// and the role reads the result in its frame. Same gate as trust and caps.
export type StoredAuthority = { id: string; kind: OrgAuthorityGrant["kind"]; label: string; scope?: string; limit?: OrgAuthorityGrant["limit"]; granted_by: Id<"users">; granted_at: number; expires_at?: number; template_instance_id?: Id<"org_template_instances">; decision_id?: string };
export async function performSetAuthority(ctx: any, userId: Id<"users">, args: { role_id: string; authority: OrgAuthorityGrant[]; revoke?: string[]; from_session?: string; api_token?: string; human_decision?: string; decision_id?: string; template_instance_id?: string }): Promise<any> {
  return withOrgChange(ctx, userId, { kind: "authority" }, () => performSetAuthorityCore(ctx, userId, args));
}
async function performSetAuthorityCore(ctx: any, userId: Id<"users">, args: { role_id: string; authority: OrgAuthorityGrant[]; revoke?: string[]; from_session?: string; api_token?: string; human_decision?: string; decision_id?: string; template_instance_id?: string }): Promise<any> {
  const role = await requireRole(ctx, userId, args.role_id, "admin");
  const now = Date.now();
  const revoke = new Set((args.revoke ?? []).map((id) => id.trim()));
  const kept: StoredAuthority[] = ((role.authority ?? []) as StoredAuthority[]).filter((g) => !revoke.has(g.id));
  const byId = new Map(kept.map((g) => [g.id, g]));
  const invalid = orgAuthorityGrantsError(args.authority ?? []);
  if (invalid) throw new Error(invalid);
  for (const g of args.authority ?? []) {
    const expires_at = g.expires ? now + intervalMs(g.expires) : undefined;
    const prior = byId.get(g.id);
    byId.set(g.id, {
      id: g.id, kind: g.kind, label: g.label.trim(), ...(g.scope ? { scope: g.scope } : {}), ...(g.limit ? { limit: g.limit } : {}),
      granted_by: userId, granted_at: prior?.granted_at ?? now, ...(expires_at ? { expires_at } : {}),
      ...(args.template_instance_id ? { template_instance_id: args.template_instance_id as Id<"org_template_instances"> } : prior?.template_instance_id ? { template_instance_id: prior.template_instance_id } : {}),
      ...(args.decision_id ? { decision_id: args.decision_id } : prior?.decision_id ? { decision_id: prior.decision_id } : {}),
    });
  }
  const authority = [...byId.values()];
  if (authority.length > 50) throw new Error("A role holds at most fifty grants of authority");
  await ctx.db.patch(role._id, { authority, updated_at: now });
  if (role.charter_doc_id) {
    const charter = await ctx.db.get(role.charter_doc_id);
    if (charter) {
      const user = await ctx.db.get(userId);
      const content = authority.length ? `Authority outside codecast: may ${authorityWords(authority as any)}` : "Authority outside codecast: none";
      await ctx.db.patch(charter._id, { entries: [...(charter.entries ?? []), { type: "note", timestamp: now, content, author: user?.name ?? "a person" }], updated_at: now });
    }
  }
  const after = await ctx.db.get(role._id);
  await recordAuthorityEvent(ctx, {
    kind: "org_role_authority_changed", actor_user_id: userId, team_id: role.team_id, role_id: role._id,
    ...(args.from_session ? await actorConversationFor(ctx, args.from_session) : {}),
    detail: { before: { authority: role.authority ?? [] }, after: { authority: after?.authority ?? [] } },
  });
  await noteRoleChange(ctx, userId, "authority", role, after);
  return { ...after, authority };
}

// wake — a person (or their session) writes to the role: a message into its
// standing session (org-staffing.md S25), delivered exactly as `cast send`
// delivers it, so the role knows who wrote and can answer with `cast send`.
// From a terminal with no session it carries the person's name.
export async function performWakeRole(ctx: any, userId: Id<"users">, args: { role_id: string; message: string; from_session?: string }): Promise<any> {
  const role = await requireRole(ctx, userId, args.role_id, "access");
  const conv = await standingConversationOf(ctx, role);
  if (!conv) throw new Error("This role has no standing session yet");
  const from = args.from_session?.trim() || undefined;
  const sent = await performSessionSend(ctx, userId, { to: String(conv._id), target: conv, from, body: args.message, direct: !from });
  return { role_id: role._id, conversation_id: conv._id, short_id: conv.short_id, pending_message_id: sent.message_id, ...sent };
}

// The role read its brief from its own session: the clock `cast brief` diffs
// against moves to now, so the next read shows what changed since this one.
export const markBriefRead = internalMutation({
  args: { role_id: v.id("org_roles"), session: v.string() },
  handler: async (ctx, args) => {
    const role = await ctx.db.get(args.role_id);
    const standing = role ? await standingConversationOf(ctx, role) : null;
    if (!role || !standing || (standing.session_id !== args.session && String(standing._id) !== args.session)) return false;
    await ctx.db.patch(role._id, { checked_at: Date.now() });
    return true;
  },
});

// brief edit — the narrative from stdin; its first line mirrors into the
// standing session's thread state (the same four fields stateCommand writes).
export async function performBriefEdit(ctx: any, userId: Id<"users">, args: { role_id: string; content: string; from_session?: string; base?: string; force?: boolean }): Promise<any> {
  const role = await requireRole(ctx, userId, args.role_id, "access");
  // Who may write: the role's own standing session, or a person who can
  // reshape the role (its parent side).
  const from = await callerSession(ctx, userId, args.from_session);
  const isOwnSession = !!from && String(from.standing_role_id ?? "") === String(role._id);
  if (!isOwnSession && !(await userCanAdminRole(ctx, userId, role))) {
    throw new Error("Only the role's own session or an admin of the role may edit its brief");
  }
  const content = args.content.trim();
  if (!content) throw new Error("An empty brief: pass the narrative on stdin");
  // The role reads its brief at every wake, so its own save stays inside the
  // budget (org-staffing.md S38): it condenses before it grows. A person's
  // edit is not capped.
  const budget = briefBudget(content);
  if (isOwnSession && budget.over) throw new Error(briefOverBudgetMessage(budget));
  const now = Date.now();
  let briefDocId = role.brief_doc_id;
  const briefDoc = briefDocId ? await ctx.db.get(briefDocId) : null;
  const dropped = isOwnSession ? standingDropRefusal(briefDoc?.content, content) : null;
  if (dropped) throw new Error(dropped);
  let revision = docRevision(content, 0);
  if (!briefDoc) {
    briefDocId = await insertBriefDoc(ctx, userId, role, content);
    await ctx.db.patch(role._id, { brief_doc_id: briefDocId, updated_at: now });
  } else {
    // `base` is the revision `cast brief` handed out: a person editing the
    // brief, or another session's save, since then refuses this one.
    ({ revision } = await writeDocBody(ctx, briefDoc, { content, title: briefDoc.title }, {
      writer: await cliDocWriter(ctx, userId, args.from_session), base: args.base, force: args.force, requireBase: true,
      reread: `re-read it with \`cast brief${role.handle ? ` @${role.handle}` : ""}\``,
    }));
  }
  const mirror = await mirrorBriefState(ctx, role, content);
  return { role_id: role._id, brief_doc_id: briefDocId, brief_revision: revision, ...mirror };
}

// tune — a role changes how its own check runs (org-staffing.md S38): how
// often, behind what gate, looking at what first. It takes no trigger id: the
// check is found from the role, so a role's session never names, lists or
// edits any other trigger to tune itself. The cadence stays inside WAKE_TUNE;
// outside it the refusal says to propose a routine change. One org log row
// (routine_tune) with the reason, taken back like any other change, and one
// revision of the trigger.
export async function performTuneRoutine(
  ctx: any,
  userId: Id<"users">,
  args: { role_id: string; every?: string; precheck?: string; focus?: string; why: string; from_session?: string },
): Promise<{ role_id: Id<"org_roles">; handle: string; trigger: string | null; changed: string[]; wake: RoleWake; next_run_at: number | null }> {
  const role = await requireRole(ctx, userId, args.role_id, "access");
  if (role.status === "retired") throw new Error("That role is retired");
  const from = await callerSession(ctx, userId, args.from_session);
  const isOwnSession = !!from && String(from.standing_role_id ?? "") === String(role._id);
  if (!isOwnSession && !(await userCanAdminRole(ctx, userId, role))) throw new Error("Only the role's own session or an admin of the role may tune its check");
  const why = args.why.trim();
  if (!why) throw new Error("Say why: --why \"<what changed about the pace of the work>\"");
  const tooLong = (label: string, text: string | undefined, max: number) => { if ((text ?? "").trim().length > max) throw new Error(`The ${label} is ${text!.trim().length} characters; keep it under ${max}`); };
  tooLong("reason", why, WAKE_TUNE.why_chars);
  tooLong("focus", args.focus, WAKE_TUNE.focus_chars);
  tooLong("precheck", args.precheck, WAKE_TUNE.precheck_chars);
  let interval: number | undefined;
  if (args.every !== undefined) {
    const ms = orgEveryToMs(args.every);
    if (!ms) throw new Error(`"${args.every}" is not a cadence like 12h, 1d or 3d`);
    const refusal = wakeTuneRefusal(ms);
    if (refusal) throw new Error(refusal);
    interval = ms;
  }
  const routine = await roleCheckOf(ctx, role);
  if (!routine) throw new Error(`@${role.handle} has no check running to tune`);
  return applyRoutineTune(ctx, userId, role, routine, { every_ms: interval, precheck: args.precheck, focus: args.focus, why }, args.from_session ? { door: "cli", gesture: "command" } : { door: "settings", gesture: "save" });
}

/** The role's own check as it runs, or null: the one trigger a tune may touch. */
export async function roleCheckOf(ctx: any, role: any): Promise<any | null> {
  const standing = await standingConversationOf(ctx, role);
  return standing ? await findRoleRoutine(ctx, role, standing) : null;
}

/** The write behind a tune, with no bounds of its own: the role's door checks
 *  them (performTuneRoutine), and a routine change a person accepted for the
 *  role's own check lands here too (orgInit.applyRoutine), so both leave the
 *  same row and the same revision. */
export async function applyRoutineTune(
  ctx: any,
  userId: Id<"users">,
  role: any,
  routine: any,
  change: { every_ms?: number; precheck?: string; focus?: string; why: string },
  head: { door: "cli" | "settings" | "proposal"; gesture: "command" | "save" | "accept_change" },
): Promise<{ role_id: Id<"org_roles">; handle: string; trigger: string | null; changed: string[]; wake: RoleWake; next_run_at: number | null }> {
  const before = roleWakeOf(routine);
  const wanted: RoleWake = {
    ...before,
    ...(change.every_ms !== undefined ? { every_ms: change.every_ms } : {}),
    ...(change.precheck !== undefined ? { precheck: change.precheck.trim() || null } : {}),
    ...(change.focus !== undefined ? { focus: change.focus.trim() || null } : {}),
  };
  if (wanted.every_ms === before.every_ms && wanted.precheck === before.precheck && wanted.focus === before.focus) throw new Error("Nothing to change: the check already runs that way");
  return withOrgChange(ctx, userId, { kind: "routine_tune", subject: roleSubject(role), ...head }, async () => {
    const now = Date.now();
    const cadenceMoved = wanted.every_ms !== before.every_ms;
    const result = await applyTaskUpdate(ctx, routine, {
      // A new cadence starts now; a check tuned from inside its own run takes
      // the new interval at the arming after that run.
      ...(cadenceMoved ? { interval_ms: wanted.every_ms!, ...(routine.status === "scheduled" ? { run_at: now + wanted.every_ms! } : {}) } : {}),
      ...(wanted.precheck !== before.precheck ? { precheck: wanted.precheck ?? "" } : {}),
      ...(wanted.focus !== before.focus ? { role_focus: wanted.focus ?? "" } : {}),
      tune_why: change.why,
      // A person's tune: the cadence and focus are the role's admins' to set,
      // the precheck runs on the seat's machine (applyTaskUpdate, assertMayRewrite).
    }, { userId, source: "cli", person: true });
    if (!result.ok) throw new Error("The check cannot be changed right now; try again when this run has ended");
    await ctx.db.patch(routine._id, { tuned_at: now });
    const tuned = await ctx.db.get(routine._id);
    const logged = (w: RoleWake, extra: { why?: string } = {}) => ({ agent_task_id: String(routine._id), title: routine.title as string, ...(w.every_ms ? { every: msToEvery(w.every_ms) } : {}), precheck: w.precheck, focus: w.focus, ...extra });
    await noteOrgChange(ctx, userId, whereOfRole(role), {
      kind: "routine_tune", subject: roleSubject(role),
      before: { routine: logged(before) }, after: { routine: logged(wanted, { why: change.why }) },
      labels: await labelsOf(ctx, [String(role._id)]),
    });
    return { role_id: role._id, handle: role.handle, trigger: routine.short_id ?? null, changed: result.changed.filter((f) => f !== "tune_why" && f !== "run_at"), wake: roleWakeOf(tuned), next_run_at: tuned.run_at ?? null };
  });
}

// The first line (plus the Status:/Next:/Blocked: lines) is the standing
// session's thread state, written through the one path `cast state` uses.
// The status word after "Status:" is read the way `cast state --status`
// reads its flag; anything else is "working". One mirror for every path that
// writes a brief: cast brief edit, docs.update, the collab editor's snapshot.
export async function mirrorBriefState(ctx: any, role: any, content: string): Promise<{ state: string; status: string; mirrored: boolean }> {
  const conv = await standingConversationOf(ctx, role);
  const text = normalizeThreadState(briefStateText(content));
  const statusLine = content.split("\n").find((l) => /^Status:/i.test(l.trim())) ?? "";
  const status = parseThreadStateStatus(statusLine.replace(/^Status:\s*/i, "").trim().split(/\s+/)[0] ?? "") ?? "working";
  if (conv && text) await performSetThreadState(ctx, conv, text, status);
  return { state: text.split("\n")[0], status, mirrored: !!(conv && text) };
}

// The role a brief or charter doc belongs to: the doc carries no back pointer,
// so the boundary's roles are scanned for the one naming this doc.
async function rolesOwningDoc(ctx: Ctx, doc: any, field: "brief_doc_id" | "charter_doc_id"): Promise<any[]> {
  const rows: any[] = doc.team_id
    ? await ctx.db.query("org_roles").withIndex("by_team", (q: any) => q.eq("team_id", doc.team_id)).collect()
    : await ctx.db.query("org_roles").withIndex("by_scope_user", (q: any) => q.eq("scope_user_id", doc.user_id)).collect();
  return rows.filter((role) => String(role[field] ?? "") === String(doc._id));
}

// After any write to a brief's content, whichever path wrote it: its first
// line mirrors into the standing session's state (T2). Other doc types are
// untouched; a charter is read at the role's next run.
export async function afterRoleDocWrite(ctx: Ctx, doc: any, content: string): Promise<void> {
  if (doc?.doc_type !== "brief") return;
  for (const role of await rolesOwningDoc(ctx, doc, "brief_doc_id")) await mirrorBriefState(ctx, role, content);
}

// The session the caller RUNS (lib/actor: identity follows the token). A row
// the caller can merely read (a team role's standing session is team
// visible) is not the caller's own session and grants nothing.
async function callerSession(ctx: any, userId: Id<"users">, ref?: string): Promise<any | null> {
  if (!ref) return null;
  return await findConversationByAnyRefWhere(ctx, ref, async (c: any) => String(c.user_id) === String(userId));
}

// The state line of a brief: its first line, then the labelled lines the
// thread state renders as labels (Status:, Next:, Blocked:).
export function briefStateText(content: string): string {
  const lines = content.split("\n").map((l) => l.trim());
  const first = lines.find((l) => l.length > 0) ?? "";
  const labelled = lines.filter((l) => /^(Status|Next|Blocked):/i.test(l));
  return [first, ...labelled].join("\n");
}

// The role a calling session speaks for, with what the line needs to start:
// the switch, the review backend, and the session's own agent.
export async function roleForSession(ctx: Ctx, userId: Id<"users">, sessionRef: string): Promise<any | null> {
  const conv = await callerSession(ctx, userId, sessionRef);
  const roleId = conv?.standing_role_id ?? conv?.org_role_id;
  if (!conv || !roleId) return null;
  const role = await ctx.db.get(roleId);
  if (!role) return null;
  return {
    role_id: role._id,
    short_id: role.short_id,
    handle: role.handle,
    name: role.name,
    status: role.status,
    trust: trustOf(role),
    starts_on_its_own: roleStartsOnItsOwn(role),
    review_backend: role.review_backend ?? null,
    // the-line.md L2: `cast workflow run` with no file runs this slug.
    line_workflow_slug: lineSlugOf(role),
    own_agent: conv.agent_type,
    is_standing: String(conv.standing_role_id ?? "") === String(role._id),
    counters: await countersNow(ctx, role, Date.now()),
    caps: capsFor(role),
  };
}

export const pause = mutation({
  args: { api_token: v.optional(v.string()), role_id: v.string() },
  handler: async (ctx, { api_token, ...args }) => performPauseRole(ctx, await requireCaller(ctx, api_token), args),
});
export const resume = mutation({
  args: { api_token: v.optional(v.string()), role_id: v.string() },
  handler: async (ctx, { api_token, ...args }) => performResumeRole(ctx, await requireCaller(ctx, api_token), args),
});
export const restart = mutation({
  args: { api_token: v.optional(v.string()), role_id: v.string(), fresh: v.optional(v.boolean()) },
  handler: async (ctx, { api_token, ...args }) => performRestartRole(ctx, await requireCaller(ctx, api_token), args),
});
export const move = mutation({
  args: { api_token: v.optional(v.string()), role_id: v.string(), device_id: v.string() },
  handler: async (ctx, { api_token, ...args }) => performMoveRole(ctx, await requireCaller(ctx, api_token), args),
});
export const setTrust = mutation({
  args: { api_token: v.optional(v.string()), role_id: v.string(), on: v.optional(v.boolean()), trust: v.optional(v.string()), from_session: v.optional(v.string()) },
  handler: async (ctx, { api_token, ...args }) => performSetTrust(ctx, await requireCaller(ctx, api_token), { ...args, api_token }),
});
// A role's on/off structure switches: each flip is logged in the
// role's history like the line's merge step.
type RoleSwitchArgs = { role_id: string; on: boolean; from_session?: string; api_token?: string; human_decision?: string };
async function setRoleSwitch(ctx: any, userId: Id<"users">, args: RoleSwitchArgs, field: "hires_freely" | "keeps_reports_inside", what: string): Promise<any> {
  const role = await requireRole(ctx, userId, args.role_id, "admin");
  if (role.status === "retired") throw new Error("That role is retired");
  const was = !!role[field];
  if (was !== args.on) {
    const now = Date.now();
    await ctx.db.patch(role._id, { [field]: args.on, updated_at: now });
    await ctx.db.insert("org_role_history", {
      role_id: role._id, user_id: userId, actor_type: "user", action: field, field,
      old_value: String(was), new_value: String(args.on), created_at: now,
    });
  }
  return await ctx.db.get(role._id);
}
const roleSwitchArgs = { api_token: v.optional(v.string()), role_id: v.string(), on: v.boolean(), from_session: v.optional(v.string()) };

// Leeway to hire (org schema `hires_freely`): on, the role brings its own
// hires online with no lead or person approving (orgProposals.routeHire).
export async function performSetHiresFreely(ctx: any, userId: Id<"users">, args: RoleSwitchArgs): Promise<any> {
  return setRoleSwitch(ctx, userId, args, "hires_freely", "Hiring without approval");
}
export const setHiresFreely = mutation({
  args: roleSwitchArgs,
  handler: async (ctx, { api_token, ...args }) => performSetHiresFreely(ctx, await requireCaller(ctx, api_token), { ...args, api_token }),
});
// Containment (org schema `keeps_reports_inside`): on, the roles reporting to
// this one keep their scopes inside its area. Off by default.
export async function performSetKeepsReportsInside(ctx: any, userId: Id<"users">, args: RoleSwitchArgs): Promise<any> {
  return setRoleSwitch(ctx, userId, args, "keeps_reports_inside", "Keeping reports inside the area");
}
export const setKeepsReportsInside = mutation({
  args: roleSwitchArgs,
  handler: async (ctx, { api_token, ...args }) => performSetKeepsReportsInside(ctx, await requireCaller(ctx, api_token), { ...args, api_token }),
});
export const setAuthority = mutation({
  args: {
    api_token: v.optional(v.string()), role_id: v.string(), from_session: v.optional(v.string()),
    authority: v.array(v.object({ id: v.string(), kind: v.union(v.literal("spend"), v.literal("publish"), v.literal("write"), v.literal("connect")), label: v.string(), scope: v.optional(v.string()), limit: v.optional(v.object({ usd_per_month: v.optional(v.number()), usd_per_day: v.optional(v.number()), per_day: v.optional(v.number()) })), expires: v.optional(v.string()) })),
    revoke: v.optional(v.array(v.string())),
    template_instance_id: v.optional(v.string()),
  },
  handler: async (ctx, { api_token, ...args }) => performSetAuthority(ctx, await requireCaller(ctx, api_token), { ...args, api_token }),
});
export const setCaps = mutation({
  args: { api_token: v.optional(v.string()), role_id: v.string(), hands: v.optional(v.union(v.number(), v.null())), wakes: v.optional(v.union(v.number(), v.null())), tokens: v.optional(v.union(v.number(), v.null())), cards: v.optional(v.number()), line_on: v.optional(v.boolean()), from_session: v.optional(v.string()) },
  handler: async (ctx, { api_token, ...args }) => performSetCaps(ctx, await requireCaller(ctx, api_token), { ...args, api_token }),
});
export const wake = mutation({
  args: { api_token: v.optional(v.string()), role_id: v.string(), message: v.string(), from_session: v.optional(v.string()) },
  handler: async (ctx, { api_token, ...args }) => performWakeRole(ctx, await requireCaller(ctx, api_token), args),
});
// Who reports to a role (org-roles-run-work.md R6). A person may add or
// remove themself; an admin of the role may name anyone in its boundary. In a
// team the fact is each person's managers list (orgPeople.writeManagers,
// org-people.md P3), so the role and the person read one home; a personal
// role, which has no memberships, keeps its own list.
export async function performSetReports(
  ctx: Ctx,
  userId: Id<"users">,
  args: { role_id: string; add?: Id<"users">[]; remove?: Id<"users">[]; set?: Id<"users">[]; from_session?: string },
): Promise<any> {
  const role = await requireRole(ctx, userId, args.role_id, "access");
  if (role.status === "retired") throw new Error("That role is retired");
  const admin = await userCanAdminRole(ctx, userId, role);
  const held = (role.team_id
    ? await rolePeopleIds(role, await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", role.team_id)).collect(), await ctx.db.query("org_roles").withIndex("by_team", (q: any) => q.eq("team_id", role.team_id)).collect())
    : (role.reports_user_ids ?? []).map(String)) as string[];
  // `set` is the whole list as a surface holds it (the Settings tab): the
  // difference against what is stored is taken here, so the same per person
  // rule below covers it.
  const wanted = args.set ? new Set(args.set.map(String)) : null;
  const add = (wanted ? args.set!.filter((uid) => !held.includes(String(uid))) : args.add ?? []).filter((uid) => !held.includes(String(uid)));
  const remove = (wanted ? held.filter((uid) => !wanted.has(uid)) : (args.remove ?? []).map(String)).filter((uid) => held.includes(String(uid))) as Id<"users">[];
  if (add.length + remove.length === 0) return role;
  for (const uid of [...add, ...remove]) {
    // The same rule as the person's page (orgPeople.mayEditManagersAs): one of
    // their managers may add or remove a role they answer for.
    if (String(uid) !== String(userId) && !admin && !(role.team_id && (await mayEditManagersAs(ctx, userId, await currentManagers(ctx, role.team_id, uid), [{ kind: "role", role_id: role._id }])))) {
      throw new Error("Only an admin of the role, one of the person's managers, or the person may change who reports to it");
    }
    const u = await ctx.db.get(uid);
    if (!u || u.is_bot) throw new Error("Only a person can report to a role");
    if (role.team_id ? !(await isTeamMember(ctx as any, uid, role.team_id)) : String(uid) !== String(role.scope_user_id)) {
      throw new Error(`${u.name ?? u.email ?? "That person"} is not in this workspace`);
    }
  }
  const me: ReportsTo = { kind: "role", role_id: role._id };
  if (role.team_id) {
    for (const uid of add) {
      // A person the role already reports up to (a founder asking a role they
      // manage to keep their goals) is not its report: the role keeps their
      // goals on its own list, and no loop enters anyone's managers.
      if (await chainReaches(ctx, role.team_id, me, { kind: "user", user_id: uid })) {
        const fresh: any = await ctx.db.get(role._id);
        await ctx.db.patch(role._id, { reports_user_ids: [...(fresh?.reports_user_ids ?? []), uid] });
      } else {
        await writeManagers(ctx, role.team_id, uid, [...(await currentManagers(ctx, role.team_id, uid)), me]);
      }
    }
    for (const uid of remove) {
      await writeManagers(ctx, role.team_id, uid, (await currentManagers(ctx, role.team_id, uid)).filter((p) => !samePartyRef(p, me)));
      // An entry the older list kept only for goals is not in their managers.
      await dropLegacyEntry(ctx, role._id, uid);
    }
  } else {
    const kept = held.filter((uid) => !remove.some((r) => String(r) === uid));
    await ctx.db.patch(role._id, { reports_user_ids: [...kept, ...add.map(String)] as Id<"users">[] });
  }
  const now = Date.now();
  const after = [...held.filter((uid) => !remove.some((r) => String(r) === uid)), ...add.map(String)];
  await ctx.db.patch(role._id, { updated_at: now });
  await ctx.db.insert("org_role_history", {
    role_id: role._id, user_id: userId, actor_type: "user", action: "reports", field: "reports_user_ids",
    old_value: JSON.stringify(held), new_value: JSON.stringify(after), created_at: now,
  });
  // The morning agenda (S33) follows who reports: armed with the first
  // person, paused with the last.
  const updated = await ctx.db.get(role._id);
  const agenda = await syncRoleAgenda(ctx, updated, await standingConversationOf(ctx, updated), now);
  return { ...updated, reports: after, agenda };
}

export const setReports = mutation({
  args: { api_token: v.optional(v.string()), role_id: v.string(), add: v.optional(v.array(v.id("users"))), remove: v.optional(v.array(v.id("users"))), set: v.optional(v.array(v.id("users"))), from_session: v.optional(v.string()) },
  handler: async (ctx, { api_token, ...args }) => performSetReports(ctx, await requireCaller(ctx, api_token), args),
});

export const tuneRoutine = mutation({
  args: { api_token: v.optional(v.string()), role_id: v.string(), every: v.optional(v.string()), precheck: v.optional(v.string()), focus: v.optional(v.string()), why: v.string(), from_session: v.optional(v.string()) },
  handler: async (ctx, { api_token, ...args }) => performTuneRoutine(ctx, await requireCaller(ctx, api_token), args),
});
export const briefEdit = mutation({
  args: { api_token: v.optional(v.string()), role_id: v.string(), content: v.string(), from_session: v.optional(v.string()), base: v.optional(v.string()), force: v.optional(v.boolean()) },
  handler: async (ctx, { api_token, ...args }) => performBriefEdit(ctx, await requireCaller(ctx, api_token), args),
});
export const selfForSession = query({
  args: { api_token: v.optional(v.string()), session: v.string() },
  handler: async (ctx, { api_token, session }) => roleForSession(ctx, await requireCaller(ctx, api_token), session),
});

/** Arm the recurring check (S25) and the needs-input trigger (S28) on every
 *  active role that lacks one. A role already armed is left as it is; a
 *  paused or retired role gets nothing. Run once after a deploy to backfill
 *  the roles seated before a trigger existed. */
export const armRoleRoutines = internalMutation({
  args: {},
  handler: async (ctx) => {
    const armed: string[] = [];
    for (const role of await ctx.db.query("org_roles").collect()) {
      if (role.status !== "active") continue;
      const standing = await standingConversationOf(ctx as any, role);
      if (!standing) continue;
      const before = await findRoleNeedsInputTrigger(ctx, standing, role);
      const r = await ensureRoleRoutine(ctx as any, role, standing);
      if (r.created) armed.push(`${role.short_id} ${r.short_id ?? ""}`.trim());
      const routeUp = before ? null : await findRoleNeedsInputTrigger(ctx, standing, role);
      if (routeUp) armed.push(`${role.short_id} ${routeUp.short_id ?? ""}`.trim());
    }
    return { armed };
  },
});

/** Decommission every live anchor of a team, in the caller's transaction.
 *  teams.retireTeam calls it through ctx.runMutation so teams.ts does not
 *  load the anchor and session-kill machinery on every call. */
export const decommissionTeamAnchors = internalMutation({
  args: { team_id: v.id("teams") },
  handler: async (ctx, args): Promise<number> => {
    const anchors = await ctx.db
      .query("anchors")
      .withIndex("by_team", (q: any) => q.eq("team_id", args.team_id))
      .collect();
    let retired = 0;
    for (const anchor of anchors) {
      if (anchor.status === "decommissioned") continue;
      await decommissionAnchorRow(ctx, anchor);
      retired++;
    }
    return retired;
  },
});
