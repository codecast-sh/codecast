import { beforeOrNamed, namerFor, personNamer, type Namer } from "./lib/personNaming";
import { query } from "./functions";
import { memberHandle } from "@codecast/shared/chat";
import { isWholeWorkspaceRole } from "@codecast/shared/contracts/orgLead";
import { sessionProjectId } from "@codecast/shared/contracts/sessionProject";
import { v } from "convex/values";
import { Doc, Id } from "./_generated/dataModel";
import { getAuthenticatedUserId } from "./pendingMessages";
import { checkConversationAccess, createTeamFeedFilter, isTeamMember } from "./privacy";
import { classifyWorkStates } from "./conversations";
import { isOrphanOrSubagent, type WorkState } from "./inboxFilters";
import { nestParentIdOf } from "./ccAccountsShared";
import { derivePresenceState } from "./presenceState";
import { WORKING_SET_RECENCY_MS, addressesAgent, inboxEpoch, extractRepoFromRemoteUrl, parseThreadStateStatus, threadStateHeadline, type ThreadStateStatus } from "@codecast/shared/contracts";
import { pagePictureUrl } from "./lib/sessionMedia";
import { storageUrl } from "./lib/storageUrl";
import { type GateReads, mayNamePage } from "./lib/cardPages";
import { rowsWithin } from "./lib/commitRows";
import { accessJudgeFor, canAccessCommit, canAccessDoc, linkReaderFor, workspaceKey, type LinkReader } from "./lib/access";
import { userCanAccessRole } from "./lib/orgAccess";
import { workspaceHasFeature } from "./lib/teamFeatureGuard";
import { avatarOf } from "@codecast/shared/contracts/orgAvatars";
import { overlapsAmong, planProjectsOf, resolveRoleRef, rolesInBoundary, type ScopeOverlap } from "./orgRoles";
import { managersMap, profileFields, roleReportsOf, type OrgParty, type RoleReport } from "./orgPeople";
import { pendingOnLadder } from "./sessionDecisions";
import { isScopeless, type Scope } from "./lib/orgScope";
import { capsFor, countersFor, countersNow, roleHandsToday, trustOf } from "./lib/orgCaps";
import type { RoleDailyCaps } from "@codecast/shared/contracts/orgCapacity";
import { findRoleRoutine } from "./lib/orgRoutine";
import { roleWakeOf } from "@codecast/shared/contracts/rolePlaybook";
import { extractPlanTitleForWeb } from "./docs";
import { computeReportingPeople, type BriefPerson } from "./orgGoals";
import { roleProjectNumbers, roleServedInitiatives, servedMetricLines } from "./lib/roleInitiatives";
import { type IntentSource } from "@codecast/shared/contracts/initiative";
import { parseCallRef } from "@codecast/shared/entities";
import { hiddenSessions, leavesNoMemory, sessionLeftOut } from "./lib/searchSelf";
import { isActiveTask } from "@codecast/shared/tasks";
import { findInitiative } from "./lib/initiativeRef";
import { canReadCall } from "./lib/callReadAccess";
import { docLiveState, docRevision } from "./lib/docBody";
import { shownCharterOf } from "./lib/roleCharter";
import { openRoleDoc, readRoleDoc, shownRoleDoc } from "./lib/roleDocs";
import { isPriorityCard } from "./lib/priorityCardAccess";

// The org page's read side (docs/architecture/org-roles.md S3, S4): one query
// returns the workspace's reporting tree — people, roles, anchors, and every
// recent session filed under the role it reports to or else its owner — and a
// paged sibling lists everything under one node.
//
// Membership is the workspace's active, unkilled, undismissed, top-level
// conversations updated inside the working-set window. Work state comes from
// classifyWorkStates: the inbox's own classifier over the inbox's own inputs,
// never a second rule.

export const ORG_TOP_N = 8;
export const ORG_ROW_CAP = 3000;
const ORG_WINDOW_MS = WORKING_SET_RECENCY_MS;
const PAGE_DEFAULT = 50;

type Ctx = { db: any; storage?: any };
type StateCounts = Record<WorkState, number>;
type OrgSession = {
  _id: Id<"conversations">;
  short_id: string | null;
  title: string;
  agent_type: string;
  state: WorkState;
  updated_at: number;
  owner_user_id: Id<"users"> | null;
  org_role_id: Id<"org_roles"> | null;
  subagent_count: number;
  is_anchor: boolean;
  project_path: string | null;
  git_branch: string | null;
  // The character a session wears (docs/architecture/session-characters.md
  // S1). A role's standing session is drawn as the role's own card, so the
  // chart only ever needs the character half here.
  character_avatar: string | null;
  character_name: string | null;
};
type ParentKey = string; // "user:<id>" | "role:<id>"

const STATE_ORDER: WorkState[] = ["needs_input", "working", "dormant", "done", "idle"];
function emptyCounts(): StateCounts {
  return { working: 0, needs_input: 0, done: 0, dormant: 0, idle: 0 };
}
function orderSessions(rows: OrgSession[]): OrgSession[] {
  return rows.sort((a, b) => {
    const d = STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state);
    return d !== 0 ? d : b.updated_at - a.updated_at;
  });
}
export const parentKeyOf = (p: { kind: "user"; user_id: any } | { kind: "role"; role_id: any }): ParentKey =>
  p.kind === "user" ? `user:${p.user_id.toString()}` : `role:${p.role_id.toString()}`;

// The workspace's sessions, filed. Shared by `tree` and `sessionsUnder` so a
// cluster expand lists exactly what its count promised.
export async function collectOrgSessions(
  ctx: Ctx,
  userId: Id<"users">,
  teamId: Id<"teams"> | undefined,
  now: number,
  /** An agent is reading: a session started without memory is left out (lib/noMemory.ts). */
  leaveOutNoMemory?: boolean,
): Promise<{
  memberIds: Id<"users">[];
  memberships: any[];
  roles: any[];
  anchors: any[];
  anchorSessions: Map<string, OrgSession>;
  byParent: Map<ParentKey, OrgSession[]>;
  // Every top-level session the scan produced, keyed by id, with the raw row
  // beside it: the scope feed filters these by task, plan and project path.
  sessions: Map<string, { session: OrgSession; raw: any }>;
  truncated: boolean;
  // The scope feed's workspace windows (a member's newest docs, pages and
  // decisions, the workspace's newest runs), read once per scan: they do not
  // depend on the scope, and the analyzer reads a feed for every role.
  windows: Map<string, Promise<any[]>>;
}> {
  const cutoff = now - ORG_WINDOW_MS;
  let truncated = false;

  // Roles and anchors of this workspace. A member sees every team role; a
  // personal workspace holds only the caller's.
  const [{ roles, anchors }, teamFilter] = await Promise.all([
    readOrgSeats(ctx, userId, teamId),
    teamId ? createTeamFeedFilter(ctx as any, teamId) : Promise.resolve(null),
  ]);
  const memberships: any[] = teamFilter ? teamFilter.memberships : [];
  const memberIds: Id<"users">[] = teamFilter ? memberships.map((m: any) => m.user_id) : [userId];

  // The scan: each member's ACTIVE rows in the window, newest first, through
  // an index that carries status, so a completed row is never read. A filter
  // on status still read them all: one Union member's window held 12k
  // completed workflow children, 60 MB of the 100 MB read limit (2026-10-27).
  // The row cap is shared fairly: every member first gets an even share, and
  // what the light members leave goes to the heavy ones in a second read.
  // Spent first come, first served, one member's workflow children used the
  // whole cap and no other member's sessions were read at all.
  const activeRange = (memberId: Id<"users">, atOrBelow?: number) => {
    const range = (q: any) => {
      const r = q.gte("updated_at", cutoff);
      return atOrBelow === undefined ? r : r.lte("updated_at", atOrBelow);
    };
    return (teamId
      ? ctx.db.query("conversations").withIndex("by_team_user_status_updated", (q: any) => range(q.eq("team_id", teamId).eq("user_id", memberId).eq("status", "active")))
      : ctx.db.query("conversations").withIndex("by_user_status_updated", (q: any) => range(q.eq("user_id", memberId).eq("status", "active")))
    ).order("desc");
  };
  const rows: any[] = [];
  const accept = (got: any[]) => {
    for (const c of got) {
      if (c.inbox_killed_at || c.inbox_dismissed_at || (leaveOutNoMemory && leavesNoMemory(c))) continue;
      // A teammate's private row is theirs alone; the caller's own rows are
      // always theirs to see.
      if (teamFilter && c.user_id.toString() !== userId.toString() && !teamFilter.isVisible(c)) continue;
      rows.push(c);
    }
  };
  const share = Math.max(1, Math.floor(ORG_ROW_CAP / Math.max(1, memberIds.length)));
  let budget = ORG_ROW_CAP;
  const heavy: Array<{ memberId: Id<"users">; edge: number; atEdge: Set<string> }> = [];
  for (const memberId of memberIds) {
    if (budget <= 0) { truncated = true; break; }
    const take = Math.min(share, budget);
    const got: any[] = await activeRange(memberId).take(take + 1);
    if (got.length > take) {
      got.length = take;
      const edge = got[take - 1].updated_at;
      heavy.push({ memberId, edge, atEdge: new Set(got.filter((c) => c.updated_at === edge).map((c) => String(c._id))) });
    }
    budget -= got.length;
    accept(got);
  }
  for (const { memberId, edge, atEdge } of heavy) {
    if (budget <= 0) { truncated = true; break; }
    // Continue below the first read's last row; rows sharing its timestamp
    // come back once more and are dropped by id.
    const got: any[] = (await activeRange(memberId, edge).take(budget + atEdge.size + 1)).filter((c: any) => !atEdge.has(String(c._id)));
    if (got.length > budget) { truncated = true; got.length = budget; }
    budget -= got.length;
    accept(got);
  }

  // Subagents are counted under the session they nest in and never emitted;
  // they also feed the producing rollup the classifier reads.
  const childrenByParent = new Map<string, any[]>();
  const topLevel: any[] = [];
  for (const c of rows) {
    if (isOrphanOrSubagent(c)) {
      const pid = nestParentIdOf(c);
      if (!pid) continue;
      const list = childrenByParent.get(pid);
      if (list) list.push(c); else childrenByParent.set(pid, [c]);
    } else {
      topLevel.push(c);
    }
  }
  const workStates = await classifyWorkStates(ctx, userId, topLevel, childrenByParent, now);

  const roleIds = new Set(roles.map((r: any) => r._id.toString()));
  const anchorByConv = new Map<string, any>(anchors.filter((a: any) => a.conversation_id).map((a: any) => [a.conversation_id.toString(), a]));
  const memberSet = new Set(memberIds.map((id) => id.toString()));
  const byParent = new Map<ParentKey, OrgSession[]>();
  const anchorSessions = new Map<string, OrgSession>();
  const sessions = new Map<string, { session: OrgSession; raw: any }>();
  for (const c of topLevel) {
    const cid = c._id.toString();
    const session: OrgSession = {
      _id: c._id,
      short_id: c.short_id ?? null,
      title: c.title ?? "",
      agent_type: c.agent_type,
      state: workStates.get(cid) ?? "idle",
      updated_at: c.updated_at,
      owner_user_id: c.owner_user_id ?? c.user_id ?? null,
      org_role_id: c.org_role_id ?? null,
      subagent_count: childrenByParent.get(cid)?.length ?? 0,
      is_anchor: !!c.anchor_id,
      project_path: c.project_path ?? null,
      git_branch: c.git_branch ?? null,
      character_avatar: c.character_avatar ?? null,
      character_name: c.character_name ?? null,
    };
    sessions.set(cid, { session, raw: c });
    // An anchor's standing session is emitted once, under the anchor, and
    // never as a person's. A standing row whose anchor is not in this
    // workspace (decommissioned, or a member's personal anchor seen from the
    // team) is nobody's session here and is dropped.
    const anchor = anchorByConv.get(cid);
    if (anchor) { anchorSessions.set(anchor._id.toString(), session); continue; }
    if (c.anchor_id || c.standing_role_id) continue;
    let key: ParentKey | null = null;
    if (c.org_role_id && roleIds.has(c.org_role_id.toString())) {
      key = parentKeyOf({ kind: "role", role_id: c.org_role_id });
    } else {
      const owner = (c.owner_user_id ?? c.user_id).toString();
      const person = memberSet.has(owner) ? owner : memberSet.has(c.user_id.toString()) ? c.user_id.toString() : null;
      if (person) key = `user:${person}`;
    }
    if (!key) continue;
    const list = byParent.get(key);
    if (list) list.push(session); else byParent.set(key, [session]);
  }
  for (const list of byParent.values()) orderSessions(list);
  return { memberIds, memberships, roles, anchors, anchorSessions, byParent, sessions, truncated, windows: new Map() };
}

function tallyOf(rows: OrgSession[]): StateCounts {
  const counts = emptyCounts();
  for (const r of rows) counts[r.state]++;
  return counts;
}

/** The pinned thread state of one conversation row, as the org surfaces show
 *  it: the first line (what the session is working on), the declared status
 *  (who acts next, which is the node's colour), and when it was written. One
 *  derivation for a role's standing agent, the anchor row and a brief's hands,
 *  so the board line reads the same on every card. */
export type StandingState = { state_line: string | null; state_status: ThreadStateStatus | null; state_at: number | null };
export function stateOf(raw: any): StandingState {
  const line = raw?.thread_state ? threadStateHeadline(String(raw.thread_state)) : "";
  return {
    state_line: line || null,
    state_status: parseThreadStateStatus(raw?.thread_state_status),
    state_at: raw?.thread_state_at ?? null,
  };
}

// Presence for the people row: the surface row plus the daemon heartbeat, two
// indexed reads per member. active/idle collapse to "online" — the page shows
// a dot, not a stopwatch.
async function presenceOf(ctx: Ctx, user: any, now: number): Promise<"online" | "away" | "offline"> {
  const presence = await ctx.db.query("user_presence").withIndex("by_user", (q: any) => q.eq("user_id", user._id)).first();
  const state = derivePresenceState({ presence, devices: [], machineWide: user.machine_wide_presence, daemonLastSeen: user.daemon_last_seen }, now);
  return state === "active" || state === "idle" ? "online" : state;
}

// The workspace's live roles and seats. A member sees every team role; a
// personal workspace holds only the caller's. Rows a person edits, never rows
// an agent writes, so a query that reads only these re-runs only when the org
// changes (`roles` below).
async function readOrgSeats(ctx: Ctx, userId: Id<"users">, teamId: Id<"teams"> | undefined): Promise<{ roles: any[]; anchors: any[] }> {
  const [roles, anchors] = await Promise.all([
    (teamId
      ? ctx.db.query("org_roles").withIndex("by_team", (q: any) => q.eq("team_id", teamId)).collect()
      : ctx.db.query("org_roles").withIndex("by_scope_user", (q: any) => q.eq("scope_user_id", userId)).collect()
    ).then((rows: any[]) => rows.filter((r) => r.status !== "retired")),
    (teamId
      ? ctx.db.query("anchors").withIndex("by_team", (q: any) => q.eq("team_id", teamId)).collect()
      : ctx.db.query("anchors").withIndex("by_scope_user", (q: any) => q.eq("scope_user_id", userId)).collect()
    ).then((rows: any[]) => rows.filter((a) => a.status !== "decommissioned")),
  ]);
  return { roles, anchors };
}

// One anchor as the org payloads carry it. `live` is the standing session's
// state, which only the full tree reads; without it the row is identity alone.
function orgAnchorRow(a: any, live?: { session?: OrgSession; raw?: any }) {
  return {
    anchor_id: a._id,
    name: a.name,
    bot_user_id: a.bot_user_id,
    host_user_id: a.host_user_id,
    scope_type: a.scope_type,
    team_id: a.team_id ?? undefined,
    scope_user_id: a.scope_user_id ?? undefined,
    // A role's standing agent (org-roles-standing.md T1) names its role so
    // the page can nest it; absent on the workspace anchor.
    org_role_id: a.org_role_id ?? undefined,
    conversation_id: a.conversation_id ?? undefined,
    status: a.status,
    ...(live ? {
      short_id: live.session?.short_id ?? live.raw?.short_id ?? undefined,
      state: live.session?.state,
      ...stateOf(live.raw),
    } : {}),
  };
}

// One role as the org payloads carry it: the row, its face, its scope's names,
// and its standing agent (found by the anchor naming the role or by the role
// naming the anchor). `mine` is the sessions filed under it, which only the
// full tree reads.
// The role's stored counters with today's hands read from their rows
// (lib/orgCaps roleHandsToday). Tokens stay off: their rows move with every
// transcript sync, and this feeds the whole org tree.
async function handsCountedCounters(ctx: Ctx, role: any) {
  const now = Date.now();
  return { ...countersFor(role, now), hands: await roleHandsToday(ctx, role, now) };
}

/** `viewerId`: whoever the row is read for, whose charter access counts. `links` is theirs too: the scope names only
 *  the plans and projects they may read. */
async function orgRoleRow(ctx: Ctx, viewerId: Id<"users">, links: LinkReader, role: any, anchors: ReturnType<typeof orgAnchorRow>[], mine?: OrgSession[]) {
  // The last match wins, as a Map built over the anchors would have it.
  const lastOf = (hit: (a: ReturnType<typeof orgAnchorRow>) => boolean) => {
    for (let i = anchors.length - 1; i >= 0; i--) if (hit(anchors[i])) return anchors[i];
    return undefined;
  };
  const standing = lastOf((a) => !!a.org_role_id && String(a.org_role_id) === String(role._id))
    ?? (role.anchor_id ? lastOf((a) => String(a.anchor_id) === String(role.anchor_id)) : undefined);
  const [projects, plans, charter] = await Promise.all([
    Promise.all(role.scope.project_ids.map((id: any) => links.row("projects", id))),
    Promise.all(role.scope.plan_ids.map((id: any) => links.row("plans", id))),
    shownCharterOf(ctx, role, viewerId),
  ]);
  const live = standing as (typeof standing & { short_id?: string; state?: any; state_line?: any; state_status?: any; state_at?: any }) | undefined;
  return {
    ...role,
    counters: await handsCountedCounters(ctx, role),
    // The charter as its doc says it (lib/roleCharter): read here, never stored on the row.
    charter,
    // The face (org-staffing.md S13): the chosen key, else the handle's
    // default, so every node draws one. Tenure (S10) rides through `...role`.
    avatar: avatarOf(role),
    ...(mine ? { counts: tallyOf(mine), sessions: mine.slice(0, ORG_TOP_N), total: mine.length } : {}),
    standing: live
      ? (mine
        ? { conversation_id: live.conversation_id, short_id: live.short_id, state: live.state, state_line: live.state_line, state_status: live.state_status, state_at: live.state_at }
        : { conversation_id: live.conversation_id })
      : null,
    scope_names: {
      projects: projects.filter(Boolean).map((p: any) => ({ id: p._id, title: p.title, short_id: p.short_id ?? undefined })),
      plans: plans.filter(Boolean).map((p: any) => ({ id: p._id, title: p.title, short_id: p.short_id })),
    },
  };
}

// One member as the org payloads carry them, before presence and sessions.
// A standing agent's bot account sits on the roster for routing; it is a
// seat's identity, drawn once under its role or anchor, never a person.
// `managers` is who each member reports to (orgPeople.managersMap).
async function orgPersonRow(user: any, uid: Id<"users">, userId: Id<"users">, membershipById: Map<string, any>, managers: Map<string, OrgParty[]>, namer: Namer) {
  if (!user || user.is_bot) return null;
  // Everyone they report to, people and roles alike (org-people.md P2, P3).
  const mine = managers.get(uid.toString()) ?? [];
  return {
    user_id: uid,
    name: user.name ?? await beforeOrNamed(namer, user, user.email ?? ""),
    handle: memberHandle(user) ?? undefined,
    image: user.image ?? undefined,
    role: membershipById.get(uid.toString())?.role ?? "member",
    is_me: uid.toString() === userId.toString(),
    ...(mine.length ? { managers: mine } : {}),
    ...profileFields(membershipById.get(uid.toString())),
  };
}

function orgWorkspaceOf(userId: Id<"users">, teamId: Id<"teams"> | undefined, team: any, caller: any) {
  return teamId
    ? { kind: "team" as const, id: teamId.toString(), name: team?.name ?? "" }
    : { kind: "user" as const, id: userId.toString(), name: caller?.name ?? "" };
}

export async function computeOrgTree(ctx: Ctx, userId: Id<"users">, teamId: Id<"teams"> | undefined, now: number, leaveOutNoMemory?: boolean) {
  const scan = await collectOrgSessions(ctx, userId, teamId, now, leaveOutNoMemory);
  const team = teamId ? await ctx.db.get(teamId) : null;
  const caller = await ctx.db.get(userId);
  const namer = personNamer(ctx, userId);
  const membershipById = new Map<string, any>(scan.memberships.map((m: any) => [m.user_id.toString(), m]));
  const managers = managersMap(scan.memberships, new Set<string>(scan.roles.filter((r: any) => r.status !== "retired").map((r: any) => String(r._id))), scan.roles);

  const people = await Promise.all(scan.memberIds.map(async (uid) => {
    const user = uid.toString() === userId.toString() ? caller : await ctx.db.get(uid);
    const person = await orgPersonRow(user, uid, userId, membershipById, managers, namer);
    if (!person) return null;
    const mine = scan.byParent.get(`user:${uid.toString()}`) ?? [];
    return {
      ...person,
      presence: await presenceOf(ctx, user, now),
      counts: tallyOf(mine),
      sessions: mine.slice(0, ORG_TOP_N),
      total: mine.length,
    };
  }));

  // The standing agents, with each one's pinned state (the anchor's line on
  // the phone; a role's colour). The scan holds the recent visible rows; a
  // standing session that has been quiet longer than the window is read
  // directly, the way `org.brief` reads it.
  const anchors = await Promise.all(scan.anchors.map(async (a: any) => {
    const session = scan.anchorSessions.get(a._id.toString());
    const convId = a.conversation_id ? String(a.conversation_id) : null;
    const raw = convId ? scan.sessions.get(convId)?.raw ?? await ctx.db.get(a.conversation_id) : null;
    return orgAnchorRow(a, { session, raw });
  }));
  const links = linkReaderFor(ctx, userId);
  const roles = await Promise.all(scan.roles.map((role: any) =>
    orgRoleRow(ctx, userId, links, role, anchors, scan.byParent.get(`role:${role._id.toString()}`) ?? [])));

  return {
    workspace: orgWorkspaceOf(userId, teamId, team, caller),
    people: people.filter(Boolean),
    roles,
    anchors,
    truncated: scan.truncated,
    // Every org result is stamped at the minute, never the raw clock: a raw
    // Date.now() made each re-run a new value, so every session write in the
    // workspace pushed the tree, brief and scope summary to every subscriber
    // with nothing else changed (about 30 pushes a minute each, 2026-10-11).
    // At the minute a re-run over unchanged data is byte identical, and Convex
    // sends nothing.
    generated_at: inboxEpoch(now),
  };
}

export async function requireWorkspaceCaller(ctx: any, apiToken: string | undefined, teamId: Id<"teams"> | undefined): Promise<Id<"users"> | null> {
  const userId = await getAuthenticatedUserId(ctx, apiToken);
  if (!userId) return null;
  if (teamId && !(await isTeamMember(ctx, userId, teamId))) return null;
  // The org feature is per team, default off (teams.features.org). A
  // workspace with it off has no org to read: the tree, the scope feed and
  // the health views answer as they do for a stranger.
  if (!(await workspaceHasFeature(ctx, { team_id: teamId, user_id: userId }, "org"))) return null;
  return userId;
}

export const tree = query({
  args: { api_token: v.optional(v.string()), team_id: v.optional(v.id("teams")), agent_read: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const userId = await requireWorkspaceCaller(ctx, args.api_token, args.team_id);
    if (!userId) return null;
    return computeOrgTree(ctx, userId, args.team_id, Date.now(), args.agent_read);
  },
});

// The org tree without anything a session touches: roles, seats, the
// workspace. `tree` scans up to ORG_ROW_CAP sessions on every run and so
// re-runs on every write to any of them, which is the right cost for the
// surfaces that draw those sessions and the wrong one for the many that only
// name a role (the inbox, a conversation's owners badge, the task board, the
// compose role picker). Those mounted the tree's feeder and paid the scan:
// 15.8% of all backend CPU on 2026-10-03, 5,295 documents a run (ct-53363).
// This reads only org_roles, anchors and the scope's project and plan titles,
// so it re-runs when the org changes. It feeds the SAME orgTree slot as
// `tree`; `roles_only` tells the client's merge (ORG_SYNC_REGISTRY) to keep
// the session fields (people, counts, sessions, an anchor's live state) from
// the last full tree rather than blank them.
export const roles = query({
  args: { api_token: v.optional(v.string()), team_id: v.optional(v.id("teams")) },
  handler: async (ctx, args) => {
    const userId = await requireWorkspaceCaller(ctx, args.api_token, args.team_id);
    if (!userId) return null;
    return computeOrgRoles(ctx, userId, args.team_id, Date.now());
  },
});

export async function computeOrgRoles(ctx: Ctx, userId: Id<"users">, teamId: Id<"teams"> | undefined, now: number) {
  const [{ roles, anchors }, team, caller, memberships] = await Promise.all([
    readOrgSeats(ctx, userId, teamId),
    teamId ? ctx.db.get(teamId) : Promise.resolve(null),
    ctx.db.get(userId),
    teamId
      ? ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", teamId)).collect()
      : Promise.resolve([] as any[]),
  ]);
  // The members, as identity only: who they are and which is the caller (the
  // role pickers and the chat listeners read that). Presence and the sessions
  // filed under each person are the full tree's.
  const namer = personNamer(ctx, userId);
  const membershipById = new Map<string, any>(memberships.map((m: any) => [m.user_id.toString(), m]));
  const memberIds: Id<"users">[] = teamId ? memberships.map((m: any) => m.user_id) : [userId];
  const managers = managersMap(memberships, new Set<string>(roles.filter((r: any) => r.status !== "retired").map((r: any) => String(r._id))), roles);
  const people = await Promise.all(memberIds.map(async (uid) =>
    orgPersonRow(uid.toString() === userId.toString() ? caller : await ctx.db.get(uid), uid, userId, membershipById, managers, namer)));
  const anchorRows = anchors.map((a: any) => orgAnchorRow(a));
  const links = linkReaderFor(ctx, userId);
  return {
    workspace: orgWorkspaceOf(userId, teamId, team, caller),
    people: people.filter(Boolean),
    roles: await Promise.all(roles.map((role: any) => orgRoleRow(ctx, userId, links, role, anchorRows))),
    anchors: anchorRows,
    roles_only: true as const,
    generated_at: inboxEpoch(now),
  };
}

export const sessionsUnder = query({
  args: {
    api_token: v.optional(v.string()),
    parent: v.union(
      v.object({ kind: v.literal("user"), user_id: v.id("users") }),
      v.object({ kind: v.literal("role"), role_id: v.id("org_roles") }),
    ),
    team_id: v.optional(v.id("teams")),
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
    agent_read: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await requireWorkspaceCaller(ctx, args.api_token, args.team_id);
    if (!userId) return { sessions: [], next_cursor: undefined };
    const scan = await collectOrgSessions(ctx, userId, args.team_id, Date.now(), args.agent_read);
    const all = scan.byParent.get(parentKeyOf(args.parent)) ?? [];
    const offset = Math.max(0, Number(args.cursor ?? 0) || 0);
    const limit = Math.min(Math.max(1, args.limit ?? PAGE_DEFAULT), 200);
    const page = all.slice(offset, offset + limit);
    return { sessions: page, next_cursor: offset + limit < all.length ? String(offset + limit) : undefined };
  },
});

// ── The hands a standing session started (scopes-and-feed.md F4.2) ───────────
//
// A message a person writes into a scope either gets its answer there or
// starts a hand, and the hand renders under that message as a card. The card
// is a render of rows that already exist: a hand is a conversation whose
// `spawned_by_conversation_id` is the standing session and whose
// `org_role_id` is set (lib/roleStart.ts recordHandStart). The web places each hand
// under the wake whose turn started it by `started_at`, so the rows come with
// that and with the same live state the org tree paints. Capped: a standing
// session that has started more hands than this keeps only the newest, and
// the oldest wake cards lose their card before anything else does.
export const HANDS_STARTED_CAP = 200;

export type HandStarted = StandingState & {
  _id: Id<"conversations">;
  short_id: string | null;
  title: string;
  state: WorkState;
  started_at: number;
  updated_at: number;
  task_short_id: string | null;
};

export const handsStartedBy = query({
  args: { api_token: v.optional(v.string()), conversation_id: v.id("conversations") },
  handler: async (ctx, args): Promise<HandStarted[]> => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return [];
    const standing = await ctx.db.get(args.conversation_id);
    if (!standing || (await checkConversationAccess(ctx, userId, standing)) === "denied") return [];
    const rows: any[] = await ctx.db
      .query("conversations")
      .withIndex("by_spawned_by", (q: any) => q.eq("spawned_by_conversation_id", args.conversation_id))
      .order("desc")
      .take(HANDS_STARTED_CAP);
    const hands = rows.filter((c) => c.org_role_id);
    if (hands.length === 0) return [];
    const now = Date.now();
    const states = await classifyWorkStates(ctx, userId, hands, new Map(), now);
    const out: HandStarted[] = [];
    // A hand names its task only to a reader who may open the task.
    const mayRead = await accessJudgeFor(ctx, userId);
    for (const c of hands) {
      // The wrapped ctx.db.get widens to a union of every table, so the id
      // cast alone does not narrow the RESULT — assert the doc type too, or
      // reading task.short_id fails the deploy typecheck.
      const task = c.active_task_id
        ? ((await ctx.db.get(c.active_task_id as Id<"tasks">)) as Doc<"tasks"> | null)
        : null;
      out.push({
        _id: c._id,
        short_id: c.short_id ?? null,
        title: c.title ?? "",
        state: states.get(c._id.toString()) ?? "idle",
        started_at: c.started_at,
        updated_at: c.updated_at,
        task_short_id: task && (await mayRead("tasks", task)) ? task.short_id : null,
        ...stateOf(c),
      });
    }
    return out.sort((a, b) => a.started_at - b.started_at);
  },
});

// ── Scope feed and summary (docs/architecture/scopes-and-feed.md F1, F2) ─────
//
// What a role owns, read as one stream: every source is read newest first with
// its own cursor, then merged by updated_at. Membership follows F1: a task is
// in scope by project, by plan, or by its plan's project; a session by the
// task or plan it is bound to, by project path, or by the role pointer.

// "run" (the-line.md L10): a task's or plan's passage along the line.
// "goal" and "call" (initiatives-projects-role-page.md I5): a moment on a
// goal's record (a milestone reached, a question asked or answered, a
// decision taken), and a call that names a goal in scope.
export type FeedKind = "session" | "task" | "plan" | "doc" | "artifact" | "decision" | "update" | "commit" | "run" | "goal" | "call";
export const FEED_KINDS: FeedKind[] = ["session", "task", "plan", "doc", "artifact", "decision", "update", "commit", "run", "goal", "call"];
export type FeedActor = { name: string; image?: string; is_bot?: boolean };
export type FeedRow = {
  kind: FeedKind;
  id: string;
  short_id?: string;
  title: string;
  state?: string;
  actor?: FeedActor;
  updated_at: number;
  href: string;
  preview?: string;
  image_url?: string;
};
// One position per source: the last row emitted from it. A row is "after"
// the cursor when it is older, or the same age with a smaller id.
type FeedPosition = { ts: number; id: string };
type FeedCursor = Partial<Record<FeedKind, FeedPosition>>;

const FEED_LIMIT_DEFAULT = 40;
const FEED_LIMIT_MAX = 200;
/** What the feed reads of commit rows, all repositories together: a row can hold its patches. */
const COMMIT_FEED_BYTES = 4 * 1024 * 1024;
const COMMIT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Pages per member the feed reads: artifacts.by_user is creation ordered,
 *  so a window past the cursor is not expressible and the newest N stand in. */
const ARTIFACTS_PER_MEMBER = 100;
/** Runs the feed reads from the workspace's newest (by_workspace_updated). */
const RUNS_PER_WORKSPACE = 200;
/** Calls the feed reads from a team's newest (by_team_started) in one window,
 *  how many windows a page may read before it ships what it has, and how many
 *  matching calls a page keeps: each kept call costs its own access check. */
const CALLS_PER_TEAM = 60;
const CALL_WINDOWS_PER_PAGE = 4;
const CALL_ROWS_PER_PAGE = 8;
/** The decision statuses the feed shows: an ask that waits, and one answered. */
const DECISION_STATUSES = ["pending", "answered"] as const;
const PREVIEW_CHARS = 200;

const preview = (text: string | undefined | null): string | undefined => {
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  return t ? (t.length > PREVIEW_CHARS ? t.slice(0, PREVIEW_CHARS - 1) + "…" : t) : undefined;
};
const rowOrder = (a: { updated_at: number; id: string }, b: { updated_at: number; id: string }) =>
  b.updated_at - a.updated_at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
const afterCursor = (row: FeedRow, at?: { ts: number; id: string }) =>
  !at || row.updated_at < at.ts || (row.updated_at === at.ts && row.id < at.id);

// btoa/atob, not Buffer: the Convex runtime has no Node globals, and the
// cursor JSON (ids and timestamps) is ASCII.
export function encodeFeedCursor(c: FeedCursor): string {
  return btoa(JSON.stringify(c));
}
export function decodeFeedCursor(s: string | undefined): FeedCursor {
  if (!s) return {};
  try { return JSON.parse(atob(s)) ?? {}; } catch { return {}; }
}

const scopeArgs = {
  api_token: v.optional(v.string()),
  role_id: v.optional(v.string()),
  // `initiative_ids`: goals by id or `in-N`. A role's stored scope names none.
  scope: v.optional(v.object({ project_ids: v.array(v.id("projects")), plan_ids: v.array(v.id("plans")), initiative_ids: v.optional(v.array(v.string())) })),
  team_id: v.optional(v.id("teams")),
};

// The scope resolved to rows: the role (when named), its workspace, and every
// project, plan and active task inside it (isActiveTask, the board's rule),
// access checked per row. The goals a
// scope names ride beside them: the rows, and their ids for a caller that
// only filters.
export type ResolvedScope = {
  userId: Id<"users">;
  role: any | null;
  teamId: Id<"teams"> | undefined;
  scope: Scope;
  projects: any[];
  plans: any[];
  tasks: any[];
  /** Ephemeral bookkeeping in scope (task-graph.md TG9). It is no work of the
   *  scope's, so `tasks` leaves it out (the feed, the counts, the brief); a
   *  session bound to one still works here, so sessionsInScope reads these. */
  ephemeral_task_ids?: string[];
  initiatives?: any[];
  initiative_ids?: Id<"initiatives">[];
};

export async function resolveScope(
  ctx: Ctx,
  userId: Id<"users">,
  args: { role_id?: string; scope?: Scope & { initiative_ids?: string[] }; team_id?: Id<"teams"> },
): Promise<ResolvedScope | null> {
  let role: any = null;
  let scope: Scope;
  let teamId = args.team_id;
  if (args.role_id) {
    role = await resolveRoleRef(ctx, args.role_id);
    if (!role || role.status === "retired" || !(await userCanAccessRole(ctx, userId, role))) return null;
    scope = role.scope;
    teamId = role.team_id ?? undefined;
  } else if (args.scope) {
    scope = args.scope;
  } else {
    return null;
  }
  if (teamId && !(await isTeamMember(ctx as any, userId, teamId))) return null;

  // Access checked per row, against keys read ONCE: a scope holds hundreds of
  // tasks other people filed, and a membership read for each was the whole
  // cost of a takeover's dry count (lib/access.accessJudgeFor).
  const mayRead = await accessJudgeFor(ctx as any, userId);
  const projects: any[] = [];
  for (const id of scope.project_ids) {
    const p = await ctx.db.get(id);
    if (p && (await mayRead("projects", p))) projects.push(p);
  }
  // Plans: the ones listed, plus every plan of a project in scope.
  const planById = new Map<string, any>();
  for (const id of scope.plan_ids) {
    const p = await ctx.db.get(id);
    if (p && (await mayRead("plans", p))) planById.set(p._id.toString(), p);
  }
  for (const project of projects) {
    const rows: any[] = await ctx.db.query("plans").withIndex("by_project_id", (q: any) => q.eq("project_id", project._id)).collect();
    for (const p of rows) if (!planById.has(p._id.toString()) && (await mayRead("plans", p))) planById.set(p._id.toString(), p);
  }
  // Tasks: by project, by plan (a plan's project may be outside the listed
  // projects, so both reads run), deduped.
  const taskById = new Map<string, any>();
  const ephemeralIds = new Set<string>();
  const admit = async (rows: any[]) => {
    for (const t of rows) {
      const id = t._id.toString();
      if (taskById.has(id) || ephemeralIds.has(id) || !isActiveTask(t) || !(await mayRead("tasks", t))) continue;
      if (t.ephemeral) ephemeralIds.add(id);
      else taskById.set(id, t);
    }
  };
  // A project's tasks are read by triage state, so the suggestions a review
  // files by the thousand (AgentWatch held 7k) are never loaded: only active
  // rows and rows from before triage existed can be work (isActiveTask).
  for (const project of projects) {
    for (const triage of ["active", undefined]) {
      await admit(await ctx.db.query("tasks").withIndex("by_project_triage", (q: any) => q.eq("project_id", project._id).eq("triage_status", triage)).collect());
    }
  }
  for (const plan of planById.values()) {
    await admit(await ctx.db.query("tasks").withIndex("by_plan_id", (q: any) => q.eq("plan_id", plan._id)).collect());
  }
  // Goals: each admitted by the initiative's own access rule (its workspace
  // key), so one the caller cannot read is dropped like an unreadable project.
  const goalById = new Map<string, any>();
  for (const ref of args.role_id ? [] : args.scope?.initiative_ids ?? []) {
    const goal = await findInitiative(ctx, userId, ref);
    if (goal) goalById.set(goal._id.toString(), goal);
  }
  const initiatives = Array.from(goalById.values());
  return { userId, role, teamId, scope, projects, plans: Array.from(planById.values()), tasks: Array.from(taskById.values()), ephemeral_task_ids: [...ephemeralIds], initiatives, initiative_ids: initiatives.map((g) => g._id) };
}

// F1's session rule over the org scan (org-staffing.md S35): bound to a task
// or plan in scope, or filed under the role. A scope project's folder puts
// nothing in scope: folders decide nothing.
export type OrgScan = Awaited<ReturnType<typeof collectOrgSessions>>;
export async function sessionsInScope(ctx: Ctx, resolved: ResolvedScope, now: number, scanIn?: OrgScan, leaveOutNoMemory?: boolean): Promise<Array<{ session: OrgSession; raw: any }>> {
  if (isScopeless(resolved.scope) && !resolved.role) return [];
  const scan = scanIn ?? await collectOrgSessions(ctx, resolved.userId, resolved.teamId, now, leaveOutNoMemory);
  const taskIds = new Set([...resolved.tasks.map((t) => t._id.toString()), ...(resolved.ephemeral_task_ids ?? [])]);
  const planIds = new Set(resolved.plans.map((p) => p._id.toString()));
  const roleId = resolved.role?._id?.toString();
  // A session in a scope project (shared/contracts/sessionProject), its
  // workers included, resolved over the scan so a parent costs no read.
  const projectIds = new Set(resolved.projects.map((p) => p._id.toString()));
  const taskProject = new Map(resolved.tasks.map((t) => [t._id.toString(), t.project_id?.toString() ?? null]));
  const taskPlan = new Map(resolved.tasks.map((t) => [t._id.toString(), t.plan_id?.toString() ?? null]));
  const planProject = new Map(resolved.plans.map((p) => [p._id.toString(), p.project_id?.toString() ?? null]));
  const projectLookup = {
    session: (id: string) => scan.sessions.get(id)?.raw,
    taskProject: (id: string) => taskProject.get(id),
    taskPlan: (id: string) => taskPlan.get(id),
    planProject: (id: string) => planProject.get(id),
  };
  const out: Array<{ session: OrgSession; raw: any }> = [];
  for (const entry of scan.sessions.values()) {
    const c = entry.raw;
    const project = projectIds.size ? sessionProjectId(c, projectLookup) : null;
    const inScope =
      (roleId && c.org_role_id?.toString() === roleId) ||
      (project && projectIds.has(project)) ||
      (c.active_task_id && taskIds.has(c.active_task_id.toString())) ||
      (c.active_plan_id && planIds.has(c.active_plan_id.toString())) ||
      (c.plan_ids ?? []).some((id: any) => planIds.has(id.toString()));
    if (inScope) out.push(entry);
  }
  return out;
}

// Actor lookups cached per query: a feed page names the same few people.
function actorCache(ctx: Ctx, readerId: Id<"users">) {
  const namer = namerFor(ctx, readerId); // named to the reader: an address only for a teammate who shows it
  const users = new Map<string, Promise<FeedActor | undefined>>();
  return (userId: any): Promise<FeedActor | undefined> => {
    if (!userId) return Promise.resolve(undefined);
    const key = userId.toString();
    const cached = users.get(key);
    if (cached) return cached;
    // A task's assignee may be a role (org-roles-run-work.md R5): named as the
    // role, never read as if its id were a user's.
    const roleId = ctx.db.normalizeId("org_roles", key);
    const p: Promise<FeedActor | undefined> = (roleId ? ctx.db.get(roleId) : ctx.db.get(userId)).then(async (u: any) => !u ? undefined
      : roleId ? { name: u.name ?? "", is_bot: true }
      : { name: u.name ?? (u.hide_email === true ? await namer.name(u) : u.email ?? ""), image: u.github_avatar_url || u.image || undefined, is_bot: !!u.bot_kind || undefined }).catch(() => undefined);
    users.set(key, p);
    return p;
  };
}

/** Whose rows the feed windows: every member of the scope's team, or the
 *  caller alone in a personal workspace. One read of the memberships. */
async function scopeMemberIds(ctx: Ctx, resolved: ResolvedScope): Promise<Id<"users">[]> {
  if (!resolved.teamId) return [resolved.userId];
  return (await createTeamFeedFilter(ctx as any, resolved.teamId)).memberships.map((m: any) => m.user_id as Id<"users">);
}

/** Calls that name a goal in scope (I5): its short id or title in the call's
 *  title or summary, or a source on the goal's record that cites the call.
 *  Each team's calls are read newest first from `from` down, a window at a
 *  time, until a page's worth is kept, `enough` says the page is full without
 *  reading further, the windows a page may read are spent, or the calls run
 *  out. `at` is how far the scan read and `more` whether calls wait past it.
 *  The words themselves (the segments) are never read, and only a call that
 *  matches is access checked, a few a page. */
async function callsNamingGoals(
  ctx: Ctx,
  resolved: ResolvedScope,
  opts: { from?: FeedPosition; actor: ReturnType<typeof actorCache>; enough: (at: FeedPosition, kept: number) => boolean },
): Promise<{ rows: FeedRow[]; at?: FeedPosition; more: boolean }> {
  const goals = resolved.initiatives ?? [];
  const cited = new Set<string>();
  const names: string[] = [];
  for (const goal of goals) {
    if (goal.short_id) names.push(goal.short_id);
    if ((goal.title ?? "").trim().length >= 3) names.push(goal.title);
    const sourced: Array<IntentSource | undefined> = [...(goal.sources ?? []), ...[goal.milestones, goal.questions, goal.decisions].flatMap((list: any[] | undefined) => (list ?? []).map((e) => e.source))];
    for (const s of sourced) if (s?.kind === "call" && s.ref) cited.add(parseCallRef(s.ref)?.call ?? s.ref.toLowerCase());
  }
  // `team_id` here is routing (whose calls to window); canReadCall decides.
  const teams = new Set<string>(resolved.teamId ? [String(resolved.teamId)] : goals.map((g) => g.team_id).filter(Boolean).map(String));
  const rows: FeedRow[] = [];
  let at = opts.from;
  let more = teams.size > 0;
  scan: for (let read = 0; more && read < CALL_WINDOWS_PER_PAGE && !(at && opts.enough(at, rows.length)); read++) {
    const windows: any[][] = [];
    for (const teamId of teams) {
      windows.push(await ctx.db.query("transcripts")
        .withIndex("by_team_started", (q: any) => (at ? q.eq("team_id", teamId).lt("started_at", at.ts) : q.eq("team_id", teamId)))
        .order("desc")
        .take(CALLS_PER_TEAM));
    }
    // A full window hides that team's older calls, so this pass reads no
    // further down than the newest edge of a full one.
    const floor = Math.max(...windows.filter((w) => w.length === CALLS_PER_TEAM).map((w) => w[w.length - 1].started_at));
    more = floor > -Infinity;
    for (const t of windows.flat().filter((c) => c.started_at >= floor).sort((a, b) => b.started_at - a.started_at)) {
      // addressesAgent is the whole word, case folded name match: "in-3" is
      // not named by "in-30".
      const named = cited.has(String(t._id)) || (!!t.short_id && cited.has(t.short_id)) || addressesAgent(`${t.title ?? ""}\n${t.summary ?? ""}`, names);
      if (named) {
        if (rows.length >= CALL_ROWS_PER_PAGE) { more = true; break scan; }
        if (await canReadCall(ctx as any, resolved.userId, t)) {
          rows.push({
            kind: "call",
            id: t._id.toString(),
            short_id: t.short_id ?? undefined,
            title: t.title || "Call",
            state: t.status,
            actor: await opts.actor(t.started_by),
            updated_at: t.started_at,
            href: `/calls/${t.short_id ?? t._id}`,
            preview: preview(t.summary),
          });
        }
      }
      at = { ts: t.started_at, id: t._id.toString() };
    }
  }
  return { rows, at, more };
}

export async function computeScopeFeed(
  ctx: Ctx,
  resolved: ResolvedScope,
  /** `scan`: the caller's org scan, when it holds one, so a caller looping
   *  over roles reads the sessions once rather than once per role. */
  opts: { cursor?: string; limit?: number; kinds?: FeedKind[]; now: number; scan?: OrgScan; leaveOutNoMemory?: boolean },
): Promise<{ rows: FeedRow[]; next_cursor?: string }> {
  const { now } = opts;
  const limit = Math.min(Math.max(1, opts.limit ?? FEED_LIMIT_DEFAULT), FEED_LIMIT_MAX);
  const kinds = new Set<FeedKind>(opts.kinds?.length ? opts.kinds : FEED_KINDS);
  const cursor = decodeFeedCursor(opts.cursor);
  const actor = actorCache(ctx, resolved.userId);
  const want = (k: FeedKind) => kinds.has(k);

  const sessions = want("session") || want("artifact") || want("commit") || want("decision") ? await sessionsInScope(ctx, resolved, now, opts.scan, opts.leaveOutNoMemory) : [];
  const sessionIds = new Set(sessions.map((s) => s.session._id.toString()));
  const sessionRawById = new Map(sessions.map((s) => [s.session._id.toString(), s.raw]));

  const sources = new Map<FeedKind, FeedRow[]>();
  // The read budget (F2). A query on this backend may read 4,096 documents,
  // and the head of people's whole workspace feed died on it with 860 tasks
  // in scope (2026-09-17): three sources read once per task (pages attached,
  // decisions asked, runs bound) on top of every doc of every project. The
  // scope's own rows (projects, plans, tasks, the sessions in scope) are the
  // base cost. Every other source reads newest first through a time keyed
  // index, one window of a page per member, project, repo or workspace, past
  // the source's cursor, and keeps what the scope owns; nothing below reads
  // once per task, so the cost no longer grows with the scope. A row outside
  // a window (a page attached by someone outside the workspace, an older doc)
  // stays reachable from its own tab and the item's page.
  const take = limit + 1;
  const members = await scopeMemberIds(ctx, resolved);
  // A window that does not depend on the scope, shared through the caller's
  // scan: twenty three Union roles each read the same 200 newest runs, 1.9 MB
  // a role, until the org slice passed the read limit (2026-10-27).
  const windowOf = (key: string, read: () => Promise<any[]>): Promise<any[]> => {
    const cache = opts.scan?.windows;
    if (!cache) return read();
    const k = `${key}|${take}`;
    let hit = cache.get(k);
    if (!hit) { hit = read(); cache.set(k, hit); }
    return hit;
  };
  const taskShortIds = new Map(resolved.tasks.map((t) => [t._id.toString(), t.short_id]));
  const planShortIds = new Map(resolved.plans.map((p) => [p._id.toString(), p.short_id]));
  const projectIds = new Set(resolved.projects.map((p) => p._id.toString()));
  /** The window's range on a time keyed index: everything before the cursor. */
  const before = (q: any, field: string, kind: FeedKind) => (cursor[kind] ? q.lt(field, cursor[kind]!.ts) : q);
  const goals = resolved.initiatives ?? [];
  const goalHref = (goal: any) => `/goals/${goal.short_id ?? goal._id}`;
  // A source that windows a member's or the workspace's rows runs only when
  // the scope holds something its filter can match: a goal with no projects
  // has no project, plan, task or session, and reads none of them.
  const hasSessionsOrTasks = sessionIds.size > 0 || taskShortIds.size > 0;

  if (want("session")) {
    sources.set("session", await Promise.all(sessions.map(async ({ session, raw }) => ({
      kind: "session" as const,
      id: session._id.toString(),
      short_id: session.short_id ?? undefined,
      title: session.title || "(untitled)",
      state: session.state,
      actor: await actor(session.owner_user_id),
      updated_at: session.updated_at,
      href: `/conversation/${session.short_id ?? session._id}`,
      preview: preview(raw.idle_summary ?? raw.subtitle),
    }))));
  }
  if (want("task")) {
    sources.set("task", await Promise.all(resolved.tasks.map(async (t) => ({
      kind: "task" as const,
      id: t._id.toString(),
      short_id: t.short_id,
      title: t.title,
      state: t.status,
      actor: await actor(t.assignee),
      updated_at: t.updated_at,
      href: `/tasks/${t.short_id ?? t._id}`,
      preview: preview(t.description),
    }))));
  }
  if (want("plan")) {
    sources.set("plan", await Promise.all(resolved.plans.map(async (p) => ({
      kind: "plan" as const,
      id: p._id.toString(),
      short_id: p.short_id,
      title: p.title,
      state: p.status,
      actor: await actor(p.user_id),
      updated_at: p.updated_at,
      href: `/plans/${p.short_id ?? p._id}`,
      preview: preview(p.goal ?? p.description),
    }))));
  }
  if (want("doc") && (projectIds.size > 0 || planShortIds.size > 0)) {
    // A member's docs, newest change first, kept when filed under a project
    // or plan in scope.
    const docById = new Map<string, any>();
    for (const uid of members) {
      const rows: any[] = await windowOf(`doc|${uid}|${cursor.doc?.ts ?? ""}`, () => ctx.db.query("docs")
        .withIndex("by_user_updated", (q: any) => before(q.eq("user_id", uid), "updated_at", "doc"))
        .order("desc")
        .take(take));
      for (const d of rows) {
        if ((d.project_id && projectIds.has(d.project_id.toString())) || (d.plan_id && planShortIds.has(d.plan_id.toString()))) docById.set(d._id.toString(), d);
      }
    }
    const rows: FeedRow[] = [];
    for (const d of docById.values()) {
      if (d.archived_at || !(await canAccessDoc(ctx as any, resolved.userId, d))) continue;
      const shaped = extractPlanTitleForWeb(d);
      rows.push({
        kind: "doc",
        id: d._id.toString(),
        title: shaped.display_title ?? d.title,
        state: d.doc_type,
        actor: await actor(d.user_id),
        updated_at: d.updated_at,
        href: `/docs/${d._id}`,
        preview: preview((d.content ?? "").replace(/^#.*$/m, "")),
      });
    }
    sources.set("doc", rows);
  }
  if (want("artifact") && hasSessionsOrTasks) {
    // A member's pages, newest first: kept when the owning session is in
    // scope or the page is attached to a task in scope (the-line.md L6). A
    // page in through both is one row, keyed by slug.
    const pageBySlug = new Map<string, any>();
    for (const uid of members) {
      const pages: any[] = await windowOf(`artifact|${uid}`, () => ctx.db.query("artifacts").withIndex("by_user", (q: any) => q.eq("user_id", uid)).order("desc").take(ARTIFACTS_PER_MEMBER));
      for (const a of pages) {
        const owned = !!a.session_conversation_id && sessionIds.has(a.session_conversation_id.toString());
        const attached = !!a.task_id && taskShortIds.has(a.task_id.toString());
        if (owned || attached) pageBySlug.set(a.slug, a);
      }
    }
    const rows: FeedRow[] = [];
    for (const a of pageBySlug.values()) {
      const attached = a.task_id ? taskShortIds.get(a.task_id.toString()) : undefined;
      const origin = a.session_short_id ? `published by ${a.session_short_id} · v${a.version}` : `v${a.version}`;
      rows.push({
        kind: "artifact",
        id: a._id.toString(),
        short_id: a.slug,
        title: a.title,
        state: a.kind ?? "html",
        actor: await actor(a.user_id),
        updated_at: a.updated_at,
        href: `/a/${a.slug}`,
        preview: attached ? `${origin} · ${attached}${a.station ? ` at ${a.station}` : ""}` : origin,
      });
    }
    sources.set("artifact", rows);
  }
  if (want("decision") && hasSessionsOrTasks) {
    // Decisions on a task in scope, plus the open ones asked by a session in
    // scope that name no task (the-line.md L10). One row per decision.
    // Read per member and status, newest asked first.
    const decisionById = new Map<string, any>();
    for (const uid of members) {
      for (const status of DECISION_STATUSES) {
        const asked: any[] = await windowOf(`decision|${uid}|${status}|${cursor.decision?.ts ?? ""}`, () => ctx.db.query("session_decisions")
          .withIndex("by_user_status_created", (q: any) => before(q.eq("user_id", uid).eq("status", status), "created_at", "decision"))
          .order("desc")
          .take(take));
        for (const d of asked) {
          // A priority card is its person's, not an open ask of the session it sits in (lib/priorityCardAccess).
          if (isPriorityCard(d)) continue;
          const onTask = !!d.task_id && taskShortIds.has(d.task_id.toString());
          const openAsk = !d.task_id && d.status === "pending" && sessionIds.has(d.conversation_id.toString());
          if (onTask || openAsk) decisionById.set(d._id.toString(), d);
        }
      }
    }
    const rows: FeedRow[] = [];
    {
      for (const d of decisionById.values()) {
        const conv = sessionRawById.get(d.conversation_id.toString()) ?? (await ctx.db.get(d.conversation_id));
        rows.push({
          kind: "decision",
          id: d._id.toString(),
          short_id: d.short_id,
          title: d.question,
          state: d.status,
          actor: await actor(conv?.owner_user_id ?? d.user_id),
          updated_at: d.updated_at ?? d.resolved_at ?? d.created_at,
          href: `/questions?s=${d.conversation_id}`,
          preview: preview(d.status === "answered" && d.answer_index != null ? `answered: ${d.options[d.answer_index]?.label ?? d.answer_text ?? ""}` : d.context_md),
        });
      }
    }
    sources.set("decision", rows);
  }
  if (want("update")) {
    const rows: FeedRow[] = [];
    for (const project of resolved.projects) {
      const updates: any[] = await ctx.db.query("project_updates")
        .withIndex("by_project_created", (q: any) => before(q.eq("project_id", project._id), "created_at", "update"))
        .order("desc")
        .take(take);
      for (const u of updates) {
        rows.push({
          kind: "update",
          id: u._id.toString(),
          short_id: u.short_id,
          title: u.title || `${u.kind === "digest" ? "Digest" : "Update"} on ${project.title}`,
          state: u.kind,
          actor: (await actor(u.author_user_id)) ?? { name: u.author, is_bot: u.author_kind === "agent" || undefined },
          updated_at: u.updated_at ?? u.created_at,
          href: `/projects/${project._id}?tab=updates`,
          preview: preview(u.body),
        });
      }
    }
    // What a goal's owner said (I1): the first line is the row, the health
    // its state, the rest the preview.
    for (const goal of goals) {
      const updates: any[] = await ctx.db.query("initiative_updates")
        .withIndex("by_initiative_at", (q: any) => before(q.eq("initiative_id", goal._id), "at", "update"))
        .order("desc")
        .take(take);
      for (const u of updates) {
        const [first, ...rest] = String(u.body ?? "").trim().split("\n");
        rows.push({
          kind: "update",
          id: u._id.toString(),
          short_id: goal.short_id,
          title: first.replace(/^#+\s*/, "").trim() || `Update on ${goal.title}`,
          state: u.health,
          actor: await actor(u.by?.kind === "role" ? u.by.role_id : u.by?.user_id ?? u.user_id),
          updated_at: u.at,
          href: goalHref(goal),
          preview: preview(rest.join(" ")),
        });
      }
    }
    sources.set("update", rows);
  }
  if (want("goal")) {
    // The moments on a goal's record (I5), read off the goal rows the scope
    // already holds, so the source reads nothing: a milestone the day it was
    // reached, a question when it was asked (and, once answered, when that
    // was), a decision when it was taken. One row per entry, keyed by its
    // list and key.
    const rows: FeedRow[] = [];
    const said = (source?: IntentSource) => preview(source?.quote);
    const by = (name?: string): FeedActor | undefined => (name ? { name } : undefined);
    for (const goal of goals) {
      const moment = (list: string, key: string, row: Pick<FeedRow, "title" | "state" | "updated_at" | "actor" | "preview">) =>
        rows.push({ kind: "goal", id: `${goal._id}:${list}:${key}`, short_id: goal.short_id, href: goalHref(goal), ...row });
      for (const m of goal.milestones ?? []) {
        if (m.done_at) moment("milestones", m.key, { title: m.title, state: "reached", updated_at: m.done_at, preview: said(m.source) });
      }
      for (const q of goal.questions ?? []) {
        if (q.answer) moment("questions", q.key, { title: q.text, state: "answered", updated_at: q.answered_at ?? q.at, preview: preview(q.answer) });
        else moment("questions", q.key, { title: q.text, state: "asked", updated_at: q.at, actor: by(q.by), preview: said(q.source) });
      }
      for (const d of goal.decisions ?? []) {
        moment("decisions", d.key, { title: d.text, state: "decided", updated_at: d.at, actor: by(d.by), preview: said(d.source) });
      }
    }
    sources.set("goal", rows);
  }
  if (want("run") && (taskShortIds.size > 0 || planShortIds.size > 0)) {
    // Runs (the-line.md L10): every workflow run bound to a task or plan in
    // scope. The state is the run's status plus its current node's label; the
    // actor is the session that started it.
    // Each run keeps the short id of the task or plan it was collected under,
    // so a feed row names the work the run belongs to.
    // The workspace's newest runs (the run list's own index), kept when bound
    // to a task or plan in scope; a personal workspace's legacy rows without
    // a stored key ride the owner index, as the run list does.
    const runById = new Map<string, any>();
    const runShortId = new Map<string, string>();
    const key = workspaceKey(resolved.teamId ? { type: "team", teamId: resolved.teamId } : { type: "personal", userId: resolved.userId });
    const candidates: any[] = [...await windowOf(`run|${key}|${cursor.run?.ts ?? ""}`, () => ctx.db.query("workflow_runs")
      .withIndex("by_workspace_updated", (q: any) => before(q.eq("workspace", key), "updated_at", "run"))
      .order("desc")
      .take(RUNS_PER_WORKSPACE))];
    if (!resolved.teamId) {
      const legacy: any[] = await windowOf(`run-legacy|${resolved.userId}`, () => ctx.db.query("workflow_runs").withIndex("by_user_id", (q: any) => q.eq("user_id", resolved.userId)).order("desc").take(RUNS_PER_WORKSPACE));
      for (const r of legacy) if (!r.workspace) candidates.push(r);
    }
    for (const r of candidates) {
      // A run that names no task is its change's task's (docs/architecture/changes.md CH11).
      const of = r.task_id ?? (r.change_id ? (await ctx.db.get(r.change_id))?.task_id : undefined);
      const short = (of && taskShortIds.get(of.toString())) || (r.plan_id && planShortIds.get(r.plan_id.toString()));
      if (!short) continue;
      runById.set(r._id.toString(), r);
      runShortId.set(r._id.toString(), short);
    }
    const workflowById = new Map<string, any>();
    const links = linkReaderFor(ctx, resolved.userId);
    const rows: FeedRow[] = [];
    for (const r of runById.values()) {
      const wfKey = r.workflow_id ? r.workflow_id.toString() : "";
      if (wfKey && !workflowById.has(wfKey)) workflowById.set(wfKey, await ctx.db.get(r.workflow_id));
      const workflow = wfKey ? workflowById.get(wfKey) : null;
      const node = r.current_node_id
        ? r.node_statuses?.find((n: any) => n.node_id === r.current_node_id)
        : undefined;
      const nodeLabel = node?.label ?? workflow?.nodes?.find((n: any) => n.id === r.current_node_id)?.label ?? r.current_node_id;
      const spawner = r.spawner_conversation_id
        ? sessionRawById.get(r.spawner_conversation_id.toString()) ?? (await ctx.db.get(r.spawner_conversation_id))
        : null;
      rows.push({
        kind: "run",
        id: r._id.toString(),
        short_id: runShortId.get(r._id.toString()),
        title: r.workflow_name ?? workflow?.name ?? "run",
        state: nodeLabel ? `${r.status} · ${nodeLabel}` : r.status,
        actor: spawner ? { name: ((await links.may("conversations", spawner)) && spawner.title) || spawner.short_id || "session", is_bot: true } : await actor(r.user_id),
        updated_at: r.updated_at,
        href: `/workflows/runs/${r._id}`,
        preview: preview(r.fail_reason ?? (r.status === "paused" ? r.gate_prompt : node?.activity ?? node?.result_preview)),
      });
    }
    sources.set("run", rows);
  }
  if (want("commit")) {
    // Repos in scope: the remotes of the sessions in scope, last 7 days.
    const repos = new Set<string>();
    for (const { raw } of sessions) {
      const repo = extractRepoFromRemoteUrl(raw.git_remote_url);
      if (repo) repos.add(repo);
    }
    const rows: FeedRow[] = [];
    const since = now - COMMIT_WINDOW_MS;
    // A session's remote is its own word, and so is a row's repository: the scope's team decides whose commits these
    // are, and a row with no team, or a personal scope's, is the caller's to read or is left out.
    const teamId = resolved.teamId;
    const bytes = Math.ceil(COMMIT_FEED_BYTES / Math.max(1, repos.size));
    for (const repo of repos) {
      const shown: Doc<"commits">[] = [];
      await rowsWithin<Doc<"commits">>(
        ctx.db.query("commits")
          .withIndex("by_repository_timestamp", (q: any) => before(q.eq("repository", repo).gte("timestamp", since), "timestamp", "commit"))
          .order("desc"),
        { rows: take * 4, bytes },
        async (cm) => {
          if (teamId && cm.team_id ? String(cm.team_id) === String(teamId) : await canAccessCommit(ctx as any, resolved.userId, cm)) shown.push(cm);
          return shown.length >= take;
        },
      );
      for (const cm of shown) {
        const [subject, ...body] = (cm.message ?? "").split("\n");
        rows.push({
          kind: "commit",
          id: cm._id.toString(),
          short_id: cm.sha.slice(0, 7),
          title: subject || cm.sha.slice(0, 7),
          state: cm.branch,
          actor: { name: cm.author_login ?? cm.author_name, image: cm.author_avatar_url ?? undefined },
          updated_at: cm.timestamp,
          href: `/commit/${repo}/${cm.sha}`,
          preview: preview(body.join(" ")) ?? `${cm.files_changed} files, +${cm.insertions} −${cm.deletions}`,
        });
      }
    }
    sources.set("commit", rows);
  }

  // Merge: each source newest first past its own cursor, then the newest
  // `limit` across all of them. The next cursor records, per source, the last
  // row that page emitted; untouched sources keep their old position.
  const remaining = new Map<FeedKind, FeedRow[]>();
  for (const [kind, rows] of sources) remaining.set(kind, rows.filter((r) => afterCursor(r, cursor[kind])).sort(rowOrder));
  let merged = Array.from(remaining.values()).flat().sort(rowOrder);
  // Calls are scanned last, against the rows above: the scan stops reading as
  // soon as the rows it has passed fill the page.
  const calls = want("call") && goals.length
    ? await callsNamingGoals(ctx, resolved, { from: cursor.call, actor, enough: (at, kept) => kept + merged.filter((r) => !afterCursor(r, at)).length >= limit })
    : undefined;
  if (calls) merged = [...merged, ...calls.rows].sort(rowOrder);
  // A scan that stopped with calls unread holds back every row older than
  // where it stopped, of any kind, with its cursor untouched: a call found on
  // a later page never lands under rows older than it.
  const ready = calls?.more ? merged.filter((r) => !!calls.at && !afterCursor(r, calls.at)) : merged;
  const page = ready.slice(0, limit);
  const next: FeedCursor = { ...cursor };
  for (const row of page) next[row.kind] = { ts: row.updated_at, id: row.id };
  // The call source's position is how far its scan read, once every call it
  // kept has shipped: the calls it passed over are never read again.
  if (calls?.at && calls.rows.every((r) => page.includes(r))) next.call = calls.at;
  const hasMore = merged.length > page.length || !!calls?.more;

  // Thumbnails only for the rows that ship: an image artifact or a page
  // thumbnail, and the newest image a session showed. A page closed to this
  // reader keeps its row and gives up its title.
  const gateReads: GateReads = new Map();
  for (const row of page) {
    if (row.kind === "artifact") {
      const a: any = await ctx.db.get(row.id as any);
      if (a && !(await mayNamePage(ctx as any, a, resolved.userId, gateReads))) row.title = "Protected page";
      row.image_url = await pagePictureUrl(ctx, a);
    } else if (row.kind === "session") {
      const img = await ctx.db.query("conversation_images")
        .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", row.id))
        .order("desc")
        .first();
      if (img) row.image_url = (await storageUrl(ctx, img.storage_id)) ?? img.src ?? undefined;
    }
    if (row.image_url === undefined) delete row.image_url;
  }
  return { rows: page, next_cursor: hasMore ? encodeFeedCursor(next) : undefined };
}

export const scopeFeed = query({
  args: {
    ...scopeArgs,
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
    kinds: v.optional(v.array(v.string())),
    agent_read: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return { rows: [], next_cursor: undefined };
    const resolved = await resolveScope(ctx, userId, args);
    if (!resolved) return { rows: [], next_cursor: undefined };
    const kinds = (args.kinds ?? []).filter((k): k is FeedKind => (FEED_KINDS as string[]).includes(k));
    return computeScopeFeed(ctx, resolved, { cursor: args.cursor, limit: args.limit, kinds, now: Date.now(), leaveOutNoMemory: args.agent_read });
  },
});

// The board line's numbers: tasks by status and priority, plans with live
// progress, sessions by work state, decisions open and answered, and sibling
// overlaps when a role is named. The web scope page and the role's brief read
// this one shape.
// A scope project with its charter (org-staffing.md S7): the frame, the brief
// and the scope page lead with the goal, priority and metrics when present.
export type ScopeProject = {
  id: string; title: string; short_id?: string; project_path?: string;
  goal?: string; priority?: string; success_metrics?: string[]; owner_role_id?: string;
};

export type ScopeSummary = {
  scope: { project_ids: string[]; plan_ids: string[] };
  projects: ScopeProject[];
  plans: Array<{ id: string; short_id: string; title: string; status: string; updated_at: number; progress: { total: number; done: number; in_progress: number; open: number } }>;
  tasks: { total: number; open: number; by_status: Record<string, number>; by_priority: Record<string, number> };
  sessions: StateCounts & { total: number };
  decisions: { open: number };
  overlaps: ScopeOverlap[];
  generated_at: number;
};

export async function computeScopeSummary(ctx: Ctx, resolved: ResolvedScope, now: number, scan?: OrgScan, leaveOutNoMemory?: boolean): Promise<ScopeSummary> {
  const by_status: Record<string, number> = { backlog: 0, open: 0, in_progress: 0, in_review: 0, done: 0, dropped: 0 };
  const by_priority: Record<string, number> = { urgent: 0, high: 0, medium: 0, low: 0, none: 0 };
  let open = 0;
  for (const t of resolved.tasks) {
    by_status[t.status] = (by_status[t.status] ?? 0) + 1;
    by_priority[t.priority ?? "none"] = (by_priority[t.priority ?? "none"] ?? 0) + 1;
    if (t.status !== "done" && t.status !== "dropped") open++;
  }
  // Plan progress from the live task set, the plan's own rule: top-level,
  // undropped tasks only (plans.recalcProgress).
  const plans = resolved.plans.map((p) => {
    const progress = { total: 0, done: 0, in_progress: 0, open: 0 };
    for (const t of resolved.tasks) {
      if (t.plan_id?.toString() !== p._id.toString() || t.parent_id || t.status === "dropped") continue;
      progress.total++;
      if (t.status === "done") progress.done++;
      else if (t.status === "in_progress" || t.status === "in_review") progress.in_progress++;
      else progress.open++;
    }
    return { id: p._id.toString(), short_id: p.short_id, title: p.title, status: p.status, updated_at: p.updated_at, progress };
  }).sort((a, b) => b.updated_at - a.updated_at);

  const sessions = await sessionsInScope(ctx, resolved, now, scan, leaveOutNoMemory);
  const counts = tallyOf(sessions.map((s) => s.session));

  // One definition of "open": decisions on the scope's tasks, plus (for a
  // role) the ones on its ladder (sessionDecisions.pendingOnLadder), deduped.
  // The tasks' half is read per PERSON who can have asked (a decision carries
  // its session's owner), never per task: a scope of 860 tasks cost 860 reads
  // here on every brief and wake frame, for a count of a handful of rows.
  const openIds = new Set<string>();
  if (resolved.tasks.length) {
    const taskIds = new Set(resolved.tasks.map((t) => String(t._id)));
    for (const memberId of scan?.memberIds ?? await scopeMemberIds(ctx, resolved)) {
      const pending: any[] = await ctx.db.query("session_decisions").withIndex("by_user_status", (q: any) => q.eq("user_id", memberId).eq("status", "pending")).collect();
      for (const d of pending) if (d.task_id && taskIds.has(String(d.task_id))) openIds.add(String(d._id));
    }
  }
  if (resolved.role) for (const d of await pendingOnLadder(ctx, resolved.role._id, now)) openIds.add(String(d._id));
  const decisions = { open: openIds.size };

  let overlaps: ScopeOverlap[] = [];
  if (resolved.role) {
    const siblings = await rolesInBoundary(ctx, resolved.role);
    overlaps = overlapsAmong(resolved.role, siblings, await planProjectsOf(ctx, siblings.map((r) => r.scope)));
  }

  return {
    scope: { project_ids: resolved.scope.project_ids.map(String), plan_ids: resolved.scope.plan_ids.map(String) },
    projects: resolved.projects.map((p): ScopeProject => ({
      id: p._id.toString(), title: p.title, short_id: p.short_id ?? undefined, project_path: p.project_path ?? undefined,
      goal: p.goal ?? undefined, priority: p.priority ?? undefined, success_metrics: p.success_metrics ?? undefined, owner_role_id: p.owner_role_id ? String(p.owner_role_id) : undefined,
    })),
    plans,
    tasks: { total: resolved.tasks.length, open, by_status, by_priority },
    sessions: { ...counts, total: sessions.length },
    decisions,
    overlaps,
    generated_at: inboxEpoch(now),
  };
}

export const scopeSummary = query({
  args: { ...scopeArgs, agent_read: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return null;
    const resolved = await resolveScope(ctx, userId, args);
    if (!resolved) return null;
    return computeScopeSummary(ctx, resolved, Date.now(), undefined, args.agent_read);
  },
});

// ── The brief's facts (org-roles-standing.md T2) ─────────────────────────────
//
// Never stored: computed from the same membership as the tree plus the scope's
// tasks and plans (resolveScope / computeScopeSummary), the role's hands, the
// decisions on its ladder, and today's spend against the caps: what `cast
// brief` prints.

/** Since when a session has waited on a person, else null. The pin is when the
 *  session said it was blocked; without one, its last write is when its turn
 *  ended. One reader, so the wake frame and org.health count the same wait. */
export function waitingSinceOf(state: string, raw: any): number | null {
  if (state !== "needs_input") return null;
  const pin = stateOf(raw);
  return (pin.state_status === "blocked" && pin.state_at) || raw.updated_at || null;
}

export type BriefHand = {
  _id: Id<"conversations">;
  short_id: string;
  title: string;
  state: WorkState;
  state_line: string | null;
  state_status: string | null;
  state_at: number | null;
  updated_at: number;
  // Since when the session has waited on a person (needs input), else null.
  // A wait is the role's to answer or pass up (org-staffing.md S28).
  waiting_since: number | null;
  // The task the hand is bound to, with its last handoff status and verdict.
  task: { short_id: string; title: string; status: string; execution_status?: string; review_verdict?: string; review_note?: string } | null;
};
export type BriefChange = { kind: "task" | "plan"; short_id?: string; title: string; status: string; updated_at: number };
// An initiative the role serves (initiatives-projects-role-page.md I4), with
// its health as last said and when: a lead's daily check refreshes the ones
// it owns (org-staffing.md S25), so a read that is older than its check is a
// read to post again.
export type BriefInitiative = { short_id: string; title: string; status: string; health: string; health_at: number | null; owned: boolean; metrics: string[]; chain: string[] };
// The standing session as the org card reads it: its work state and its pinned
// line, so a reader of another role's brief (the Head of People, S29) sees
// where the role itself stands without a second read.
export type BriefStanding = { short_id: string | null; state: WorkState | null } & StandingState;
export type BriefFacts = {
  scope: { projects: ScopeProject[]; plans: { id: string; short_id: string; title: string; project_id?: string }[]; whole_workspace: boolean };
  tasks: { total: number; open: number; by_status: Record<string, number>; by_priority: Record<string, number> };
  plans: ScopeSummary["plans"];
  hands: BriefHand[];
  // The initiatives the role owns or its projects carry, owned first.
  initiatives: BriefInitiative[];
  /** The numbers of the projects it looks after, each line read like an initiative's. */
  project_numbers: Array<{ short_id: string; title: string; metrics: string[] }>;
  // The role's own standing session, or null before provision.
  standing: BriefStanding | null;
  // The people who report to the role (org-roles-run-work.md R6): their goals
  // from the brief read against the live rows, and their sessions that changed
  // since the last frame. Empty when nobody reports to it.
  people: BriefPerson[];
  // The same people as the org chart holds them (org-people.md P2): each
  // one's short line and what of the area waits on them (decisions in their
  // queue past a day, open tasks assigned to them), read with the viewer's grants.
  reports: RoleReport[];
  // Tasks and plans in scope that moved since the role last read its brief
  // (org-staffing.md S25), newest first.
  changed: BriefChange[];
  changed_since: number;
  decisions: { open: number; answered_today: number };
  usage: { day: string; wakes: number; hands: number; tokens: number; caps: RoleDailyCaps; uncounted_sessions: number };
  generated_at: number;
};

const BRIEF_CHANGES_MAX = 40;
const WHOLE_WORKSPACE_TASK_CAP = 2000;

// The Head of People with no scope looks after every project, plan and task in
// its boundary (org-staffing.md S26); resolveScope answers nothing for that
// case, so read them here. Projects ride along so the Head of People reads
// every charter in its frame.
async function wholeWorkspaceItems(ctx: Ctx, role: any): Promise<{ projects: any[]; tasks: any[]; ephemeral_task_ids: string[]; plans: any[] }> {
  const key = role.team_id ? `team:${role.team_id}` : `user:${role.scope_user_id}`;
  const projects: any[] = await ctx.db.query("projects").withIndex("by_workspace", (q: any) => q.eq("workspace", key)).take(200);
  const tasks: any[] = await ctx.db.query("tasks").withIndex("by_workspace", (q: any) => q.eq("workspace", key)).take(WHOLE_WORKSPACE_TASK_CAP);
  const plans: any[] = await ctx.db.query("plans").withIndex("by_workspace", (q: any) => q.eq("workspace", key)).take(500);
  const live = tasks.filter((t) => t.status !== "dropped");
  return {
    projects: projects.filter((p) => p.status !== "done"),
    tasks: live.filter((t) => !t.ephemeral),
    ephemeral_task_ids: live.filter((t) => t.ephemeral).map((t) => String(t._id)),
    plans,
  };
}

// `viewerId` is whose grants the facts are read with: the caller of
// org.brief, or the role's host for the wake frame (the host runs the
// session, so the frame carries what the host may see and nothing more).
// `leftOut`: the sessions an agent is not told of (sessionLeftOut): they are no hand of the brief, and the standing session's state line is not read for one.
export async function computeBriefFacts(ctx: Ctx, viewerId: Id<"users">, role: any, now: number, leftOut?: (conv: any) => boolean): Promise<BriefFacts> {
  let resolved = await resolveScope(ctx, viewerId, { role_id: String(role._id) });
  const whole = isWholeWorkspaceRole(role);
  if (!resolved) {
    resolved = { userId: viewerId, role, teamId: role.team_id ?? undefined, scope: role.scope, projects: [], plans: [], tasks: [] };
  }
  if (whole) {
    const items = await wholeWorkspaceItems(ctx, role);
    resolved = { ...resolved, ...items };
  }
  // One org scan serves the summary's sessions and the hands: the same
  // membership (recent, visible, top level) and the same classifier inputs
  // (subagents rolled up) as the org tree, so a hand reads the same on the
  // org node, the scope page and the brief.
  const scan = await collectOrgSessions(ctx, viewerId, role.team_id ?? undefined, now);
  const summary = await computeScopeSummary(ctx, resolved, now, scan);

  const hands: BriefHand[] = [];
  const mayRead = await accessJudgeFor(ctx, viewerId);
  for (const session of scan.byParent.get(`role:${role._id.toString()}`) ?? []) {
    const c = scan.sessions.get(session._id.toString())?.raw;
    if (!c || leftOut?.(c)) continue;
    const bound = c.active_task_id ? await ctx.db.get(c.active_task_id) : null;
    const task = bound && (await mayRead("tasks", bound)) ? bound : null;
    hands.push({
      _id: c._id,
      short_id: c.short_id ?? String(c._id).slice(0, 7),
      title: c.title ?? "",
      state: session.state,
      ...stateOf(c),
      updated_at: c.updated_at,
      waiting_since: waitingSinceOf(session.state, c),
      task: task ? {
        short_id: task.short_id,
        title: task.title,
        status: task.status,
        execution_status: task.execution_status ?? undefined,
        review_verdict: task.review_verdict?.verdict ?? undefined,
        review_note: task.review_verdict?.note ?? undefined,
      } : null,
    });
  }

  // Since the role last read its brief from its own session (orgRoles
  // .markBriefRead); a day, for a role that never has.
  const since = role.checked_at ?? now - 24 * 3600_000;
  const changed: BriefChange[] = [
    ...resolved.tasks.map((t): BriefChange => ({ kind: "task", short_id: t.short_id, title: t.title, status: t.status, updated_at: t.updated_at })),
    ...resolved.plans.map((p): BriefChange => ({ kind: "plan", short_id: p.short_id, title: p.title, status: p.status, updated_at: p.updated_at })),
  ].filter((c) => c.updated_at > since).sort((a, b) => b.updated_at - a.updated_at).slice(0, BRIEF_CHANGES_MAX);

  // Decisions: the summary's one open count, and the ladder's answers today.
  const dayStart = now - (now % 86_400_000);
  const decisions = { open: summary.decisions.open, answered_today: 0 };
  const answered: any[] = await ctx.db.query("session_decisions").withIndex("by_status_created", (q: any) => q.eq("status", "answered").gte("created_at", dayStart)).take(500);
  for (const d of answered) if ((d.hops ?? []).some((h: any) => String(h.role_id) === String(role._id))) decisions.answered_today++;

  const counters = await countersNow(ctx, role, now);
  const anchor = role.anchor_id ? await ctx.db.get(role.anchor_id) : null;
  const standing = anchor?.conversation_id ? await ctx.db.get(anchor.conversation_id) : null;
  const uncounted = [standing, ...hands.map((h) => scan.sessions.get(h._id.toString())?.raw)].filter((c) => c && c.agent_type !== "claude_code").length;
  // What the area serves (I4): the initiatives it owns and the ones its
  // projects carry, each with its health as last said and when.
  const initiatives: BriefInitiative[] = (await roleServedInitiatives(ctx, role)).map((i) => ({
    short_id: i.short_id, title: i.title, status: i.status, health: i.health, health_at: i.health_at, owned: i.owned,
    metrics: servedMetricLines(i, now), chain: i.chain.map((c) => c.title),
  }));
  // The numbers of the projects it looks after, read the same way.
  const project_numbers = (await roleProjectNumbers(ctx, role)).map((p) => ({ short_id: p.short_id, title: p.title, metrics: servedMetricLines(p, now) }));
  const standingEntry = standing ? scan.sessions.get(String(standing._id))?.session : undefined;
  const standingFacts: BriefStanding | null = standing ? { short_id: standing.short_id ?? null, state: standingEntry?.state ?? null, ...(leftOut?.(standing) ? stateOf(null) : stateOf(standing)) } : null;

  // The people who report to the role, read with the same grants and the same
  // scan as the hands; "changed" is since the role last read its brief.
  const briefDoc = await openRoleDoc(ctx, role, "brief", viewerId);
  const people = await computeReportingPeople(
    ctx, viewerId, role,
    briefDoc ? { content: briefDoc.content ?? "", updated_at: briefDoc.updated_at ?? briefDoc._creationTime ?? 0 } : null,
    scan, since, now,
  );
  const reports = await roleReportsOf(ctx, role, viewerId, now, { memberships: scan.memberships, roles: scan.roles });

  return {
    scope: { projects: summary.projects, plans: resolved.plans.map((p) => ({ id: p._id.toString(), short_id: p.short_id, title: p.title, project_id: p.project_id ? String(p.project_id) : undefined })), whole_workspace: whole },
    tasks: summary.tasks,
    plans: summary.plans,
    hands,
    initiatives,
    project_numbers,
    standing: standingFacts,
    people,
    reports,
    changed,
    changed_since: since,
    decisions,
    usage: { ...counters, caps: capsFor(role), uncounted_sessions: uncounted },
    generated_at: inboxEpoch(now),
  };
}

// org.brief — facts plus the narrative the role keeps (T2). Any member of the
// boundary may read it; the CLI resolves @handle to the role first.
// org.roleCard (docs/architecture/session-characters.md S4): what a hover
// card needs to say who a role is and what it does, in one bounded read: the
// face, the name and handle, status and tenure, the charter's first paragraph,
// the scope as titles, who it reports to, trust, and today's use. Lean on
// purpose: `brief` computes the whole board; this answers a hover.
export const roleCard = query({
  args: { role_id: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, undefined);
    if (!userId) return null;
    const role = await resolveRoleRef(ctx, args.role_id);
    if (!role || !(await userCanAccessRole(ctx, userId, role))) return null;
    const links = linkReaderFor(ctx, userId);
    const [projects, plans, charterText, anchor] = await Promise.all([
      Promise.all((role.scope?.project_ids ?? []).map((id: any) => links.row("projects", id))),
      Promise.all((role.scope?.plan_ids ?? []).map((id: any) => links.row("plans", id))),
      shownCharterOf(ctx, role, userId),
      role.anchor_id ? ctx.db.get(role.anchor_id) : Promise.resolve(null),
    ]);
    const standing: any = (anchor as any)?.conversation_id ? await ctx.db.get((anchor as any).conversation_id) : null;
    let reports_to: { kind: "user" | "role"; name: string; short_id?: string; avatar?: string; icon?: any } | null = null;
    if (role.reports_to?.kind === "user") {
      const u: any = await ctx.db.get(role.reports_to.user_id);
      reports_to = u ? { kind: "user", name: u.name ?? await beforeOrNamed(personNamer(ctx, userId), u, u.email ?? "someone"), avatar: u.image ?? u.github_avatar_url ?? undefined } : null;
    } else if (role.reports_to?.kind === "role") {
      const r: any = await ctx.db.get(role.reports_to.role_id);
      reports_to = r ? { kind: "role", name: r.name, short_id: r.short_id, avatar: avatarOf(r), icon: r.icon ?? undefined } : null;
    }
    // The first paragraph, minus a leading markdown heading, capped for a card.
    const charter = charterText.replace(/^#+[^\n]*\n+/, "").split(/\n\s*\n/)[0]?.trim().slice(0, 280) ?? "";
    return {
      _id: role._id.toString(), short_id: role.short_id, name: role.name, handle: role.handle, avatar: avatarOf(role), icon: role.icon ?? null,
      status: role.status, tenure: role.tenure ?? { kind: "standing" }, trust: trustOf(role),
      charter, reports_to,
      scope: {
        projects: projects.filter(Boolean).map((p: any) => ({ id: p._id.toString(), title: p.title, short_id: p.short_id ?? null })),
        plans: plans.filter(Boolean).map((p: any) => ({ id: p._id.toString(), title: p.title, short_id: p.short_id })),
      },
      caps: role.caps ?? null, counters: await handsCountedCounters(ctx, role),
      standing_short_id: standing?.short_id ?? null, standing_conversation_id: standing?._id?.toString() ?? null,
      standing_state: standing ? { line: standing.thread_state ?? null, status: standing.thread_state_status ?? null } : null,
    };
  },
});

export const brief = query({
  args: { api_token: v.optional(v.string()), role_id: v.string(), ...hiddenSessions },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return null;
    const role = await resolveRoleRef(ctx, args.role_id);
    if (!role || !(await userCanAccessRole(ctx, userId, role))) return null;
    const now = Date.now();
    const facts = await computeBriefFacts(ctx, userId, role, now, sessionLeftOut(args));
    // `role` is untyped (resolveRoleRef), so the ids below resolve to the
    // union of every table; the rows are read as plain objects.
    const [briefRead, charterRead] = await Promise.all([readRoleDoc(ctx, role, "brief", userId), readRoleDoc(ctx, role, "charter", userId)]);
    const anchor: any = role.anchor_id ? await ctx.db.get(role.anchor_id) : null;
    const standing: any = anchor?.conversation_id ? await ctx.db.get(anchor.conversation_id) : null;
    // The role's routine (org-staffing.md S25): when it last ran and runs next.
    const routine: any = await findRoleRoutine(ctx, role, standing);
    return {
      role: {
        _id: role._id, short_id: role.short_id, name: role.name, handle: role.handle, status: role.status,
        icon: role.icon ?? null, team_id: role.team_id ?? null,
        trust: trustOf(role), reports_to: role.reports_to, review_backend: role.review_backend ?? null,
        authority: role.authority ?? [],
        // Where it may run and where it has been (roleFailover.ts).
        stays_put: role.stays_put === true, moves: role.moves ?? [], failover: role.failover ?? null,
        standing_short_id: standing?.short_id ?? null, standing_conversation_id: standing?._id ?? null,
        checked_at: role.checked_at ?? null,
        // The rooms it follows (agent-channels.md C1): `cast brief` reads
        // their lines since `facts.changed_since` into the brief.
        follow_channel_ids: (role.follow_channel_ids ?? []).map(String),
        // `wake` is how the check runs as the role may tune it (S38): cadence, gate, focus, and why it last changed.
        routine: routine ? { _id: routine._id, short_id: routine.short_id ?? null, title: routine.title, status: routine.status, run_at: routine.run_at ?? null, last_run_at: routine.last_run_at ?? null, interval_ms: routine.interval_ms ?? null, wake: roleWakeOf(routine) } : null,
      },
      facts,
      // One the caller can't open says so in place of its text, and by a flag:
      // never empty, which would read as a brief nobody wrote.
      narrative: shownRoleDoc(briefRead, "brief"),
      brief_closed: briefRead.state === "closed",
      brief_doc_id: role.brief_doc_id ?? null,
      // What `cast brief edit` computed from this read sends back as its base.
      brief_revision: briefRead.state === "open" ? docRevision(briefRead.doc.content, (await docLiveState(ctx, briefRead.doc._id)).version) : null,
      charter: shownRoleDoc(charterRead, "charter").trim(),
      charter_closed: charterRead.state === "closed",
      charter_doc_id: role.charter_doc_id ?? null,
    };
  },
});

// org.analysisInputs (docs/architecture/org-init.md O1): the evidence `cast
// org init` reads. Lives in orgInit.ts with the apply path; re-exported here
// so the CLI route and the web read it as org.*.
// It is an action over bounded queries, one per part and per table page
// (orgInit.gatherInputs, orgInputPages); the route runs orgInit.analysisInputs directly.

// org.health (docs/architecture/org-staffing.md S3): the flow signals and
// flags the capacity model raises. Lives in orgHealth.ts; re-exported so the
// CLI route and the web read it as org.health.
export { health } from "./orgHealth";
