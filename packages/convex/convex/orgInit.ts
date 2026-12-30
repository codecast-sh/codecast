import { namerFor, personNamer } from "./lib/personNaming";
import { normalizeRemoteAddress } from "@codecast/shared/contracts/remoteUrl";
import { labelsOf, noteOrgChange, recordSubject, roleSubject, whereOfBoundary, whereOfRecord, whereOfRole, withOrgChange } from "./lib/orgChangeLog";
import { performSetProfile } from "./orgPeople";
import { peopleEvidenceOf, readPeopleContext } from "./lib/orgPeopleEvidence";
import { personName } from "./lib/sessionTell";
import { PROFILE_FIELDS, proposedProfile, type OrgPersonProfileChange } from "@codecast/shared/contracts/orgPersonProfile";
import type { PersonProfile } from "@codecast/shared/contracts/personProfile";
import { syncProjectTriggers } from "./lib/agentTaskRows";
import { applyFile, applyFileSession, looseSessionsOf } from "./lib/orgSessionFiling";
import { isWholeWorkspaceRole } from "@codecast/shared/contracts/orgLead";
import { matchHandle } from "@codecast/shared/chat";
import { movedFields } from "@codecast/shared/contracts/orgChange";
import { action, internalQuery, mutation, query } from "./functions";
import { api, internal } from "./_generated/api";
import { v } from "convex/values";
import { Id } from "./_generated/dataModel";
import { getAuthenticatedUserId } from "./pendingMessages";
import { scopedFetch } from "./data";
import { requireTeamMembership, workspaceForResource, workspaceKey } from "./lib/access";
import { userCanAdminRole } from "./lib/orgAccess";
import { isScopeless, scopeIds } from "./lib/orgScope";
import { collectOrgSessions, requireWorkspaceCaller, resolveScope, sessionsInScope } from "./org";
import { sessionsOwnedBy, tasksOwnedBy } from "./lib/orgOwnership";
import { performRehomeSessions, type RehomeResult } from "./sessionOwnership";
import { callerFirst, findConversationByAnyRefWhere } from "./conversationSessionLookup";
import { lastScopeEventOf, latestEventAnywhere, latestItemOf, roleActivity, scopeItemsOf } from "./orgHealth";
import { GapLog, pagesInProcess, readRepoCommits, readRoutines, readScopeRows, readWorkRows, slimScanOf, type InputPage, type InputRead, type PageReader, type RepoCommits, type ScopeIds, type ScopeRows, type SlimScan, type WorkRows } from "./orgInputPages";
import type { InputCut } from "@codecast/shared/contracts/orgInputGaps";
import { mapLimit } from "@codecast/shared/async";
import { activityPlanOf, computeOrgActivity, isLandedCommit, landingFor, namedTextOf, namesRecord, recordWords, type ActivityCommit, type OrgActivity, type RecordRef } from "./lib/orgActivity";
import { canAccessChannel, teamRoomsAndDms } from "./chatAccess";
import type { VendorGate } from "./lib/vendorGuard";
import type { AskModel, StatedGoals } from "./lib/statedGoals";
import { goalModelAsk, goalSources, joinGoalReads, readGoalSource, readSaid, readStatedGoals, type GoalSource } from "./orgSaid";
import { computeCoverage, unplacedOrUnread, withUnplaced, type OrgUnplaced, type SessionRef } from "./lib/orgCoverage";
import { planDriverRefs, readUnplaced } from "./orgUnplaced";
import { isActiveTask } from "@codecast/shared/tasks";
import { DAILY_CAP_KEYS, type LandedCommit } from "@codecast/shared/contracts/orgCapacity";
import {
  overlapsAmong,
  performCreateRole,
  performProvisionRole,
  performReparentRole,
  performRetireRole,
  performSetCaps,
  performSetLine,
  performSetRoleScope,
  planProjectsOf,
  resolveScopeRef,
  rolesInBoundary, performSetAuthority, performSetProjectLead } from "./orgRoles";
import { performAcceptUpgrade, performCatalog, performUpsertInstance, hiredRowKey, templateLine } from "./orgTemplates";
import { capsFor, countersNow, roleStartsOnItsOwn, trustOf } from "./lib/orgCaps";
import { autonomyChangeWords } from "@codecast/shared/contracts/roleAutonomy";
import { findDecision } from "./sessionDecisions";
import { extractRepoFromRemoteUrl, threadStateHeadline } from "@codecast/shared/contracts";
import {
  applyProposalChanges,
  extractOrgProposal,
  orgEveryToMs,
  orgProposalVerdict,
  takeoverPhrase,
  type OrgAdoptChange,
  type OrgBudgetChange,
  type OrgChange,
  type OrgPlanStatusChange,
  type OrgProjectChange,
  type OrgProjectMetaChange,
  type OrgProjectStatusChange,
  type OrgProposal,
  type OrgRoleProposal,
  type OrgRoutineChange,
  type OrgScopeChange,
  type OrgTaskStatusChange,
  type OrgTrustChange, authorityWords, type OrgAuthorityChange, type OrgHireChange, type OrgUpgradeChange,
  type OrgInitiativeChange, type OrgInitiativeOwnerChange, type OrgInitiativeProjectsChange, type OrgInitiativeShapeChange, type OrgEvidenceLink, metricsWords, ORG_GOAL_KINDS, type OrgCharterEditChange, type OrgRoleEditChange, describeOrgChange, applyCharterEdits } from "@codecast/shared/contracts/orgProposal";
import { INITIATIVE_RECORD_MAX, INITIATIVE_RECORD_NOUN, mergeIntentSources, parseIntentSource, type IntentSource } from "@codecast/shared/contracts/initiative";
import { keepMetricReads, metricShape } from "@codecast/shared/contracts/metricStanding";
import { performAddProjects, performCreateInitiative, performUpdateInitiative } from "./initiatives";
import { findInitiative } from "./lib/initiativeRef";
import { applyRoutineTune, performPauseRole, performResumeRole, performSetHiresFreely, performSetKeepsReportsInside, performSetTrust, performUpdateRole, roleCheckOf, standingConversationOf } from "./orgRoles";
import { roleWakeOf } from "@codecast/shared/contracts/rolePlaybook";
import { roleRoutineFor } from "./lib/orgRoutine";
import { insertTask } from "./lib/triggerInsert";
import { charterPatch } from "./lib/orgCharter";
import { handTask, recalcPlanProgress, resolveStatusWrite } from "./tasks";
import { afterStatusEdges } from "./taskLinks";
import { linkedTaskMoved, movesCriticalPath } from "./lib/priorityLinks";
import { mintProjectShortId } from "./lib/projectShortId";

// Org init and update (docs/architecture/org-init.md O1, O2): the evidence an
// analyzer reads before proposing a chart, and the apply path that turns an answered proposal into roles, scopes, charters and standing sessions.
//
// The analyzer never writes: it proposes as a decision stack, and nothing is
// created until a person answers. `applyDecision` is the one writer; it is
// idempotent per decision (applied_at); a handle already live is a refusal, never an adoption.

type Ctx = { db: any };

import { ANALYSIS_WINDOW_MS, IDLE_ROLE_DAYS, WAKE_HISTORY_DAYS, ANALYSIS_CAPS, LANDING_WINDOW_MS, LONG_RUNNING_MIN_AGE_MS } from "./lib/orgAnalysisCaps";
import { roleCharterOf } from "./lib/roleCharter";
import { isPriorityCard } from "./lib/priorityCardAccess";
export { ANALYSIS_WINDOW_MS, IDLE_ROLE_DAYS, WAKE_HISTORY_DAYS, ANALYSIS_CAPS, LANDING_WINDOW_MS, LONG_RUNNING_MIN_AGE_MS } from "./lib/orgAnalysisCaps";

const bump = (m: Map<string, number>, k: string, by = 1) => m.set(k, (m.get(k) ?? 0) + by);
const topOf = (m: Map<string, number>, n: number) =>
  Array.from(m.entries()).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, n).map(([name, count]) => ({ name, count }));
const objOf = (m: Map<string, number>): Record<string, number> => Object.fromEntries(m);

// How the inputs are read. Every table that grows with the workspace is paged,
// each page a query of its own (orgInputPages); what needs the session scan or
// a lookup by id runs as a part (inputPartOf), one query each; everything else
// is pure over the slim rows, in gatherInputs. The action and the tests run the
// same gatherInputs, so the two cannot drift. A read that fails, or stops at
// its cap, is named in the answer (`unread`, `cut`).

type AnalysisWork = ReturnType<typeof shapeWork>;
type AnalysisOrg = Awaited<ReturnType<typeof computeAnalysisOrg>>;
type AnalysisSignals = Awaited<ReturnType<typeof computeAnalysisSignals>>;
/** What the org slice needs from the work slice: small rows, never the tasks. */
export type AnalysisHandoff = {
  projects: Array<{ id: string; short_id?: string; title: string; open_tasks: number; project_path?: string }>;
  plans: Array<{ id: string; short_id: string }>;
  latest_event: number | null;
};

/** What the roles' clocks need of the work: each role's newest task or plan
 *  change, the projects and plans, and the tasks a scanned session is bound
 *  to. `complete`: no change since a role would count as idle was left out. */
export type ScopeWork = { latest: Record<string, number | null>; projects: string[]; plans: any[]; tasks: any[]; complete: boolean };
/** The items a role's scope or a session names that the capped lists do not hold. */
function scopeIdsPastCaps(rows: WorkRows, scan: SlimScan): ScopeIds {
  const { projects, scope_plans, work } = rows;
  if (!projects || !scope_plans || !work) return { projects: [], plans: [], tasks: [] };
  const past = (cut: boolean, held: any[], wanted: Array<unknown>) => {
    if (!cut) return [];
    const ids = new Set(held.map((r) => String(r._id)));
    return Array.from(new Set(wanted.filter(Boolean).map(String))).filter((id) => !ids.has(id));
  };
  const scopes = scan.roles.filter((r) => !isWholeWorkspaceRole(r)).map((r) => scopeIds(r.scope));
  return {
    projects: past(rows.truncated.projects, projects, scopes.flatMap((s) => s.project_ids)),
    // A task filed under a plan alone reaches its project through it.
    plans: past(rows.truncated.plans, scope_plans, [...scopes.flatMap((s) => s.plan_ids), ...work.tasks.filter((t) => !t.project_id).map((t) => t.plan_id), ...scan.sessions.map((s) => s.active_plan_id)]),
    tasks: past(rows.truncated.tasks, work.tasks, scan.sessions.map((s) => s.active_task_id)),
  };
}
/** Those items, read by id in this workspace, a run of them per query. */
async function readPastCaps(ids: ScopeIds, read: (ids: ScopeIds) => Promise<ScopeRows | null>): Promise<{ rows: ScopeRows; all: boolean }> {
  const asks = (["projects", "plans", "tasks"] as const).flatMap((table) => {
    const wanted = ids[table].slice(0, ANALYSIS_CAPS.scope_items);
    return Array.from({ length: Math.ceil(wanted.length / SCOPE_IDS_PER_READ) }, (_, i): ScopeIds => ({ projects: [], plans: [], tasks: [], [table]: wanted.slice(i * SCOPE_IDS_PER_READ, (i + 1) * SCOPE_IDS_PER_READ) }));
  });
  const got = await mapLimit(asks, 4, read);
  const found = got.filter((g): g is ScopeRows => !!g);
  return {
    rows: { projects: found.flatMap((g) => g.projects), plans: found.flatMap((g) => g.plans), tasks: found.flatMap((g) => g.tasks) },
    all: found.length === got.length && Object.values(ids).every((list) => list.length <= ANALYSIS_CAPS.scope_items),
  };
}
const SCOPE_IDS_PER_READ = 100;
function scopeWorkOf(rows: WorkRows, scan: SlimScan | null, past: { rows: ScopeRows; all: boolean }, now: number): ScopeWork | null {
  if (!scan || !rows.projects || !rows.scope_plans || !rows.work || rows.changes_read_since === null) return null;
  const once = (list: any[]) => Array.from(new Map(list.map((r) => [String(r._id), r])).values());
  const all = { projects: new Set([...rows.projects.map((p) => String(p._id)), ...past.rows.projects]), plans: once([...rows.scope_plans, ...past.rows.plans]), tasks: once([...rows.work.tasks, ...past.rows.tasks]) };
  const bound = new Set(scan.sessions.map((s) => s.active_task_id).filter(Boolean));
  return {
    latest: Object.fromEntries(scan.roles.filter((r) => !isWholeWorkspaceRole(r)).map((r) => [String(r._id), latestItemOf(scopeItemsOf(r.scope, all))])),
    projects: Array.from(all.projects),
    plans: all.plans.map((p) => ({ _id: p._id, project_id: p.project_id })),
    tasks: all.tasks.filter((t) => bound.has(String(t._id))).map((t) => ({ _id: t._id, project_id: t.project_id, plan_id: t.plan_id })),
    complete: past.all && rows.changes_read_since <= now - IDLE_ROLE_DAYS * 86_400_000,
  };
}

function statusCounts(rows: any[]): Record<string, number> {
  const m = new Map<string, number>();
  for (const t of rows) bump(m, t.status ?? "open");
  return objOf(m);
}

/** The projects, plans, task counts and docs by type, pure over the work rows. */
function shapeWork(rows: WorkRows) {
  const projects = rows.projects ?? [], plans = rows.plans ?? [], docs = rows.docs ?? [];
  const tasks = rows.work?.tasks ?? [], tasksTruncated = rows.truncated.tasks;
  const tasksByProject = new Map<string, any[]>();
  const tasksByPlan = new Map<string, any[]>();
  let unfiledOpen = 0;
  for (const t of tasks) {
    if (t.project_id) tasksByProject.set(String(t.project_id), [...(tasksByProject.get(String(t.project_id)) ?? []), t]);
    if (t.plan_id) tasksByPlan.set(String(t.plan_id), [...(tasksByPlan.get(String(t.plan_id)) ?? []), t]);
    if (!t.project_id && !t.plan_id && t.status !== "done" && t.status !== "dropped") unfiledOpen++;
  }
  const projectRows = projects.map((p) => {
    const mine = tasksByProject.get(String(p._id)) ?? [];
    return {
      id: String(p._id),
      short_id: p.short_id ?? undefined,
      title: p.title,
      description: (p.description ?? "").slice(0, 600) || undefined,
      status: p.status,
      project_path: p.project_path ?? undefined,
      tasks: { total: mine.length, open: mine.filter((t) => t.status !== "done" && t.status !== "dropped").length, by_status: statusCounts(mine) },
      plans: plans.filter((pl) => String(pl.project_id) === String(p._id)).length,
      updated_at: p.updated_at ?? p._creationTime,
    };
  });
  const planRows = plans.map((pl) => {
    const mine = (tasksByPlan.get(String(pl._id)) ?? []).filter((t) => !t.parent_id && t.status !== "dropped");
    // The plan's own stored progress counts every task under it; the window's
    // tasks hold only the open ones and the ones written lately, so a plan
    // whose work landed months ago read as "0 of 75" here against 88 of 164 on
    // its page (Codecast pl-313, 2026-09-21), and a run abandoned it as never
    // started. The window count stands in only where the row carries none.
    const counted = { total: mine.length, done: 0, in_progress: 0, open: 0 };
    for (const t of mine) {
      if (t.status === "done") counted.done++;
      else if (t.status === "in_progress" || t.status === "in_review") counted.in_progress++;
      else counted.open++;
    }
    const progress = pl.progress && pl.progress.total > 0 ? { ...pl.progress, source: "plan" as const } : { ...counted, source: "window" as const };
    return {
      id: String(pl._id),
      short_id: pl.short_id,
      title: pl.title,
      status: pl.status,
      project_id: pl.project_id ? String(pl.project_id) : undefined,
      goal: (pl.goal ?? "").slice(0, 300) || undefined,
      progress,
      updated_at: pl.updated_at ?? pl._creationTime,
    };
  });
  const docsByType = new Map<string, number>();
  for (const d of docs) if (!d.archived_at) bump(docsByType, d.doc_type ?? "note");
  let latest: number | null = null;
  for (const r of [...tasks, ...plans]) if (r.updated_at && (latest === null || r.updated_at > latest)) latest = r.updated_at;
  const handoff: AnalysisHandoff = {
    projects: projectRows.map((p) => ({ id: p.id, short_id: p.short_id, title: p.title, open_tasks: p.tasks.open, project_path: p.project_path })),
    plans: planRows.map((p) => ({ id: p.id, short_id: p.short_id })),
    latest_event: latest,
  };
  return {
    projects: projectRows,
    plans: planRows,
    tasks: { total: tasks.length, by_status: statusCounts(tasks), unfiled_open: unfiledOpen, truncated: tasksTruncated, closed_counted: "inside the window only" },
    docs_by_type: objOf(docsByType),
    truncated: rows.truncated,
    handoff,
  };
}

/** The work slice of one small workspace, read in this process. */
export async function computeAnalysisWork(ctx: Ctx, userId: Id<"users">, teamId: Id<"teams"> | undefined, now: number = Date.now()): Promise<AnalysisWork> {
  return shapeWork(await readWorkRows(pagesInProcess(ctx, { userId, teamId }), now, new GapLog()));
}

// ── Sessions (the org scan), members, labels, git roots, roles ────────────
export async function computeAnalysisOrg(ctx: Ctx, userId: Id<"users">, teamId: Id<"teams"> | undefined, now: number, work: AnalysisHandoff, scopeWork: ScopeWork | null) {
  const scan = await collectOrgSessions(ctx, userId, teamId, now);
  const cut: InputCut[] = [];
  if (scan.truncated) cut.push({ section: "sessions of the last 30 days", read: scan.sessions.size });
  if (scan.memberIds.length > ANALYSIS_CAPS.members) cut.push({ section: "members", read: ANALYSIS_CAPS.members, left_out: scan.memberIds.length - ANALYSIS_CAPS.members });
  const perMember = new Map<string, { sessions: number; by_path: Map<string, number> }>();
  const gitRoots = new Map<string, { git_root: string; remote_url?: string; repo?: string; sessions: number }>();
  const titlesByPath = new Map<string, Array<{ short_id?: string; title: string; updated_at: number }>>();
  const byId = new Map<string, any>();
  for (const { session, raw } of scan.sessions.values()) {
    byId.set(String(session._id), raw);
    const owner = String(session.owner_user_id ?? raw.user_id);
    const m = perMember.get(owner) ?? { sessions: 0, by_path: new Map() };
    m.sessions++;
    const p = session.project_path ?? "(no path)";
    bump(m.by_path, p);
    perMember.set(owner, m);
    const remote = normalizeRemoteAddress(raw.git_remote_url);
    const rootKey = raw.git_root ?? remote;
    if (rootKey) {
      const g = gitRoots.get(rootKey) ?? { git_root: raw.git_root ?? rootKey, remote_url: remote ?? undefined, repo: extractRepoFromRemoteUrl(remote) ?? undefined, sessions: 0 };
      g.sessions++;
      gitRoots.set(rootKey, g);
    }
    const list = titlesByPath.get(p) ?? [];
    if (session.title && list.length < ANALYSIS_CAPS.titles_per_path) list.push({ short_id: session.short_id ?? undefined, title: session.title, updated_at: session.updated_at });
    titlesByPath.set(p, list);
  }
  const members = [];
  for (const uid of scan.memberIds.slice(0, ANALYSIS_CAPS.members)) {
    const user = await ctx.db.get(uid);
    const m = perMember.get(String(uid));
    members.push({
      user_id: String(uid),
      name: user ? await namerFor(ctx, userId).name(user) : "",
      is_me: String(uid) === String(userId),
      sessions_30d: m?.sessions ?? 0,
      by_project_path: m ? objOf(m.by_path) : {},
    });
  }

  // Labels are personal filing (inbox_buckets): the caller's buckets over the
  // scanned sessions. The assignment read is capped: labels are colour, not
  // evidence, and a caller with thousands of filed sessions must not sink the
  // whole read.
  const labels = new Map<string, number>();
  const buckets: any[] = await ctx.db.query("inbox_buckets").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  const bucketName = new Map(buckets.filter((b) => !b.archived_at).map((b) => [String(b._id), b.name]));
  const assignments: any[] = await ctx.db.query("bucket_assignments").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).take(ANALYSIS_CAPS.assignments);
  if (assignments.length >= ANALYSIS_CAPS.assignments) cut.push({ section: "sessions filed under labels", read: assignments.length });
  for (const a of assignments) {
    const name = a.bucket_id ? bucketName.get(String(a.bucket_id)) : undefined;
    if (name && byId.has(String(a.conversation_id))) bump(labels, name);
  }

  // ── Roles, anchors, and each role's health (update mode reads these) ────
  const roleRows = scan.roles;
  const planProjectOf = await planProjectsOf(ctx, roleRows.map((r: any) => r.scope));
  const projectTitle = new Map(work.projects.map((p) => [p.id, p.title]));
  const projectIds = new Set(projectTitle.keys());
  const planShort = new Map(work.plans.map((p) => [p.id, p.short_id]));
  // The whole workspace idle clock: the newest task or plan (handed over from
  // the work slice) or the newest scanned session.
  const latestSession = latestEventAnywhere([], [], scan);
  const latestAnywhere = work.latest_event === null ? latestSession : latestSession === null ? work.latest_event : Math.max(work.latest_event, latestSession);
  const coveredProjects = new Set<string>();
  let wholeWorkspaceRoles = 0;
  const roles = [];
  const clockUnknown: string[] = [];
  const scopeProjects = new Set(scopeWork?.projects ?? projectIds);
  for (const role of roleRows) {
    const ids = scopeIds(role.scope);
    if (isWholeWorkspaceRole(role)) wholeWorkspaceRoles++;
    for (const id of ids.project_ids) coveredProjects.add(id);
    for (const id of ids.plan_ids) { const pr = planProjectOf.get(id); if (pr) coveredProjects.add(pr); }
    const scopeNames = {
      projects: ids.project_ids.map((id) => projectTitle.get(id) ?? id),
      plans: ids.plan_ids.map((id) => planShort.get(id) ?? id),
    };
    // Last activity in the scope and the week's wakes: the one reading
    // org.health uses (orgHealth.roleActivity).
    // The slice's own scan and the work already read: one read for every role,
    // not one each (nine scoped roles passed Convex's 100 MB read limit, ct-56046).
    const items = scopeItemsOf(role.scope, { projects: scopeProjects, plans: scopeWork?.plans ?? [], tasks: scopeWork?.tasks ?? [] });
    const lastScopeEventAt = isWholeWorkspaceRole(role) || !scopeWork ? null : await lastScopeEventOf(ctx, { userId, teamId }, role, items, scopeWork.latest[String(role._id)] ?? null, now, scan);
    const activity = await roleActivity(ctx, userId, role, now, { wholeWorkspaceLatest: latestAnywhere, lastScopeEventAt });
    // A change a cap left out can only make a scope busier, so a clock over a
    // cut list may say that a role is at work and never that it is idle.
    const clockKnown = !!scopeWork && (scopeWork.complete || isWholeWorkspaceRole(role) || !activity.idle);
    if (scopeWork && !clockKnown) clockUnknown.push(role.handle ?? role.short_id);
    const caps = capsFor(role);
    const hands = (scan.byParent.get(`role:${String(role._id)}`) ?? []).length;
    const parent = role.reports_to?.kind === "role"
      ? `@${roleRows.find((r: any) => String(r._id) === String(role.reports_to.role_id))?.handle ?? "?"}`
      : (await ctx.db.get(role.reports_to.user_id))?.name ?? "a person";
    // The session that is this role (a seat named from a running session, or
    // a standing agent's own conversation), so a review reads it as already
    // named: an update run re-proposed three seated sessions under new handles
    // because nothing on the role row said which session it was (2026-09-22).
    const seatRow: any = await ctx.db.query("conversations").withIndex("by_standing_role", (q: any) => q.eq("standing_role_id", role._id)).first();
    roles.push({
      id: String(role._id),
      short_id: role.short_id,
      name: role.name,
      handle: role.handle,
      status: role.status,
      seat: seatRow ? { session: seatRow.short_id ?? String(seatRow._id), title: seatRow.title ?? "" } : undefined,
      trust: trustOf(role),
      starts_on_its_own: roleStartsOnItsOwn(role),
      caps,
      counters: await countersNow(ctx, role, now),
      reports_to: parent,
      scope: scopeNames,
      whole_workspace: isWholeWorkspaceRole(role),
      charter: (await roleCharterOf(ctx, role)).slice(0, 400) || undefined,
      standing: !!role.anchor_id,
      checked_at: role.checked_at ?? null,
      hands,
      // Left out, never guessed, when the work the clock runs on was not read.
      ...(clockKnown ? { last_scope_event_at: activity.last_scope_event_at, idle_days: activity.idle_days, idle: activity.idle } : {}),
      wakes_7d: activity.wakes_7d,
      overlaps: overlapsAmong(role, roleRows, planProjectOf).map((o) => ({ handle: o.handle, projects: o.project_ids.length, plans: o.plan_ids.length })),
    });
  }
  const anchors = scan.anchors.map((a: any) => ({ id: String(a._id), name: a.name, status: a.status, role_id: a.org_role_id ? String(a.org_role_id) : undefined }));
  const projectsWithoutRole = wholeWorkspaceRoles > 0 ? [] : work.projects.filter((p) => !coveredProjects.has(p.id)).map((p) => ({ id: p.id, short_id: p.short_id, title: p.title, open_tasks: p.open_tasks }));
  let sessionsUnfiled = 0;
  for (const [key, list] of scan.byParent) if (key.startsWith("user:")) sessionsUnfiled += list.length;
  const loose = await looseSessionsOf(ctx, scan, userId);
  if (gitRoots.size > ANALYSIS_CAPS.git_roots) cut.push({ section: "git roots", read: ANALYSIS_CAPS.git_roots, left_out: gitRoots.size - ANALYSIS_CAPS.git_roots });

  return {
    members,
    labels: topOf(labels, ANALYSIS_CAPS.labels),
    git_roots: Array.from(gitRoots.values()).sort((a, b) => b.sessions - a.sessions).slice(0, ANALYSIS_CAPS.git_roots),
    sessions: { total: scan.sessions.size, truncated: scan.truncated, unfiled: sessionsUnfiled, loose, titles_by_path: Object.fromEntries(titlesByPath) },
    cut,
    clock_unknown: clockUnknown,
    org: { roles, anchors, projects_without_role: projectsWithoutRole, whole_workspace_roles: wholeWorkspaceRoles },
  };
}

// ── Long running sessions (org-roles-run-work.md R2) ───────────────────────
// A session older than a week that still runs may be a role nobody has named.
// This lists the facts and judges nothing: how old it is, how many helper
// sessions it started inside the window, the routines that wake it, its pinned
// state, its first message and the projects it touched. Whether a session has
// a standing purpose is the analyzer's reading. A session that already is a
// role's standing session (or the workspace's standing agent) is left out; a
// session that reports to a role stays in, with the role named, because a
// manager under a manager is still a manager. The list is the sessions
// with the most evidence of a standing purpose, and `old_enough` says how
// many sessions the age rule let through, so the analyzer can say what it
// did not see. The evidence, strongest first: a routine that still wakes it,
// activity this week, a pinned state, then helpers and messages. Ranking by
// helpers alone listed the largest finished jobs and left out a session a
// routine wakes every day (the Union cold email optimizer, 2026-09-20).
// ── Measured use: what a long running session spends in a week ─────────────
// A seated session's daily limit must never stop work that runs today, so the
// analyzer needs what the session spends now, not a guess: three Union samples
// set the same session's limit at 300,000 to 1,000,000 tokens a day and the
// letter's cost line moved with it (2026-09-21). The unit is the one the role
// caps count, input plus output tokens (messages.rollUpUsage), over the
// session's messages of the last week. The row says how many days the figure
// covers: usage on messages exists only from 2026-09-13, a session younger
// than the week covers fewer days, and a session read at the cap covers the
// days its newest rows span. A session whose messages carry no usage block
// (another backend, older rows) is not counted, and the analyzer keeps the
// default limit as provisional rather than sizing on nothing.
export const SESSION_USE_DAYS = 7;
export const USAGE_RECORDED_SINCE = Date.UTC(2026, 8, 13);
export type SessionUse = { days: number; tokens: number; calls: number; per_day: { tokens: number; calls: number }; counted: boolean; messages_read: number; truncated: boolean };
type UsageMessage = { timestamp?: number; usage?: { input_tokens?: number; output_tokens?: number } | null };
export function sessionUseOf(rows: UsageMessage[], startedAt: number, now: number, cap: number = ANALYSIS_CAPS.use_messages_per_session): SessionUse {
  const D = 24 * 60 * 60 * 1000;
  let tokens = 0, calls = 0, oldest = now;
  for (const m of rows) {
    if (m.timestamp !== undefined && m.timestamp < oldest) oldest = m.timestamp;
    if (!m.usage) continue;
    calls++;
    tokens += (m.usage.input_tokens || 0) + (m.usage.output_tokens || 0);
  }
  const truncated = rows.length >= cap;
  const covered = truncated ? now - oldest : now - Math.max(startedAt, USAGE_RECORDED_SINCE, now - SESSION_USE_DAYS * D);
  const days = Math.max(1, Math.min(SESSION_USE_DAYS, Math.ceil(covered / D)));
  return { days, tokens, calls, per_day: { tokens: Math.round(tokens / days), calls: Math.round((calls / days) * 10) / 10 }, counted: calls > 0, messages_read: rows.length, truncated };
}
/** A project as the per session read names it: the handoff's rows. */
export type ProjectRef = { id: string; short_id?: string | null; title: string };
export type SessionProjectCounts = { id: string; commits_30d: number; messages_7d: number };
/** `commits_cut` is how many commits were read when more of the window were left out. */
export type SessionEvidence = { use_7d: SessionUse; projects: SessionProjectCounts[]; commits_cut?: number };
/** Rows of a query up to a count or evidence_bytes, whichever comes first: a
 *  message can hold a tool's whole output and a commit its whole diff. */
async function takeWithinBytes(query: AsyncIterable<any>, cap: number): Promise<{ rows: any[]; stopped: boolean }> {
  const rows: any[] = [];
  let bytes = 0;
  for await (const row of query) {
    rows.push(row);
    bytes += JSON.stringify(row).length;
    if (rows.length >= cap || bytes >= ANALYSIS_CAPS.evidence_bytes) return { rows, stopped: true };
  }
  return { rows, stopped: false };
}
/** One session's measured use and its work share by project, from the reads
 *  the session's own query makes: its messages of the week (the same rows the
 *  use is measured on; a user or assistant line that names a project counts
 *  for it) and its commits of the window (a commit names a project by its
 *  short id or two of its title words, or through a task it carries filed
 *  under that project). Counted over every project of the workspace, so a
 *  project the session never filed a task in still shows where its commits
 *  went; the row keeps the projects with a count. */
export async function readSessionEvidence(ctx: Ctx, conversationId: Id<"conversations">, startedAt: number, now: number, projects: ProjectRef[] = []): Promise<SessionEvidence> {
  const since = now - SESSION_USE_DAYS * 24 * 60 * 60 * 1000;
  const read = await takeWithinBytes(ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conversationId).gte("timestamp", since)).order("desc"), ANALYSIS_CAPS.use_messages_per_session);
  const rows = read.rows;
  const use_7d = sessionUseOf(rows, startedAt, now, read.stopped ? rows.length : undefined);
  const refs = projects.map((p) => ({ p, words: recordWords(p.title) }));
  const messages = new Map<string, number>();
  const commits = new Map<string, number>();
  for (const m of rows) {
    if ((m.role !== "user" && m.role !== "assistant") || typeof m.content !== "string" || !m.content) continue;
    const named = namedTextOf(m.content.slice(0, ANALYSIS_CAPS.message_scan_chars));
    for (const { p, words } of refs) if (namesRecord(named, p, words)) bump(messages, p.id);
  }
  const windowSince = now - ANALYSIS_WINDOW_MS;
  const commitRead = await takeWithinBytes(ctx.db.query("commits").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conversationId)).order("desc"), ANALYSIS_CAPS.commits_per_session);
  const commitRows = commitRead.rows;
  const projectOfTask = new Map<string, string | null>();
  for (const c of commitRows) {
    if ((c.timestamp ?? 0) < windowSince) continue;
    const hit = new Set<string>();
    const named = namedTextOf(c.message);
    for (const { p, words } of refs) if (namesRecord(named, p, words)) hit.add(p.id);
    for (const tid of c.task_ids ?? []) {
      const k = String(tid);
      if (!projectOfTask.has(k)) { const t: any = await ctx.db.get(tid); projectOfTask.set(k, t?.project_id ? String(t.project_id) : null); }
      const pid = projectOfTask.get(k);
      if (pid) hit.add(pid);
    }
    for (const id of hit) bump(commits, id);
  }
  // Rows come newest first: a stop past the window left nothing of it out.
  const oldest = commitRows.at(-1);
  const commits_cut = commitRead.stopped && (oldest?.timestamp ?? 0) >= windowSince ? commitRows.length : undefined;
  return { use_7d, ...(commits_cut === undefined ? {} : { commits_cut }), projects: projects.map((p) => ({ id: p.id, commits_30d: commits.get(p.id) ?? 0, messages_7d: messages.get(p.id) ?? 0 })).filter((p) => p.commits_30d || p.messages_7d) };
}
/** The long running rows with each session's evidence folded in and the
 *  internal ids off them: the ids exist only so the evidence can be read in
 *  its own query, and the analyzer names a seat and a project by short id.
 *  The projects list is the union of what the org slice counted (tasks,
 *  bound) and what the session's own read counted (commits, messages),
 *  biggest share first; a project with nothing counted and no binding leaves
 *  the row. */
export function withSessionEvidence(rows: any[], evidence: Array<SessionEvidence | null | undefined>, projects: ProjectRef[] = []) {
  const refById = new Map(projects.map((p) => [p.id, p]));
  return rows.map(({ id: _id, ...row }, i) => {
    const ev = evidence[i];
    const byId = new Map<string, any>((row.projects ?? []).map((p: any) => [p.id, { ...p }]));
    for (const c of ev?.projects ?? []) {
      const ref = refById.get(c.id);
      const cur = byId.get(c.id) ?? (ref ? { id: c.id, short_id: ref.short_id ?? undefined, title: ref.title, tasks: 0, commits_30d: 0, messages_7d: 0, bound: false } : null);
      if (!cur) continue;
      cur.commits_30d = c.commits_30d;
      cur.messages_7d = c.messages_7d;
      byId.set(c.id, cur);
    }
    const list = Array.from(byId.values())
      .filter((p) => p.tasks || p.commits_30d || p.messages_7d || p.bound)
      .sort((a, b) => (b.tasks + b.commits_30d + b.messages_7d) - (a.tasks + a.commits_30d + a.messages_7d) || Number(b.bound) - Number(a.bound))
      .map(({ id: _pid, ...p }) => p);
    return { ...row, projects: list, ...(ev ? { use_7d: ev.use_7d } : {}) };
  });
}

type OrgScanResult = Awaited<ReturnType<typeof collectOrgSessions>>;
const LONG_RUNNING_RECENT_MS = 7 * 24 * 60 * 60 * 1000;
/** `routines` are the live recurring ones of every member (readRoutines). */
export async function longRunningSessions(ctx: Ctx, userId: Id<"users">, teamId: Id<"teams"> | undefined, now: number, work: AnalysisHandoff, routines: any[]) {
  const scan: OrgScanResult = await collectOrgSessions(ctx, userId, teamId, now);
  // The live recurring routines, by the session each wakes, read once ahead
  // of the ranking so every old session is judged by the same facts.
  // Each member's own routines, never the server's: a routine runs as the
  // person who armed it, and that person is a member of the workspace whose
  // session it wakes.
  const routinesBySession = new Map<string, any[]>();
  for (const routine of routines) {
    const k = String(routine.originating_conversation_id);
    routinesBySession.set(k, [...(routinesBySession.get(k) ?? []), routine]);
  }
  // A session a live routine wakes is a standing job whatever its process is
  // doing between wakes, and the scan reads only rows whose status is active
  // and that nobody dismissed from the inbox: a weekly job is parked six days
  // in seven, and a loop a person has reviewed is often tidied away. Two of
  // Codecast's four routine driven growth sessions were missing for that
  // reason (2026-09-21). Such a session is read from its own row here, with
  // its helpers uncounted (null, not zero), when it belongs to this workspace.
  type Candidate = { session: OrgScanResult["sessions"] extends Map<string, infer V> ? (V extends { session: infer S } ? S & { routine_only?: boolean } : never) : never; raw: any };
  const candidates = new Map<string, Candidate>(scan.sessions);
  for (const key of routinesBySession.keys()) {
    if (candidates.has(key)) continue;
    const raw: any = await ctx.db.get(key as Id<"conversations">);
    if (!raw || raw.parent_conversation_id || raw.is_subagent || raw.inbox_killed_at) continue;
    const ours = teamId ? String(raw.team_id ?? "") === String(teamId) : !raw.team_id && String(raw.user_id) === String(userId);
    if (!ours) continue;
    candidates.set(key, { raw, session: { short_id: raw.short_id ?? null, title: raw.title ?? "", updated_at: raw.updated_at, owner_user_id: raw.owner_user_id ?? raw.user_id ?? null, subagent_count: null, project_path: raw.project_path ?? null, routine_only: true } as any });
  }
  const evidence = ({ session, raw }: { session: any; raw: any }) => ({
    routine: routinesBySession.has(String(raw._id)) ? 1 : 0,
    recent: now - (session.updated_at ?? 0) < LONG_RUNNING_RECENT_MS ? 1 : 0,
    pinned: raw.thread_state ? 1 : 0,
    helpers: (session.subagent_count ?? 0) as number,
    messages: (raw.message_count ?? 0) as number,
  });
  // A thread that ever held a role's seat carries that role's history; a
  // fresh review never offers it as a new role (every seat has an anchors
  // row, kept after the role is retired).
  const seats = new Set<string>();
  for (const a of teamId
    ? await ctx.db.query("anchors").withIndex("by_team", (q: any) => q.eq("team_id", teamId)).collect()
    : await ctx.db.query("anchors").withIndex("by_scope_user", (q: any) => q.eq("scope_user_id", userId)).collect()) {
    if (a.conversation_id) seats.add(String(a.conversation_id));
  }
  const old = Array.from(candidates.values())
    .filter(({ raw }) => !raw.anchor_id && !raw.standing_role_id && !seats.has(String(raw._id)) && now - (raw.started_at ?? raw._creationTime ?? now) >= LONG_RUNNING_MIN_AGE_MS)
    .sort((a, b) => {
      const x = evidence(a), y = evidence(b);
      return y.routine - x.routine || y.recent - x.recent || y.pinned - x.pinned || y.helpers - x.helpers || y.messages - x.messages;
    });
  const projectByPath = new Map(work.projects.filter((p) => p.project_path).map((p) => [p.project_path!, p]));
  const projectById = new Map(work.projects.map((p) => [p.id, p]));
  const roleHandle = new Map(scan.roles.map((r: any) => [String(r._id), r.handle]));
  const rows = [];
  for (const { session, raw } of old.slice(0, ANALYSIS_CAPS.long_running)) {
    const startedAt = raw.started_at ?? raw._creationTime;
    const its: any[] = routinesBySession.get(String(raw._id)) ?? [];
    const opening: any[] = await ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", raw._id)).order("asc").take(8);
    const first = opening.find((m) => m.role === "user" && typeof m.content === "string" && m.content.trim());
    // Its work share by project (org-eval, 2026-09-23): the tasks it touched
    // in each (filed there, or bound to), joined below with the commits and
    // messages the per session read counts (readSessionEvidence), so a row
    // with one task in each of four projects and every commit in one reads
    // as one area, not four. A working directory that names a project is a
    // candidate only: it enters the list when the counts give it something.
    const task = raw.active_task_id ? await ctx.db.get(raw.active_task_id) : null;
    const touched = new Map<string, { tasks: Set<string>; bound: boolean }>();
    const touch = (id: unknown) => { const k = String(id); const t = touched.get(k) ?? { tasks: new Set<string>(), bound: false }; touched.set(k, t); return t; };
    const filed: any[] = await ctx.db.query("tasks").withIndex("by_created_from_conversation", (q: any) => q.eq("created_from_conversation", raw._id)).take(ANALYSIS_CAPS.tasks_filed_per_session);
    for (const t of filed) if (t.project_id) touch(t.project_id).tasks.add(String(t._id));
    if (task?.project_id) { const t = touch(task.project_id); t.tasks.add(String(task._id)); t.bound = true; }
    for (const planId of new Set([raw.active_plan_id, task?.plan_id, ...(raw.plan_ids ?? [])].filter(Boolean).map(String))) { const plan = await ctx.db.get(planId as Id<"plans">); if (plan?.project_id) touch(plan.project_id).bound = true; }
    if (raw.project_path && projectByPath.has(raw.project_path)) touch(projectByPath.get(raw.project_path)!.id);
    const state = raw.thread_state ? threadStateHeadline(String(raw.thread_state)) : "";
    rows.push({
      id: String(raw._id),
      short_id: session.short_id ?? undefined,
      title: session.title,
      owner: (await ctx.db.get(session.owner_user_id ?? raw.user_id))?.name ?? undefined,
      started_at: startedAt,
      age_days: Math.floor((now - startedAt) / (24 * 60 * 60 * 1000)),
      last_active_at: session.updated_at,
      messages: raw.message_count ?? 0,
      // null when the scan did not read it (a routine woke it in), so a reader knows the count is unknown rather than none.
      helpers: session.subagent_count,
      scanned: session.routine_only ? false : undefined,
      routines: its.map((t: any) => ({ short_id: t.short_id ?? undefined, title: t.title ?? undefined, schedule: t.schedule_type, every_ms: t.interval_ms ?? undefined })),
      state_line: state || undefined,
      state_status: raw.thread_state_status ?? undefined,
      first_message: first ? String(first.content).trim().slice(0, ANALYSIS_CAPS.first_message_chars) : undefined,
      project_path: session.project_path ?? undefined,
      git_root: raw.git_root ?? undefined,
      projects: Array.from(touched).filter(([id]) => projectById.has(id)).map(([id, how]) => ({ id, short_id: projectById.get(id)!.short_id, title: projectById.get(id)!.title, tasks: how.tasks.size, commits_30d: 0, messages_7d: 0, bound: how.bound })),
      tasks_filed: filed.length,
      reports_to_role: raw.org_role_id ? `@${roleHandle.get(String(raw.org_role_id)) ?? "?"}` : undefined,
      private: raw.is_private !== false,
    });
  }
  return { min_age_days: LONG_RUNNING_MIN_AGE_MS / (24 * 60 * 60 * 1000), old_enough: old.length, listed: rows.length, rows };
}

// ── Activity: ground in what is happening, not what was filed (S9) ─────────
/** What the activity and coverage readings look up by id: the members as the
 *  caller may see them, the initiatives with their owners' names, and the
 *  session driving each open plan a goal lists (ct-95899). */
export async function readActivityContext(ctx: Ctx, userId: Id<"users">, teamId: Id<"teams"> | undefined, memberIds: string[], plans: any[]) {
  const members: Array<{ user_id: string; name: string; email: string | null }> = [];
  const namer = personNamer(ctx, userId);
  for (const uid of memberIds.slice(0, ANALYSIS_CAPS.members)) {
    const user = await ctx.db.get(uid);
    members.push({ user_id: uid, name: user ? await namer.name(user) : "", email: user ? await namer.address(user) : null });
  }
  const initiatives: any[] = (await scopedFetch(ctx, "initiatives", { ...(teamId ? { userId, workspace: "team" as const, teamId } : { userId, workspace: "personal" as const }), limit: ANALYSIS_CAPS.initiatives })).records;
  const user_names: Record<string, string> = {};
  for (const i of initiatives) if (i.owner?.kind === "user") user_names[String(i.owner.user_id)] ??= (await ctx.db.get(i.owner.user_id))?.name ?? "";
  const drivers: Array<[string, SessionRef | null]> = Array.from(await planDriverRefs(ctx, userId, plans, initiatives));
  return { members, initiatives, user_names, drivers, cut: (initiatives.length >= ANALYSIS_CAPS.initiatives ? [{ section: "goals", read: initiatives.length }] : []) as InputCut[] };
}
/** A plan's fields the driver lookup reads. */
const driverPlanOf = (p: any) => ({ _id: p._id, _creationTime: p._creationTime, short_id: p.short_id, title: p.title, status: p.status, project_id: p.project_id, updated_at: p.updated_at, progress: p.progress, current_session_id: p.current_session_id, session_ids: p.session_ids, created_from_conversation_id: p.created_from_conversation_id });

/** Where the work is and who answers for it, pure over the rows read: the
 *  areas and stale records from commits, sessions, tasks and plans, then the
 *  coverage from the initiatives down (initiatives-projects-role-page.md I1, I2). */
function activityOf(now: number, given: { projects: any[]; plans: any[]; tasks: any[]; scan: SlimScan; commits: ActivityCommit[]; context: Awaited<ReturnType<typeof readActivityContext>> }) {
  const { projects, plans, tasks, scan, commits, context } = given;
  const activity = computeOrgActivity({
    now,
    commits,
    sessions: scan.sessions,
    projects: projects.map((p: any) => ({ id: String(p._id), short_id: p.short_id, title: p.title, status: p.status, project_path: p.project_path ?? null, updated_at: p.updated_at ?? p._creationTime })),
    plans: plans.map(activityPlanOf),
    tasks: tasks.map((t: any) => ({ id: String(t._id), short_id: t.short_id, title: t.title, status: t.status, plan_id: t.plan_id ? String(t.plan_id) : null, project_id: t.project_id ? String(t.project_id) : null, updated_at: t.updated_at ?? t._creationTime, conversation_ids: (t.conversation_ids ?? []).map((id: any) => String(id)) })),
    members: context.members,
    maxAreas: 40,
  });
  const drivers = new Map(context.drivers);
  const coverage = computeCoverage({ projects, plans: plans.map((p: any) => ({ ...p, driver: drivers.get(String(p._id)) ?? null })), tasks, roles: scan.roles, areas: activity.areas, initiatives: context.initiatives, userNames: context.user_names });
  return { activity, coverage };
}

// ── Landing over three months (org-eval, 2026-09-23) ───────────────────────
// The activity reads 30 days of commits for its areas and its stale clocks; a
// landing for a stale record usually sits further back. The search takes the
// same repositories' commits over LANDING_WINDOW_MS under their own cap, keeps
// the ones on main, and answers the matched lines per record. `truncated` says
// a repository hit the cap, so an empty landing there is "not found in what
// was read", not "none".
export type LandingSearch = { window_days: number; commits_searched: number; truncated: boolean; by_record: Record<string, LandedCommit[]> };
export function searchLanding(read: Pick<RepoCommits, "landing" | "landing_truncated">, records: RecordRef[]): LandingSearch {
  const landed = read.landing.filter((c) => c.sha && isLandedCommit(c));
  const by_record: Record<string, LandedCommit[]> = {};
  for (const r of records) if (r.short_id) by_record[r.short_id] = landingFor(landed, r);
  return { window_days: LANDING_WINDOW_MS / 86_400_000, commits_searched: landed.length, truncated: read.landing_truncated, by_record };
}
/** The records whose landing is searched: every stale plan and task, and every open record a session is bound to. */
export function landingRecordsOf(activity: OrgActivity): RecordRef[] {
  return [...activity.stale.plans, ...activity.stale.tasks, ...activity.bound.tasks, ...activity.bound.plans].map((r) => ({ short_id: r.short_id, title: r.title }));
}
/** The activity block with the three month landing on its records, and the search described beside them. */
export function withLanding(activity: OrgActivity, search: LandingSearch): OrgActivity & { landing: Omit<LandingSearch, "by_record"> } {
  for (const r of [...activity.stale.plans, ...activity.stale.tasks, ...activity.bound.tasks, ...activity.bound.plans]) r.landing = search.by_record[r.short_id] ?? r.landing ?? [];
  const { by_record: _by, ...landing } = search;
  return { ...activity, landing };
}

// ── Insights, chat channels, open decisions ───────────────────────────────
export async function computeAnalysisSignals(ctx: Ctx, userId: Id<"users">, teamId: Id<"teams"> | undefined, now: number, handoff: Pick<AnalysisHandoff, "projects">, callIds: Id<"transcripts">[]) {
  const cutoff = now - ANALYSIS_WINDOW_MS;
  const cut: InputCut[] = [];
  const insightRows: any[] = teamId
    ? await ctx.db.query("session_insights").withIndex("by_team_generated_at", (q: any) => q.eq("team_id", teamId).gte("generated_at", cutoff)).order("desc").take(ANALYSIS_CAPS.insights)
    : await ctx.db.query("session_insights").withIndex("by_actor_generated_at", (q: any) => q.eq("actor_user_id", userId).gte("generated_at", cutoff)).order("desc").take(ANALYSIS_CAPS.insights);
  if (insightRows.length >= ANALYSIS_CAPS.insights) cut.push({ section: "session insights", read: insightRows.length });
  const themes = new Map<string, number>();
  const outcomes = new Map<string, number>();
  const headlines: Array<{ headline: string; outcome: string; at: number }> = [];
  for (const i of insightRows) {
    for (const t of i.themes ?? []) bump(themes, t);
    bump(outcomes, i.outcome_type ?? "unknown");
    if (headlines.length < 20 && (i.headline || i.goal)) headlines.push({ headline: i.headline ?? i.goal, outcome: i.outcome_type, at: i.generated_at });
  }

  // Chat channels with activity (team only), the ones the caller may read
  // (chatAccess: a private channel needs a member row; a personal workspace
  // has no team chat). messages_30d is a floor at the per channel cap. The
  // same rows feed `said`: the threads where a person decided, asked or
  // named a role or project (saidChatFrom), so chat is read once.
  const channels: Array<{ id: string; name: string; messages_30d: number; last_at?: number }> = [];
  const chatRead: Array<{ channel: any; msgs: any[] }> = [];
  if (teamId) {
    const { channels: rows } = await teamRoomsAndDms(ctx, userId, teamId, ANALYSIS_CAPS.channels);
    if (rows.length >= ANALYSIS_CAPS.channels) cut.push({ section: "chat channels", read: rows.length });
    for (const ch of rows) {
      if (!ch.name || ch.archived_at) continue;
      if (!(await canAccessChannel(ctx as any, userId, ch))) continue;
      const msgs: any[] = (await ctx.db.query("chat_messages").withIndex("by_channel_created", (q: any) => q.eq("channel_id", ch._id).gte("created_at", cutoff)).order("desc").take(ANALYSIS_CAPS.messages_per_channel)).filter((m: any) => (m.created_at ?? 0) >= cutoff);
      if (msgs.length >= ANALYSIS_CAPS.messages_per_channel) cut.push({ section: `lines of ${ch.kind === "dm" ? "a direct message" : `#${ch.name}`}`, read: msgs.length });
      channels.push({ id: String(ch._id), name: ch.name, messages_30d: msgs.length, last_at: msgs[0]?.created_at });
      if (ch.kind !== "dm") chatRead.push({ channel: ch, msgs });
    }
  }
  const said = teamId ? await readSaid(ctx, userId, teamId, callIds, chatRead, handoff.projects) : { calls: [], chat: [], truncated: false };
  if (said.truncated) cut.push({ section: "chat threads people decided or asked in", read: said.chat.length });

  // Open decisions by category: one read per member (the asker's account),
  // never the deployment's newest rows; the cap applies per member.
  const memberIds: Id<"users">[] = teamId
    ? (await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", teamId)).collect()).map((m: any) => m.user_id)
    : [userId];
  const decisionsByCategory = new Map<string, number>();
  for (const memberId of memberIds) {
    const pending: any[] = await ctx.db.query("session_decisions").withIndex("by_user_status_created", (q: any) => q.eq("user_id", memberId).eq("status", "pending").gte("created_at", cutoff)).order("desc").take(ANALYSIS_CAPS.decisions);
    if (pending.length >= ANALYSIS_CAPS.decisions) cut.push({ section: "open decisions of one member", read: pending.length });
    // A priority card is its person's, not the team's open decision (lib/priorityCardAccess).
    for (const d of pending) if (!isPriorityCard(d)) bump(decisionsByCategory, d.category ?? "uncategorized");
  }
  // The roles a person can hire ready made (org-hire.md H3): a release with
  // its files, so a hire change that names one can be carried out.
  const hireable = (await performCatalog(ctx, userId, { team_id: teamId })).filter((t) => t.installable);
  if (hireable.length > ANALYSIS_CAPS.templates) cut.push({ section: "role templates", read: ANALYSIS_CAPS.templates, left_out: hireable.length - ANALYSIS_CAPS.templates });
  return {
    cut,
    insights: { total: insightRows.length, themes: topOf(themes, 30), outcomes: objOf(outcomes), headlines },
    insights_truncated: insightRows.length >= ANALYSIS_CAPS.insights,
    channels,
    said,
    templates: hireable.slice(0, ANALYSIS_CAPS.templates).map((t) => templateLine(t, ANALYSIS_CAPS.template_description_chars)),
    templates_truncated: hireable.length > ANALYSIS_CAPS.templates,
    decisions_open_by_category: objOf(decisionsByCategory),
  };
}

export async function workspaceLabelOf(ctx: Ctx, userId: Id<"users">, teamId: Id<"teams"> | undefined): Promise<string> {
  return teamId ? (await ctx.db.get(teamId))?.name ?? "" : (await ctx.db.get(userId))?.name ?? "";
}

const workspaceScopeOf = (userId: Id<"users">, teamId: Id<"teams"> | undefined) => (teamId ? `team:${teamId}` : `user:${userId}`);

/** The reads that need the session scan or a lookup by id, one query each. */
export type InputPart =
  | { part: "scan" }
  | { part: "scope_rows"; ids: ScopeIds }
  | { part: "org"; work: AnalysisHandoff; scopes: ScopeWork | null }
  | { part: "long_running"; work: AnalysisHandoff; routines: any[] }
  | { part: "signals"; work: AnalysisHandoff; calls: Id<"transcripts">[] }
  | { part: "goals"; source: GoalSource }
  | { part: "activity"; member_ids: string[]; plans: any[] }
  | { part: "people"; memberships: any[] }
  | { part: "evidence"; session: Id<"conversations">; started_at: number; projects: ProjectRef[] };
async function inputPartOf(ctx: Ctx, userId: Id<"users">, teamId: Id<"teams"> | undefined, now: number, ask: InputPart): Promise<any> {
  switch (ask.part) {
    case "scan": return slimScanOf(await collectOrgSessions(ctx, userId, teamId, now));
    case "scope_rows": return readScopeRows(ctx, { userId, teamId }, ask.ids);
    case "org": return computeAnalysisOrg(ctx, userId, teamId, now, ask.work, ask.scopes);
    case "long_running": return longRunningSessions(ctx, userId, teamId, now, ask.work, ask.routines);
    case "signals": return computeAnalysisSignals(ctx, userId, teamId, now, ask.work, ask.calls);
    case "goals": return teamId ? readGoalSource(ctx, userId, teamId, now, ask.source) : { candidates: [], cut: [] };
    case "activity": return readActivityContext(ctx, userId, teamId, ask.member_ids, ask.plans);
    case "people": return readPeopleContext(ctx, userId, ask.memberships);
    // One session's messages of a week and commits, never twelve sessions' in one budget.
    case "evidence": return readSessionEvidence(ctx, ask.session, ask.started_at, now, ask.projects);
  }
}

/** Who runs the reads: the action, each one a query, or this process. */
type InputReads = { page: PageReader; part: (ask: InputPart) => Promise<any>; unplaced: () => Promise<OrgUnplaced | null> };

/** The inputs, assembled. Every read is isolated: one that fails leaves its
 *  section empty and named in `unread`, and a reading that would be wrong
 *  without it (activity, coverage, people) is left out rather than computed
 *  over a hole. */
async function gatherInputs(reads: InputReads, userId: Id<"users">, teamId: Id<"teams"> | undefined, label: string, now: number, ask: AskModel) {
  const gaps = new GapLog();
  const part = <T>(section: string, wanted: InputPart): Promise<T | null> => gaps.read(section, () => reads.part(wanted) as Promise<T>, null);
  const [rows, scan] = await Promise.all([
    readWorkRows(reads.page, now, gaps),
    part<SlimScan>("the session scan (sessions, members, roles)", { part: "scan" }),
  ]);
  const work = shapeWork(rows);
  const { handoff } = work;
  const repos = Array.from(new Set((scan?.sessions ?? []).map((s) => s.repo).filter((r): r is string => !!r)));

  const past = await readPastCaps(scan ? scopeIdsPastCaps(rows, scan) : { projects: [], plans: [], tasks: [] }, (ids) => part<ScopeRows>("the roles' projects, plans and tasks past the lists' caps", { part: "scope_rows", ids }));
  const scopes = scopeWorkOf(rows, scan, past, now);
  if (!scopes && scan?.roles.length) gaps.unread.push({ section: ROLE_CLOCKS, reason: "a section it is computed from was not read" });
  // Whole calls are read by id, forty at most: finding them walks every transcript of the window.
  const saidCalls: Promise<Id<"transcripts">[]> = teamId
    ? gaps.pages(reads.page, "calls", { table: "said_calls", since: now - ANALYSIS_WINDOW_MS }, ANALYSIS_CAPS.calls).then((got) => (got?.rows ?? []).map((c) => c._id))
    : Promise.resolve([]);

  const [org, longRunning, signals, commits, unplaced, decisions, calls, goalReads, activityContext, peopleContext] = await Promise.all([
    part<AnalysisOrg>("sessions, members and roles", { part: "org", work: handoff, scopes }),
    readRoutines(reads.page, scan?.member_ids ?? [], gaps).then((routines) => part<LongRunning>("long running sessions", { part: "long_running", work: handoff, routines })),
    saidCalls.then((calls) => part<AnalysisSignals>("insights, chat, calls and open decisions", { part: "signals", work: handoff, calls })),
    // A team's session carries its team_id, which the page checks itself; a personal workspace's may not.
    readRepoCommits(reads.page, repos, now, gaps, teamId ? undefined : scan?.sessions.map((s) => s._id)),
    // What reaches no goal, from whole tables, in its own read budget (ct-95900).
    unplacedOrUnread(reads.unplaced()),
    teamId ? gaps.pages(reads.page, "answered decisions", { table: "decisions", since: now - ANALYSIS_WINDOW_MS }, ANALYSIS_CAPS.people_decisions) : null,
    teamId ? gaps.pages(reads.page, "calls each person led", { table: "calls", since: now - ANALYSIS_WINDOW_MS }, ANALYSIS_CAPS.people_calls) : null,
    teamId ? saidCalls.then((calls) => mapLimit(goalSources(rows.plans ?? [], calls), 4, (source) => part<Awaited<ReturnType<typeof readGoalSource>>>(`stated goals from ${source.from}`, { part: "goals", source }))) : [],
    scan ? part<Awaited<ReturnType<typeof readActivityContext>>>("goals and their owners", { part: "activity", member_ids: scan.member_ids, plans: (rows.open_plans ?? []).map(driverPlanOf) }) : null,
    scan && teamId ? part<Awaited<ReturnType<typeof readPeopleContext>>>("members' profiles", { part: "people", memberships: scan.memberships }) : null,
  ]);
  for (const got of [org, signals, activityContext, ...goalReads]) gaps.cut.push(...(got?.cut ?? []));

  if (org?.clock_unknown.length) gaps.unread.push({ section: ROLE_CLOCKS, reason: `a list it is computed from was cut, so these roles can't be called idle or not: ${org.clock_unknown.map((h) => `@${h}`).join(", ")}` });

  if (unplaced && "unread" in unplaced) gaps.unread.push({ section: "work no goal carries", reason: unplaced.unread });

  const { projects, open_plans: plans } = rows;
  const tasks = rows.work?.tasks;
  const whole = scan && projects && plans && tasks && commits.recent ? { scan, projects, plans, tasks, commits: commits.recent } : null;
  const activity = whole && activityContext ? activityOf(now, { ...whole, context: activityContext }) : null;
  if (!activity) gaps.unread.push({ section: "activity and coverage", reason: "a section they are computed from was not read" });
  const people = !teamId ? { window_days: ANALYSIS_WINDOW_MS / 86_400_000, members: [], truncated: { decisions: false, calls: false } }
    : whole && peopleContext && decisions && calls ? peopleEvidenceOf(userId, now, { ...whole, context: peopleContext, decisions, calls }) : null;
  if (!people) gaps.unread.push({ section: "people", reason: "a section it is computed from was not read" });

  // The stated goals' model read is the slowest step: it runs beside the reads of session use.
  const running = longRunning?.rows ?? [];
  const [evidence, goals] = await Promise.all([
    mapLimit(running, 6, (r: any) => part<SessionEvidence>(`use and work share of ${r.short_id ?? "a session"}`, { part: "evidence", session: r.id, started_at: r.started_at, projects: handoff.projects })),
    readStatedGoals(joinGoalReads(goalReads.filter((g): g is NonNullable<typeof g> => !!g)), running, label, ask),
  ]);
  evidence.forEach((e, i) => { if (e?.commits_cut !== undefined) gaps.cut.push({ section: `commits of ${running[i].short_id ?? "a session"}`, read: e.commits_cut }); });

  const { handoff: _handoff, truncated, ...workRest } = work;
  const { cut: _orgCut, clock_unknown: _unknown, sessions, ...orgRest } = org ?? EMPTY_ORG;
  return {
    workspace: teamId ? { kind: "team" as const, id: String(teamId), name: label } : { kind: "user" as const, id: String(userId), name: label },
    // First, so a reader of the JSON meets what is missing before the lists it is missing from.
    unread: gaps.unread,
    cut: gaps.cut,
    window_days: ANALYSIS_WINDOW_MS / 86_400_000,
    caps: ANALYSIS_CAPS,
    ...workRest,
    // A list at its cap is a floor, not a count; the analyzer reports it as
    // "could not verify" rather than as the total.
    truncated: { ...truncated, insights: signals?.insights_truncated ?? false, templates: signals?.templates_truncated ?? false },
    ...orgRest,
    sessions: { ...sessions, long_running: longRunning ? { ...longRunning, rows: withSessionEvidence(running, evidence, handoff.projects) } : { min_age_days: LONG_RUNNING_MIN_AGE_MS / 86_400_000, old_enough: 0, listed: 0, rows: [] } },
    insights: signals?.insights ?? { total: 0, themes: [], outcomes: {}, headlines: [] },
    channels: signals?.channels ?? [],
    // What people said (calls and chat), read for the reviewer's eye.
    said: { ...(signals?.said ?? { calls: [], chat: [], truncated: false }), goals },
    // The roles that can be hired from a template, one line each.
    templates: signals?.templates ?? [],
    decisions_open_by_category: signals?.decisions_open_by_category ?? {},
    // Ground in what is happening (S9): where code lands, who is in it, and
    // which records the evidence says are done; then who answers for it (I1, I2).
    ...(activity ? { activity: withLanding(activity.activity, searchLanding(commits, landingRecordsOf(activity.activity))), coverage: withUnplaced(activity.coverage, unplaced) } : {}),
    // What each person did (org-people.md P5).
    ...(people ? { people } : {}),
    generated_at: now,
  };
}
const ROLE_CLOCKS = "when each role's scope last moved";
type LongRunning = Awaited<ReturnType<typeof longRunningSessions>>;
/** The org slice when it was not read: `unread` names it. */
const EMPTY_ORG: AnalysisOrg = { members: [], labels: [], git_roots: [], sessions: { total: 0, truncated: false, unfiled: 0, loose: { count: 0, rows: [] }, titles_by_path: {} }, cut: [], clock_unknown: [], org: { roles: [], anchors: [], projects_without_role: [], whole_workspace_roles: 0 } };

/** The inputs of one small workspace, read in this process: tests and server
 *  side callers. `ask` is the stated goals' model read (goalModelAsk on the
 *  workspace's gate by default). */
export async function computeAnalysisInputs(ctx: Ctx, userId: Id<"users">, teamId: Id<"teams"> | undefined, now: number, ask: AskModel = goalModelAsk({ ctx, scope: { workspace: workspaceScopeOf(userId, teamId) } })) {
  // The pages and parts below trust their caller, as they do under the action (inputCaller).
  if (teamId) await requireTeamMembership(ctx, userId, teamId);
  return gatherInputs({
    page: pagesInProcess(ctx, { userId, teamId }),
    part: (wanted) => inputPartOf(ctx, userId, teamId, now, wanted),
    unplaced: () => readUnplaced(ctx, userId, teamId, now),
  }, userId, teamId, await workspaceLabelOf(ctx, userId, teamId), now, ask);
}

/** The caller of the inputs, checked once: the parts and pages below are internal and take the id this returns. */
export const inputCaller = internalQuery({
  args: { api_token: v.optional(v.string()), team_id: v.optional(v.id("teams")) },
  handler: async (ctx, args): Promise<{ user_id: Id<"users">; label: string } | null> => {
    const userId = await requireWorkspaceCaller(ctx, args.api_token, args.team_id);
    return userId ? { user_id: userId, label: await workspaceLabelOf(ctx, userId, args.team_id) } : null;
  },
});

/** One part in a query of its own. */
export const inputPart = internalQuery({
  args: { user_id: v.id("users"), team_id: v.optional(v.id("teams")), now: v.number(), ask: v.any() },
  handler: async (ctx, args): Promise<any> => inputPartOf(ctx, args.user_id, args.team_id, args.now, args.ask as InputPart),
});

export const analysisInputs = action({
  args: { api_token: v.optional(v.string()), team_id: v.optional(v.id("teams")) },
  handler: async (ctx, args): Promise<any> => {
    const caller: { user_id: Id<"users">; label: string } | null = await ctx.runQuery((internal as any).orgInit.inputCaller, args);
    if (!caller) return null;
    const now = Date.now();
    const who = { user_id: caller.user_id, team_id: args.team_id };
    const gate: VendorGate = { ctx, scope: { workspace: workspaceScopeOf(caller.user_id, args.team_id), apiToken: args.api_token } };
    return gatherInputs({
      page: (read: InputRead, cursor: string | null): Promise<InputPage> => ctx.runQuery((internal as any).orgInputPages.page, { ...who, read, cursor }),
      part: (ask) => ctx.runQuery((internal as any).orgInit.inputPart, { ...who, now, ask }),
      unplaced: () => ctx.runQuery((internal as any).orgUnplaced.internalPart, { ...who, now }),
    }, caller.user_id, args.team_id, caller.label, now, goalModelAsk(gate));
  },
});

// ── Apply (O2) ────────────────────────────────────────────────────────────────

export type Boundary = { team_id?: Id<"teams">; scope_user_id?: Id<"users"> };
export type ApplyResult =
  | { status: "applied"; note: string; role?: { id: string; short_id: string; handle: string } }
  | { status: "skipped"; note: string }
  | { status: "unanswered" }
  | { status: "error"; error: string };

/** The role a change names: by handle, short id or id; else by a handle it
 *  had before a rename, so a change written before the rename still lands.
 *  A role that holds the handle now always wins over one that held it. */
export function roleByRef(roles: readonly any[], ref: string): any | undefined {
  const trimmed = ref.trim(), handle = trimmed.replace(/^@/, "").toLowerCase();
  return roles.find((r) => r.handle === handle || r.short_id === trimmed || String(r._id) === trimmed)
    ?? roles.find((r) => (r.previous_handles ?? []).includes(handle));
}

async function resolveReportsTo(ctx: Ctx, userId: Id<"users">, boundary: Boundary, ref: string | undefined) {
  const trimmed = (ref ?? "").trim();
  if (!trimmed || trimmed.toLowerCase() === "me") return { kind: "user" as const, user_id: userId };
  const role = roleByRef(await rolesInBoundary(ctx, boundary), trimmed);
  if (role) return { kind: "role" as const, role_id: role._id as Id<"org_roles"> };
  const person = await memberByRef(ctx, userId, boundary, trimmed);
  if (person) return { kind: "user" as const, user_id: person._id as Id<"users"> };
  throw new Error(`reports_to "${trimmed}" is neither a role nor a member of this workspace`);
}

/** A person inside the boundary: by id, name or email, else by the handle
 *  the roster shows them under (@ashot), read the way chat mentions read it. */
export async function memberByRef(ctx: Ctx, userId: Id<"users">, boundary: Boundary, ref: string): Promise<any | null> {
  const trimmed = ref.trim();
  const candidates: any[] = (boundary.team_id
    ? await Promise.all((await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", boundary.team_id)).collect()).map((m: any) => ctx.db.get(m.user_id)))
    : [await ctx.db.get(userId)]).filter(Boolean);
  const lc = trimmed.toLowerCase();
  return candidates.find((u) => String(u._id) === trimmed || (u.name ?? "").toLowerCase() === lc || (u.email ?? "").toLowerCase() === lc) ?? matchHandle(candidates, trimmed);
}

async function resolveProposalScope(ctx: Ctx, boundary: Boundary, scope: OrgRoleProposal["scope"]) {
  const project_ids: Id<"projects">[] = [];
  const plan_ids: Id<"plans">[] = [];
  for (const ref of scope?.projects ?? []) { const r = await resolveScopeRef(ctx, boundary, `project:${ref}`); if (r.kind === "project") project_ids.push(r.id); }
  for (const ref of scope?.plans ?? []) { const r = await resolveScopeRef(ctx, boundary, `plan:${ref}`); if (r.kind === "plan") plan_ids.push(r.id); }
  return { project_ids, plan_ids };
}

// Taking over a scope takes over its sessions (org-roles-run-work.md R1). The
// sessions in the role's scope that report to its host and to no role are
// filed under the role through the one reparent core, in the same apply that
// gave the role the scope. `dry` counts without writing, for the note a
// person reads before accepting; `leave` is their one edit on the row. Which
// sessions move is the one ownership rule (org-staffing.md S26, org.ts
// sessionsOwnedBy): the ones the role now owns, from the person or from a
// wider role, so a lead that gains an area takes it from the head of people.
// A role that looks after the whole workspace takes over nothing: it would
// empty a person's inbox into one seat, which is not what gaining a scope
// means.
//
// A session that is done or killed has nothing left for a role to look after:
// it stays where the person left it.
const TAKEOVER_NOTE = "It looks after the area you work in. It reads what you need first and decides what reaches a person.";

const takeable = <T extends { session: { state: string }; raw: any }>(rows: T[]) => rows.filter(({ session, raw }) => session.state !== "done" && !raw.inbox_killed_at);

export async function takeOverSessions(ctx: Ctx, userId: Id<"users">, roleId: Id<"org_roles">, opts: { leave?: boolean; dry?: boolean } = {}): Promise<RehomeResult | null> {
  if (opts.leave) return null;
  const plan = await takeoverCandidates(ctx, userId, roleId);
  return plan ? moveTakenOver(ctx, userId, plan, { dry: opts.dry }) : null;
}

/** The role, its scope and the sessions a takeover would move; reads only. */
export async function takeoverCandidates(ctx: Ctx, userId: Id<"users">, roleId: Id<"org_roles">) {
  const role = await ctx.db.get(roleId);
  if (!role || role.status === "retired" || isScopeless(role.scope)) return null;
  const resolved = await resolveScope(ctx, userId, { role_id: String(role._id) });
  if (!resolved) return null;
  const roles = await rolesInBoundary(ctx, role);
  const candidates: Array<{ raw: any }> = await sessionsOwnedBy(ctx, role, roles, takeable(await sessionsInScope(ctx, resolved, Date.now())));
  return { role, roles, resolved, candidates };
}

export async function moveTakenOver(ctx: Ctx, userId: Id<"users">, plan: NonNullable<Awaited<ReturnType<typeof takeoverCandidates>>>, opts: { dry?: boolean } = {}): Promise<RehomeResult> {
  const { role, roles, resolved, candidates } = plan;
  const took = await performRehomeSessions(ctx, userId, role, candidates, { dry: opts.dry, note: TAKEOVER_NOTE, by_rule: true });
  // The open tasks in the area that the wider role held move with it, by the
  // same rule (tasksOwnedBy), each with a history row.
  if (!opts.dry) for (const { task, from } of await tasksOwnedBy(ctx, role, roles, resolved.tasks)) await handTask(ctx, task, String(role._id), userId, from.name);
  return took;
}

/**
 * The takeover a person's write (a scope gained, a role created or adopted)
 * sets off. Finding the sessions reads every recent session of the workspace
 * and their messages: inside the person's own mutation that read set changes
 * with every message the team writes, so on a busy workspace the write could
 * never commit (op-88 on 2026-10-23: every retry for two hours ended in a
 * write conflict, and the approval never landed). On the backend it runs just
 * after, on its own (orgTakeover.ts): the search in a query, the move in a
 * small mutation. Null then: the sessions move moments later, recorded in the
 * org log by the move itself. The test harness has no runMutation and runs
 * it inline.
 */
export async function takeOverSessionsSoon(ctx: Ctx, userId: Id<"users">, roleId: Id<"org_roles">, opts: { leave?: boolean } = {}): Promise<RehomeResult | null> {
  if (opts.leave) return null;
  const scheduler = (ctx as any).scheduler;
  if (!(ctx as any).runMutation || !scheduler) return takeOverSessions(ctx, userId, roleId, opts);
  await scheduler.runAfter(0, internal.orgTakeover.run, { user_id: userId, role_id: roleId });
  return null;
}

// A bare ref in a change ("pr-1", "pl-7", a project title) in the form the
// scope resolver takes.
const toRef = (s: string) => (/^(project|plan):/.test(s) ? s : /^pl-\d+$/.test(s) ? `plan:${s}` : `project:${s}`);

// The count a person reads BEFORE accepting a role, scope or adopt change. A
// proposed role has no row yet, so this reads a scope and a host rather than a
// role: the live role's scope plus what the change adds, or the proposed
// scope alone with the person applying as the host (performCreateRole's
// default). Always dry.
export async function previewTakeover(ctx: Ctx, userId: Id<"users">, boundary: Boundary, p: { handle?: string; add?: string[]; seat?: string }, shared: { scan?: OrgScanResult; roles?: any[] } = {}): Promise<RehomeResult | null> {
  const handle = (p.handle ?? "").replace(/^@/, "").toLowerCase();
  const live = handle ? roleByRef(shared.roles ?? await rolesInBoundary(ctx, boundary), p.handle!) : undefined;
  const scope = { project_ids: [...(live?.scope?.project_ids ?? [])], plan_ids: [...(live?.scope?.plan_ids ?? [])] };
  for (const raw of p.add ?? []) {
    const ref = await resolveScopeRef(ctx, boundary, toRef(raw)).catch(() => null);
    if (ref?.kind === "project") scope.project_ids.push(ref.id);
    else if (ref?.kind === "plan") scope.plan_ids.push(ref.id);
  }
  if (isScopeless(scope)) return null;
  const resolved = await resolveScope(ctx, userId, { scope, team_id: boundary.team_id });
  if (!resolved) return null;
  // The session the role will be seated on (R2) is its standing session by
  // the time the takeover runs, so it is not one of the sessions that move.
  const seat = p.seat?.trim();
  const inScope = takeable(await sessionsInScope(ctx, resolved, Date.now(), shared.scan)).filter(({ raw }) => !seat || ![raw.short_id, String(raw._id), raw.session_id].includes(seat));
  // The rule reads the boundary as the change would leave it: the live role
  // with its wider scope, or the proposed one beside the roles that stand.
  const subject = live ? { ...live, scope } : { _id: "proposed", status: "active", scope, host_user_id: userId, team_id: boundary.team_id };
  const roles = (shared.roles ?? await rolesInBoundary(ctx, boundary)).filter((r) => !live || String(r._id) !== String(live._id));
  const candidates = await sessionsOwnedBy(ctx, subject, [...roles, subject], inScope);
  // A live role's own sessions are already its; sessionsOwnedBy drops them,
  // so only sessions that would newly move are counted.
  return performRehomeSessions(ctx, userId, subject, candidates, { dry: true, by_rule: true });
}

// One page asks for every row it shows in ONE call (a proposal's role, scope
// and adopt rows; the one pending edit of Settings or the lead chip), and the
// answers come back in the order asked. The org scan and the boundary's roles
// are read once for all of them: a query per row would each scan the
// workspace's sessions again, live, on every session heartbeat.
export const TAKEOVER_PREVIEW_CAP = 40;
export type TakeoverPreview = { sessions: string[]; kept_in_front: string[]; over_cap: number; phrase: string };

export async function previewTakeovers(ctx: Ctx, userId: Id<"users">, boundary: Boundary, items: Array<{ handle?: string; add?: string[]; seat?: string }>): Promise<Array<TakeoverPreview | null>> {
  const asked = items.slice(0, TAKEOVER_PREVIEW_CAP);
  if (!asked.length) return [];
  const shared = { scan: await collectOrgSessions(ctx, userId, boundary.team_id, Date.now()), roles: await rolesInBoundary(ctx, boundary) };
  const out: Array<TakeoverPreview | null> = [];
  for (const item of asked) {
    const r = await previewTakeover(ctx, userId, boundary, item, shared);
    out.push(r ? { sessions: r.sessions, kept_in_front: r.kept_in_front, over_cap: r.over_cap, phrase: takeoverPhrase((item.handle ?? "").replace(/^@/, "").toLowerCase(), r, false) } : null);
  }
  return out;
}

export const takeoverPreview = query({
  args: {
    api_token: v.optional(v.string()),
    team_id: v.optional(v.id("teams")),
    items: v.array(v.object({ handle: v.optional(v.string()), add: v.optional(v.array(v.string())), seat: v.optional(v.string()) })),
  },
  handler: async (ctx, args): Promise<Array<TakeoverPreview | null>> => {
    const userId = await requireWorkspaceCaller(ctx, args.api_token, args.team_id);
    if (!userId) return [];
    return previewTakeovers(ctx, userId, { team_id: args.team_id, scope_user_id: args.team_id ? undefined : userId }, args.items);
  },
});

// One writer for the sentence (contracts/orgProposal.takeoverPhrase), so the
// note before accept, the note after apply and every page say the same thing.
export { takeoverPhrase };

export async function applyRole(ctx: Ctx, userId: Id<"users">, boundary: Boundary, p: OrgRoleProposal, note: string | undefined, opts: { provision: boolean; human_decision: string; awaiting_adopt?: string }): Promise<ApplyResult> {
  const handle = p.handle.trim().toLowerCase();
  const charter = [p.charter?.trim(), note ? `Changes asked for by the person who approved this role:\n${note}` : undefined].filter(Boolean).join("\n\n") || undefined;
  // A live role with this handle is never adopted: it may be one the person
  // made by hand with its own scope and charter, and the proposal would be
  // silently discarded. The mutation is atomic, so a crash between create and
  // the applied_at stamp cannot leave a half-applied role behind; the only way
  // to get here is a real clash, and the person picks another handle or skips.
  const taken = (await rolesInBoundary(ctx, boundary)).find((r) => r.handle === handle);
  if (taken) return { status: "error", error: `@${handle} is already ${taken.short_id} (${taken.name}); answer with changes to pick another handle, or skip` };
  const scope = await resolveProposalScope(ctx, boundary, p.scope);
  // A role that names its session keeps the session's reporting line: with no
  // reports_to, the parent is the person who runs the session, not whoever
  // accepts the proposal (org-roles-run-work.md R2; the card promises naming
  // changes nothing about how it works).
  const reports_to = p.seat && !p.reports_to?.trim() ? await seatOwnerOf(ctx, userId, p.seat.existing) : await resolveReportsTo(ctx, userId, boundary, p.reports_to);
  const role = await performCreateRole(ctx, userId, { name: p.name, handle, team_id: boundary.team_id, scope, reports_to, charter, tenure: p.tenure, avatar: p.avatar, host_user_id: p.seat ? await seatRunnerOf(ctx, userId, p.seat.existing) : undefined });
  // The switch the person approved on the card, when it differs from the hire default.
  if (p.trust && p.trust !== role.trust) await performSetTrust(ctx, userId, { role_id: String(role._id), trust: p.trust, human_decision: opts.human_decision });
  if (p.caps) await performSetCaps(ctx, userId, { role_id: String(role._id), hands: p.caps.hands_per_day, wakes: p.caps.wakes_per_day, tokens: p.caps.tokens_per_day, cards: p.caps.cards, human_decision: opts.human_decision });
  // The line it runs (line-profile.md LP7): a template that owns a project's
  // line names its workflow, and the person's answer to this proposal sets it.
  if (p.line) await performSetLine(ctx, userId, { role_id: String(role._id), slug: p.line, human_decision: opts.human_decision });
  // A role that names its session (org-roles-run-work.md R2) is seated on it
  // in this same apply, whatever `provision` says: the session IS the role, so
  // a role row without it would be a name for nothing. A session that cannot
  // be seated throws, the mutation rolls back, and the change lands as failed
  // with the reason, never as a role with a fresh session nobody asked for.
  let provisioned = false;
  let seated: string | undefined;
  if (p.seat) {
    seated = await seatExistingSession(ctx, userId, role, p.seat.existing);
  } else if (opts.provision && !opts.awaiting_adopt) {
    const firstProject = role.scope?.project_ids?.[0] ? await ctx.db.get(role.scope.project_ids[0]) : null;
    await performProvisionRole(ctx, userId, { role_id: String(role._id), project_path: firstProject?.project_path ?? undefined });
    provisioned = true;
  }
  // After the seat exists, so the seated session is never a candidate (R1).
  // A role whose seat is an adopt later in this proposal has none yet: the
  // session to adopt would be filed as its hand and the adopt would refuse
  // it, so the takeover waits for applyAdopt, which runs it.
  const tookOver = opts.awaiting_adopt ? "" : takeoverPhrase(role.handle, await takeOverSessionsSoon(ctx, userId, role._id, { leave: p.leave_sessions }), true);
  return {
    status: "applied",
    note: `created @${role.handle} (${role.short_id})${seated ? `; ${seated} is its standing session, with its history and its helper sessions as they were` : provisioned ? ", standing session provisioned" : opts.awaiting_adopt ? `; its standing session is the adopt of ${opts.awaiting_adopt} in this proposal (skip that and provision from the role's page)` : ""}${tookOver ? `; ${tookOver}` : ""}`,
    role: { id: String(role._id), short_id: role.short_id, handle: role.handle },
  };
}

export async function applyProjects(ctx: Ctx, userId: Id<"users">, boundary: Boundary, changes: OrgProjectChange[], note: string | undefined): Promise<ApplyResult> {
  const key = workspaceKey(boundary.team_id ? { type: "team", teamId: boundary.team_id } : { type: "personal", userId });
  const now = Date.now();
  const done: string[] = [];
  const findProject = async (ref: string) => {
    const r = await resolveScopeRef(ctx, boundary, `project:${ref}`);
    return r.kind === "project" ? await ctx.db.get(r.id) : null;
  };
  for (const c of changes) {
    await withOrgChange(ctx, userId, { kind: "projects", door: "proposal", gesture: "accept_change" }, async () => {
      if (c.op === "create") {
        // Idempotent by title: a re-run after a crash must not mint a twin.
        let existing: any = null;
        try { existing = await findProject(c.title); } catch { existing = null; }
        if (existing && existing.title.toLowerCase() === c.title.toLowerCase()) { done.push(`project "${c.title}" already exists`); return; }
        const id = await ctx.db.insert("projects", {
          user_id: userId,
          team_id: boundary.team_id,
          workspace: key,
          short_id: await mintProjectShortId(ctx, now),
          title: c.title.trim(),
          description: [c.description?.trim(), note].filter(Boolean).join("\n\n") || undefined,
          status: "active",
          project_path: c.project_path,
          created_at: now,
          updated_at: now,
        });
        const project = await ctx.db.get(id);
        await noteOrgChange(ctx, userId, whereOfRecord(project), { kind: "projects", subject: recordSubject("project", project), before: { status: null }, after: { status: "active", projects: [{ op: "create", project_id: String(id), title: project.title }] } });
        done.push(`created project "${c.title}"`);
      } else {
        const from = await findProject(c.from);
        const into = await findProject(c.into);
        if (!from || !into) throw new Error(`merge: project "${!from ? c.from : c.into}" not found in this workspace`);
        if (String(from._id) === String(into._id)) return;
        let moved = 0;
        const rows_moved: Array<{ table: "tasks" | "plans" | "docs"; id: string }> = [];
        for (const table of ["tasks", "plans", "docs"] as const) {
          const rows: any[] = await ctx.db.query(table).withIndex("by_project_id", (q: any) => q.eq("project_id", from._id)).collect();
          for (const row of rows) { if (row.workspace !== key) continue; await ctx.db.patch(row._id, { project_id: into._id, updated_at: now }); rows_moved.push({ table, id: String(row._id) }); moved++; }
        }
        await ctx.db.patch(from._id, { status: "done", description: `${from.description ?? ""}\n\nMerged into ${into.title} by cast org apply.`.trim(), updated_at: now });
        await noteOrgChange(ctx, userId, whereOfRecord(from), { kind: "projects", subject: recordSubject("project", from), before: { status: from.status }, after: { status: "done", projects: [{ op: "merge", from_id: String(from._id), into_id: String(into._id) }] }, effects: { rows_moved } });
        done.push(`merged "${from.title}" into "${into.title}" (${moved} rows moved)`);
      }
    });
  }
  return { status: "applied", note: done.join("; ") || "nothing to change" };
}

export async function applyMove(ctx: Ctx, userId: Id<"users">, boundary: Boundary, p: { handle: string; reports_to?: string; scope_add?: string[]; scope_remove?: string[]; leave_sessions?: boolean }, humanDecision: string): Promise<ApplyResult> {
  const handle = p.handle.replace(/^@/, "").toLowerCase();
  const role = roleByRef(await rolesInBoundary(ctx, boundary), p.handle);
  if (!role) throw new Error(`No live role @${handle} in this workspace`);
  const did: string[] = [];
  if (p.scope_add?.length || p.scope_remove?.length) {
    // Gained scope takes over the sessions in it (R1), inside the role update
    // every scope gain goes through; a role that only lost scope takes nothing.
    const updated = await performSetRoleScope(ctx, userId, { role_id: String(role._id), add: (p.scope_add ?? []).map(toRef), remove: (p.scope_remove ?? []).map(toRef), human_decision: humanDecision, leave_sessions: p.leave_sessions });
    did.push(`scope ${[...(p.scope_add ?? []).map((s) => `+${s}`), ...(p.scope_remove ?? []).map((s) => `-${s}`)].join(" ")}`);
    if (updated.took_over?.phrase) did.push(updated.took_over.phrase);
  }
  if (p.reports_to) {
    await performReparentRole(ctx, userId, { role_id: String(role._id), reports_to: await resolveReportsTo(ctx, userId, boundary, p.reports_to) });
    did.push(`now reports to ${p.reports_to}`);
  }
  return { status: "applied", note: `@${role.handle}: ${did.join("; ") || "nothing to change"}`, role: { id: String(role._id), short_id: role.short_id, handle: role.handle } };
}

export async function applyRetire(ctx: Ctx, userId: Id<"users">, boundary: Boundary, handleRef: string): Promise<ApplyResult> {
  const handle = handleRef.replace(/^@/, "").toLowerCase();
  const role = roleByRef(await rolesInBoundary(ctx, boundary), handleRef);
  // No live role by that handle: a mistyped handle must not read as a green
  // applied row while the role it meant stays. Failed stays decidable.
  if (!role) return { status: "error", error: `No live role @${handle} in this workspace: it is already retired, or the handle is wrong; edit the handle or skip` };
  const r = await performRetireRole(ctx, userId, { role_id: String(role._id) });
  return { status: "applied", note: `retired @${role.handle} (${r.cleared} sessions back under their owners${r.still_releasing ? " so far, the rest are following" : ""}, ${r.rehomed} roles re-homed)` };
}

// ── The staffing changes (org-staffing.md S4) ────────────────────────────────
// Six more change kinds, each a thin call into the role writers with the
// person's decision as the human authority. `applyOrgChange` is the one
// dispatcher the proposal mutations use for every kind, old and new.

export type ApplyOpts = {
  provision: boolean;
  human_decision: string;
  /** The session an adopt change of the SAME proposal will seat as this
   *  role's standing session. The role is then created without one: a fresh
   *  session here would make the later adopt a no-op and leave the workspace
   *  with two root agents while the note claimed the anchor was adopted. */
  awaiting_adopt?: string;
  /** The accepted change row's evidence. A goal change persists it as the
   *  goal's sources, in a log row of their own, whether or not the change
   *  moved anything else (initiatives-projects-role-page.md I5 "Proposals"). */
  evidence?: OrgEvidenceLink[];
};

async function liveRole(ctx: Ctx, boundary: Boundary, handleRef: string) {
  const handle = handleRef.replace(/^@/, "").toLowerCase();
  const role = roleByRef(await rolesInBoundary(ctx, boundary), handleRef);
  if (!role) throw new Error(`No live role @${handle} in this workspace`);
  return role;
}
const roleRef = (role: any) => ({ id: String(role._id), short_id: role.short_id, handle: role.handle });

export async function applyScope(ctx: Ctx, userId: Id<"users">, boundary: Boundary, p: OrgScopeChange, opts: ApplyOpts): Promise<ApplyResult> {
  return applyMove(ctx, userId, boundary, { handle: p.handle, scope_add: p.add, scope_remove: p.remove, leave_sessions: p.leave_sessions }, opts.human_decision);
}

// A role's charter edited in place (S7): the passages the change names are
// substituted in the charter as it stands (applyCharterEdits, which refuses
// a passage that is missing or ambiguous and a result over the cap) and the
// text lands through the role's own update, a human only write the
// person's accept authorises.
export async function applyCharterEdit(ctx: Ctx, userId: Id<"users">, boundary: Boundary, p: OrgCharterEditChange, opts: ApplyOpts): Promise<ApplyResult> {
  const role = await liveRole(ctx, boundary, p.handle);
  const current = await roleCharterOf(ctx, role);
  const edited = applyCharterEdits(current, p.edits);
  if (edited.error !== undefined) return { status: "error", error: `@${role.handle}'s charter: ${edited.error}` };
  const charter = edited.charter;
  if (charter === current) return { status: "applied", note: `@${role.handle}: charter unchanged`, role: roleRef(role) };
  await performUpdateRole(ctx, userId, { role_id: String(role._id), charter, human_decision: opts.human_decision });
  const did = p.edits.map((e) => (e.op === "replace" ? "a passage rewritten" : e.op === "add" ? "a line added" : "a passage cut"));
  return { status: "applied", note: `@${role.handle}: charter ${did.join(", ")} (${charter.length} characters)`, role: roleRef(role) };
}

// A role's own settings (role_edit), each through the setter its own
// command uses, so a rename, the switches, the line and a pause keep their
// history and their side effects whichever door made them.
export async function applyRoleEdit(ctx: Ctx, userId: Id<"users">, boundary: Boundary, p: OrgRoleEditChange, opts: ApplyOpts): Promise<ApplyResult> {
  const role = await liveRole(ctx, boundary, p.handle);
  const role_id = String(role._id), human_decision = opts.human_decision;
  if ([p.name, p.new_handle, p.given_name, p.avatar, p.tenure].some((x) => x !== undefined)) {
    await performUpdateRole(ctx, userId, { role_id, name: p.name, handle: p.new_handle?.replace(/^@/, "").toLowerCase(), given_name: p.given_name, avatar: p.avatar, tenure: p.tenure as any, human_decision });
  }
  if (p.line !== undefined) await performSetLine(ctx, userId, { role_id, slug: p.line, human_decision });
  if (p.hires_freely !== undefined) await performSetHiresFreely(ctx, userId, { role_id, on: p.hires_freely, human_decision });
  if (p.keeps_reports_inside !== undefined) await performSetKeepsReportsInside(ctx, userId, { role_id, on: p.keeps_reports_inside, human_decision });
  if (p.paused !== undefined) await (p.paused ? performPauseRole : performResumeRole)(ctx, userId, { role_id });
  const now = await ctx.db.get(role._id);
  return { status: "applied", note: `@${role.handle}: ${describeOrgChange(p).replace(/^edit @\S+: /, "")}`, role: roleRef(now ?? role) };
}

export async function applyBudget(ctx: Ctx, userId: Id<"users">, boundary: Boundary, p: OrgBudgetChange, opts: ApplyOpts): Promise<ApplyResult> {
  const role = await liveRole(ctx, boundary, p.handle);
  const before = capsFor(role);
  const updated = await performSetCaps(ctx, userId, { role_id: String(role._id), hands: p.caps.hands_per_day, wakes: p.caps.wakes_per_day, tokens: p.caps.tokens_per_day, human_decision: opts.human_decision });
  const limit = (n: number | undefined) => (n === undefined ? "no limit" : `${n}/day`);
  const moved = DAILY_CAP_KEYS.filter((k) => before[k] !== updated.caps[k]).map((k) => `${k.replace("_per_day", "")} ${limit(before[k])} → ${limit(updated.caps[k])}`);
  return { status: "applied", note: `@${role.handle}: ${moved.join(", ") || "caps unchanged"}`, role: roleRef(role) };
}

export async function applyTrust(ctx: Ctx, userId: Id<"users">, boundary: Boundary, p: OrgTrustChange, opts: ApplyOpts): Promise<ApplyResult> {
  const role = await liveRole(ctx, boundary, p.handle);
  const r = await performSetTrust(ctx, userId, { role_id: String(role._id), trust: p.trust, human_decision: opts.human_decision });
  return { status: "applied", note: `@${role.handle}: ${autonomyChangeWords(!!r.on)}`, role: roleRef(role) };
}

// Hiring from a template (docs/architecture/org-hire.md). Authority is the
// role's, written through the same human only writer as trust; a hire writes
// the instance row awaiting its host step and makes the role the project's
// lead when it has none (H3); an accepted upgrade waits on the row for the host.
export async function applyAuthority(ctx: Ctx, userId: Id<"users">, boundary: Boundary, p: OrgAuthorityChange, opts: ApplyOpts): Promise<ApplyResult> {
  const role = await liveRole(ctx, boundary, p.handle);
  const r = await performSetAuthority(ctx, userId, { role_id: String(role._id), authority: p.authority, human_decision: opts.human_decision });
  return { status: "applied", note: `@${role.handle} may ${authorityWords(r.authority)}`, role: roleRef(role) };
}
export async function applyHire(ctx: Ctx, userId: Id<"users">, boundary: Boundary, p: OrgHireChange, _opts: ApplyOpts): Promise<ApplyResult> {
  const role = await liveRole(ctx, boundary, p.handle);
  const ref = await resolveScopeRef(ctx, boundary, `project:${p.project}`);
  const project = ref.kind === "project" ? await ctx.db.get(ref.id) : null;
  if (!project) throw new Error(`No project "${p.project}" in this workspace`);
  if (!(role.scope?.project_ids ?? []).some((id: any) => String(id) === String(project._id))) throw new Error(`@${role.handle} does not look after ${project.title}; the role change of this hire names the project`);
  const row = await performUpsertInstance(ctx, userId, {
    instance_key: hiredRowKey(String(project._id), p.instance), instance: p.instance, template_id: p.template, version: p.version, digest: p.digest,
    project_id: project._id, role_id: role._id, phase: "awaiting_host", update_policy: p.update_policy ?? "manual", config: p.config ?? {},
  });
  // The hire is recorded on the role (org-staffing.md S21); its way back is the host step, so the row carries the instance and no snapshot of it.
  await noteOrgChange(ctx, userId, whereOfRole(role), { kind: "hire", subject: roleSubject(role), before: { instance: null }, after: { instance: { instance: p.instance, template_id: p.template, version: p.version, project_id: String(project._id) } }, labels: await labelsOf(ctx, [String(role._id), String(project._id)]) });
  const lead = project.owner_role_id ? null : await performSetProjectLead(ctx, userId, { project_id: project._id, role_id: String(role._id) });
  return { status: "applied", note: `hired @${role.handle} from ${p.template}@${p.version} as ${p.instance}${lead ? `; it leads ${project.title}` : ""}; run cast org template bind ${p.instance} in the checkout (row ${row._id})`, role: roleRef(role) };
}
export async function applyUpgrade(ctx: Ctx, userId: Id<"users">, boundary: Boundary, p: OrgUpgradeChange): Promise<ApplyResult> {
  const row = await performAcceptUpgrade(ctx, userId, { access: boundary.team_id ? `team:${boundary.team_id}` : `user:${boundary.scope_user_id}`, instance: p.instance, template_id: p.template, to: p.to, digest: p.digest });
  // Recorded on the instance's role, or its project when the row names none; the acceptance is withdrawn by undo until the host step runs it.
  const role = row.role_id ? await ctx.db.get(row.role_id) : null;
  const project = role ? null : await ctx.db.get(row.project_id);
  await noteOrgChange(ctx, userId, role ? whereOfRole(role) : whereOfRecord(project), { kind: "upgrade", subject: role ? roleSubject(role) : recordSubject("project", project), before: { upgrade: null }, after: { upgrade: { instance: p.instance, template_id: p.template, to: p.to } } });
  return { status: "applied", note: `instance ${p.instance} moves to ${p.template}@${p.to} on its next host step (cast org template bind ${p.instance} --to ${p.to}; row ${row._id})` };
}

// A routine is a recurring trigger on the role's standing session, through
// the same insert every `cast trigger add --every` uses. The first run is one
// cadence out: the person accepted a rhythm, not an immediate wake.
export async function applyRoutine(ctx: Ctx, userId: Id<"users">, boundary: Boundary, p: OrgRoutineChange, opts: ApplyOpts): Promise<ApplyResult> {
  const role = await liveRole(ctx, boundary, p.handle);
  const interval = orgEveryToMs(p.every);
  if (!interval) throw new Error(`"${p.every}" is not a cadence like 7d, 1d or 12h`);
  const standing = await standingConversationOf(ctx, role);
  if (!standing) throw new Error(`@${role.handle} has no standing session to run a routine on; provision the role first`);
  // A routine change that names the role's own check (org-staffing.md S38: a
  // cadence outside what the role may set itself) changes that check; it
  // never arms a second one beside it. The check's prompt stays the product's.
  const check = p.title.trim() === roleRoutineFor(role).title ? await roleCheckOf(ctx, role) : null;
  if (check) {
    if (roleWakeOf(check).every_ms === interval) return { status: "applied", note: `@${role.handle}: its check already runs every ${p.every}`, role: roleRef(role) };
    await applyRoutineTune(ctx, userId, role, check, { every_ms: interval, why: "a person accepted this as a routine change" }, { door: "proposal", gesture: "accept_change" });
    return { status: "applied", note: `@${role.handle}: its check now runs every ${p.every} (${check.short_id ?? "its trigger"})`, role: roleRef(role) };
  }
  const now = Date.now();
  const created = await insertTask(ctx as any, standing.user_id, {
    title: p.title.trim(),
    prompt: p.prompt,
    target_conversation_id: String(standing._id),
    originating_conversation_id: String(standing._id),
    project_path: standing.project_path ?? undefined,
    agent_type: standing.agent_type === "claude_code" ? "claude" : standing.agent_type ?? undefined,
    schedule_type: "recurring",
    interval_ms: interval,
    run_at: now + interval,
  });
  await noteOrgChange(ctx, userId, whereOfRole(role), { kind: "routine", subject: roleSubject(role), before: { routine: null }, after: { routine: { agent_task_id: String(created.id), title: p.title.trim(), every: p.every } }, effects: { routines_started: [{ agent_task_id: String(created.id), title: p.title.trim() }] } });
  return { status: "applied", note: `@${role.handle}: routine "${p.title.trim()}" every ${p.every} (${created.short_id})`, role: roleRef(role) };
}

// The charter fields on a project (org-staffing.md S7), through the one
// charter writer every project and plan update calls (lib/orgCharter).
export async function applyProjectMeta(ctx: Ctx, userId: Id<"users">, boundary: Boundary, p: OrgProjectMetaChange, _opts: ApplyOpts): Promise<ApplyResult> {
  const ref = await resolveScopeRef(ctx, boundary, `project:${p.project}`);
  const project = ref.kind === "project" ? await ctx.db.get(ref.id) : null;
  if (!project) throw new Error(`No project "${p.project}" in this workspace`);
  const { project: _ref, kind: _kind, ...fields } = p;
  // A proposal adds to a charter's lists, never replaces them: a reviewer
  // that read one new risk writes that risk, and what the person wrote
  // stays. The words, the priority and the owner are single values and move.
  const held = (k: "success_metrics" | "non_goals" | "risks"): string[] => (project[k] ?? []).map((x: string) => x.trim()).filter(Boolean);
  for (const k of ["success_metrics", "non_goals", "risks"] as const) {
    if (fields[k] === undefined) continue;
    const have = held(k);
    const seen = new Set(have.map((x) => x.toLowerCase()));
    fields[k] = [...have, ...fields[k]!.map((x) => x.trim()).filter((x) => x && !seen.has(x.toLowerCase()) && seen.add(x.toLowerCase()))];
  }
  const patch = await charterPatch(ctx, project, fields, "projects");
  await ctx.db.patch(project._id, { ...patch, updated_at: Date.now() });
  await noteOrgChange(ctx, userId, whereOfRecord(project), { kind: "project_meta", subject: recordSubject("project", project), ...movedFields(Object.fromEntries(Object.keys(patch).map((k) => [k, project[k] ?? null])), patch), labels: await labelsOf(ctx, [project.owner_role_id, patch.owner_role_id]) });
  const did = Object.keys(patch).map((k) => (k === "owner_role_id" ? `owner ${p.owner}` : k === "priority" ? String(patch.priority ?? "no priority") : k === "success_metrics" || k === "non_goals" || k === "risks" ? `${k.replace(/_/g, " ")} +${(patch[k] ?? []).length - held(k).length}` : k.replace(/_/g, " ")));
  return { status: "applied", note: `project "${project.title}": ${did.join(", ") || "nothing to change"}` };
}

// This session becomes the role's standing session (org-staffing.md S6):
// the provision path with adopt_conversation_id, which takes a short id, a
// row id or the native session id the CLI knows itself by.
export async function applyAdopt(ctx: Ctx, userId: Id<"users">, boundary: Boundary, p: OrgAdoptChange, _opts: ApplyOpts): Promise<ApplyResult> {
  const role = await liveRole(ctx, boundary, p.handle);
  try {
    const seated = await seatExistingSession(ctx, userId, role, p.conversation);
    const tookOver = takeoverPhrase(role.handle, await takeOverSessionsSoon(ctx, userId, role._id, { leave: p.leave_sessions }), true);
    return { status: "applied", note: `@${role.handle}: adopted ${seated} as its standing session${tookOver ? `; ${tookOver}` : ""}`, role: roleRef(role) };
  } catch (e: any) {
    if (e instanceof SeatTakenError) return { status: "error", error: e.message };
    throw e;
  }
}

class SeatTakenError extends Error {}
/** The person who runs a session named as a seat: its owner, else the user
 *  who started it. Throws when nothing answers to the ref, so a role is never
 *  created for a session nobody can find. A shared short id resolves to the
 *  caller's own first, as requireAdoptable seats it. */
async function seatOwnerOf(ctx: Ctx, userId: Id<"users">, ref: string): Promise<{ kind: "user"; user_id: Id<"users"> }> {
  const conv = await findConversationByAnyRefWhere(ctx, ref.trim(), async () => true, callerFirst(userId));
  if (!conv) throw new Error(`Session not found: ${ref.trim()}`);
  return { kind: "user", user_id: (conv.owner_user_id ?? conv.user_id) as Id<"users"> };
}
/** Who runs the session a role is named on: the role's host (R2). The
 *  runner, not an added owner: the standing session acts under the runner's
 *  token, and the host is who the role's own writes are checked against. */
async function seatRunnerOf(ctx: Ctx, userId: Id<"users">, ref: string): Promise<Id<"users">> {
  const conv = await findConversationByAnyRefWhere(ctx, ref.trim(), async () => true, callerFirst(userId));
  if (!conv) throw new Error(`Session not found: ${ref.trim()}`);
  return conv.user_id as Id<"users">;
}
/** The one seating of an existing session on a role, for an adopt change and
 *  for a role change that names its session. Answers the seated session's
 *  short id. Provision is idempotent per role: a role that already has a
 *  standing session keeps it and adopts nothing. Saying "adopted" then would
 *  be a lie with a second agent behind it, so that case throws. */
async function seatExistingSession(ctx: Ctx, userId: Id<"users">, role: any, conversation: string): Promise<string> {
  const ref = conversation.trim();
  const r = await performProvisionRole(ctx, userId, { role_id: String(role._id), adopt_conversation_id: ref });
  if (!r?.adopted) throw new SeatTakenError(`@${role.handle} already has a standing session, so ${ref} was not adopted; retire that session first (or skip this change) rather than run two agents for one seat`);
  return r?.short_id ?? ref;
}

// File a plan under a project (the review's "18 plans with open work under no
// project"): both refs resolve inside the boundary, the plan row and its doc
// take the project, the way a project merge moves them (applyProjects).

// ── Bring records in line (org-staffing.md S9) ──────────────────────────────
// A plan, task or project whose evidence says it is finished gets its status
// set through the same paths a person uses: the status validity, the plan
// progress reconcile, the independent review rule on a task close. The person
// deciding the proposal is the human authority, so a task close carries a
// person's approve verdict (the board's rule), which is outside every role.

const PLAN_STATUSES = new Set(["done", "abandoned", "active"]);
const TASK_STATUSES = new Set(["done", "dropped", "open", "backlog"]);
const PROJECT_STATUSES = new Set(["paused", "done", "active"]);
const OPEN_TASK = (t: any) => t.status !== "done" && t.status !== "dropped";

/** One task's status set the way a person sets it: the team's status
 *  vocabulary (a backlog only where the team has one), the independent
 *  review rule on a close (a person's approve is the verdict from outside
 *  every role), the bound sessions released and the plan's progress
 *  reconciled. Shared by the task change and by a plan close's cascade, so
 *  there is one path a proposal can move a task through. */
export async function setTaskStatus(
  ctx: Ctx,
  boundary: Boundary,
  task: any,
  status: string,
  now: number,
  // Who decided the close, and every task the same apply closes (a plan's
  // cascade): the release of the tasks it blocked reads both (TG2).
  release: { actorUserId?: Id<"users">; closing?: ReadonlySet<string> } = {},
): Promise<void> {
  const write = await resolveStatusWrite(ctx, boundary.team_id ?? null, task.status, { status });
  const next = write.status ?? status;
  const closing = next === "done" || next === "dropped";
  const verdict = next === "done" ? { verdict: "approve" as const, at: now, note: "closed by an org proposal" } : undefined;
  const patch: Record<string, any> = { status: next, status_id: write.statusId.set ? write.statusId.value : task.status_id, updated_at: now, closed_at: closing ? now : undefined };
  if (verdict) patch.review_verdict = verdict;
  // A hand's "blocked" or "needs context" is a claim about open work; on a
  // closed task it is history that would read as a live stall.
  if (closing && (task.execution_status === "blocked" || task.execution_status === "needs_context")) patch.execution_status = undefined;
  if (next === "done" && task.started_at) patch.actual_minutes = Math.round((now - task.started_at) / 60000);
  const before = { ...task };
  await ctx.db.patch(task._id, patch);
  // Every caller is a mutation, whose ctx schedules (this module types ctx as its db alone).
  if (movesCriticalPath(task, patch)) await linkedTaskMoved(ctx as Ctx & { scheduler: any }, task, patch);
  await afterStatusEdges(ctx as any, before, next, release);
  if (closing) {
    for (const convId of task.conversation_ids ?? []) {
      const conv = await ctx.db.get(convId);
      if (conv && String(conv.active_task_id ?? "") === String(task._id)) await ctx.db.patch(convId, { active_task_id: undefined });
    }
  }
  if (task.plan_id) await recalcPlanProgress(ctx, task.plan_id, task._id, next);
}

// Closing a plan closes its open tasks in the same apply: a plan marked done
// or abandoned with rows still open would otherwise leave the ledger telling
// the old story, and the analyzer had to propose one change per task to
// follow it. The tasks are dropped, never done: the plan closed without them,
// and done would claim work the evidence does not show. A task the proposal
// marks done on its own evidence lands first (task_status ranks before
// plan_status) and is already closed when the cascade reads the plan.
export async function applyPlanStatus(ctx: Ctx, _userId: Id<"users">, boundary: Boundary, p: OrgPlanStatusChange, _opts: ApplyOpts): Promise<ApplyResult> {
  if (!PLAN_STATUSES.has(p.status)) throw new Error(`plan status "${p.status}" is not one of done, abandoned, active`);
  const ref = await resolveScopeRef(ctx, boundary, `plan:${p.plan}`);
  const plan = ref.kind === "plan" ? await ctx.db.get(ref.id) : null;
  if (!plan) throw new Error(`No plan "${p.plan}" in this workspace`);
  const now = Date.now();
  const same = plan.status === p.status;
  const closing = p.status === "done" || p.status === "abandoned";
  if (same && !closing) return { status: "applied", note: `${plan.short_id} is already ${p.status}` };
  if (!same) await ctx.db.patch(plan._id, { status: p.status, updated_at: now });
  // A closed plan with rows still open is the record the evidence contradicts
  // whether the close is new or old (a plan marked done months ago and never
  // swept), so re-asserting done or abandoned sweeps the same way.
  let cascade = "";
  const tasks_closed: Array<{ task_id: string; short_id: string; before_status: string }> = [];
  if (closing) {
    const open: any[] = (await ctx.db.query("tasks").withIndex("by_plan_id", (q: any) => q.eq("plan_id", plan._id)).collect()).filter((t: any) => OPEN_TASK(t) && isActiveTask(t));
    open.sort((a, b) => String(a.short_id).localeCompare(String(b.short_id), undefined, { numeric: true }));
    const closingIds = new Set(open.map((t) => String(t._id)));
    for (const t of open) { await setTaskStatus(ctx, boundary, t, "dropped", now, { actorUserId: _userId, closing: closingIds }); tasks_closed.push({ task_id: String(t._id), short_id: t.short_id, before_status: t.status }); }
    if (open.length) cascade = `; dropped its ${open.length} open task${open.length === 1 ? "" : "s"}: ${open.map((t) => t.short_id).join(", ")}`;
  }
  await noteOrgChange(ctx, _userId, whereOfRecord(plan), { kind: "plan_status", subject: recordSubject("plan", plan), ...movedFields({ status: plan.status }, { status: p.status }), effects: { tasks_closed } });
  if (same) return { status: "applied", note: `${plan.short_id} is already ${p.status}${cascade || "; no open tasks under it"}` };
  return { status: "applied", note: `${plan.short_id} "${plan.title}": ${plan.status} → ${p.status}${cascade}` };
}

export async function applyProjectStatus(ctx: Ctx, _userId: Id<"users">, boundary: Boundary, p: OrgProjectStatusChange, _opts: ApplyOpts): Promise<ApplyResult> {
  if (!PROJECT_STATUSES.has(p.status)) throw new Error(`project status "${p.status}" is not one of paused, done, active`);
  const ref = await resolveScopeRef(ctx, boundary, `project:${p.project}`);
  const project = ref.kind === "project" ? await ctx.db.get(ref.id) : null;
  if (!project) throw new Error(`No project "${p.project}" in this workspace`);
  if (project.status === p.status) return { status: "applied", note: `"${project.title}" is already ${p.status}` };
  await ctx.db.patch(project._id, { status: p.status, updated_at: Date.now() });
  await syncProjectTriggers(ctx, project._id, project.status, p.status);
  await noteOrgChange(ctx, _userId, whereOfRecord(project), { kind: "project_status", subject: recordSubject("project", project), before: { status: project.status }, after: { status: p.status } });
  return { status: "applied", note: `project "${project.title}": ${project.status} → ${p.status}` };
}

// A task's status from a proposal is a person's act: a close runs the same
// independent review rule a role write goes through (setTaskStatus), and
// open or backlog puts a row that was marked in progress but never worked
// back where it belongs. A backlog only exists where the team's statuses
// have one; elsewhere the write is refused with the team's vocabulary, and
// the change lands as failed for the person to edit.
export async function applyTaskStatus(ctx: Ctx, userId: Id<"users">, boundary: Boundary, p: OrgTaskStatusChange, _opts: ApplyOpts): Promise<ApplyResult> {
  if (!TASK_STATUSES.has(p.status)) throw new Error(`task status "${p.status}" is not one of done, dropped, open, backlog`);
  const key = workspaceKey(boundary.team_id ? { type: "team", teamId: boundary.team_id } : { type: "personal", userId });
  const task = await ctx.db.query("tasks").withIndex("by_short_id", (q: any) => q.eq("short_id", p.task.trim())).first();
  if (!task || workspaceKey(workspaceForResource(task)) !== key) throw new Error(`No task "${p.task}" in this workspace`);
  if (task.status === p.status) return { status: "applied", note: `${task.short_id} is already ${p.status}` };
  await setTaskStatus(ctx, boundary, task, p.status, Date.now(), { actorUserId: userId });
  await noteOrgChange(ctx, userId, whereOfRecord(task), { kind: "task_status", subject: recordSubject("task", task), before: { status: task.status }, after: { status: p.status } });
  return { status: "applied", note: `${task.short_id} "${task.title}": ${task.status} → ${p.status}` };
}

// ── The company's goals (initiatives-projects-role-page.md "I1, revised") ──
// Four changes, each a thin call into the initiatives module's own cores, so
// a goal a review proposes is made the way a goal set on the page is made and
// logged the same way (S21). Refs resolve inside the boundary: a project by
// short id, id or title through the scope resolver; an initiative by in-N,
// id or its title; an owner the way a role's parent resolves ("@handle",
// "me", a member's name). The core reports the log row and grows the owner
// role's scope; nothing here writes an initiative itself. Each change opens
// its own rows (`acceptedRow`): what it moved, then the sources it brought.

async function initiativeByRef(ctx: Ctx, userId: Id<"users">, boundary: Boundary, ref: string): Promise<any> {
  const key = workspaceKey(boundary.team_id ? { type: "team", teamId: boundary.team_id } : { type: "personal", userId });
  const trimmed = ref.trim();
  const direct = /^in-\d+$/i.test(trimmed) || ctx.db.normalizeId("initiatives", trimmed) ? await findInitiative(ctx, userId, trimmed) : null;
  if (direct && direct.workspace === key) return direct;
  const rows: any[] = await ctx.db.query("initiatives").withIndex("by_workspace", (q: any) => q.eq("workspace", key)).collect();
  const lc = trimmed.toLowerCase();
  const hits = rows.filter((r) => r.status !== "cancelled" && r.title.trim().toLowerCase() === lc);
  if (hits.length > 1) throw new Error(`"${trimmed}" names ${hits.length} initiatives in this workspace; use the short id (${hits.map((r) => r.short_id).join(", ")})`);
  if (!hits.length) throw new Error(`No initiative "${trimmed}" in this workspace`);
  return hits[0];
}
const initiativeWorkspace = (boundary: Boundary): { workspace: "personal" | "team"; team_id?: Id<"teams"> } => boundary.team_id ? { workspace: "team", team_id: boundary.team_id } : { workspace: "personal" };
async function projectIdsOf(ctx: Ctx, boundary: Boundary, refs: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const ref of refs) { const r = await resolveScopeRef(ctx, boundary, `project:${ref}`); if (r.kind === "project") out.push(String(r.id)); }
  return out;
}

/** One row of an accepted proposal change, whatever cores it runs through. */
const acceptedRow = <T>(ctx: Ctx, userId: Id<"users">, kind: OrgChange["kind"], run: () => Promise<T>): Promise<T> =>
  withOrgChange(ctx, userId, { kind, door: "proposal", gesture: "accept_change" }, run);

/** A link of the accepted row as a source: its label is the words said and
 *  its href the address, read by the one parser (a codecast link is the
 *  object it opens). A label that is only an address adds no words, and an
 *  href that is no address leaves the label as it reads alone. */
function linkSource(e: OrgEvidenceLink): IntentSource {
  const label = parseIntentSource(e.label);
  const at = e.href ? parseIntentSource(e.href, label.ref && !label.quote ? {} : { quote: e.label }) : label;
  return at.ref ? at : label;
}
/**
 * The sources a goal change brings that the goal does not hold yet (I5
 * "Proposals"): the ones the change names, each read the way a person writes
 * one, then the accepted row's links. A source already on the record is
 * skipped, and so is one the record has no room for.
 */
function freshSources(goal: { sources?: IntentSource[] } | null, opts: ApplyOpts, named: readonly string[] = []): IntentSource[] {
  const prior = goal?.sources ?? [];
  const said = [...named.map((text) => parseIntentSource(text)), ...(opts.evidence ?? []).map(linkSource)];
  return mergeIntentSources(prior, said).slice(prior.length);
}
/**
 * Write the sources a goal change brought, after the change and in a log row
 * of their own. Undoing the change is then judged on what it moved, and a
 * source the goal gains later never blocks it. They are written whether or
 * not the change moved anything else, so a goal a review read always says
 * where. Answers how many joined; a second run finds them there and adds none.
 */
async function recordSources(ctx: Ctx, userId: Id<"users">, goalId: Id<"initiatives">, opts: ApplyOpts, named: readonly string[] = []): Promise<number> {
  const goal = await ctx.db.get(goalId);
  const sources = freshSources(goal, opts, named);
  if (sources.length) await acceptedRow(ctx, userId, "initiative_shape", () => performUpdateInitiative(ctx, userId, goal, { sources }));
  return sources.length;
}
/** The entries of a list the goal does not hold yet, compared by their words whatever their case and spacing; a repeat inside the change counts once. */
function unheld<T>(given: readonly T[] | undefined, held: readonly string[], wordsOf: (e: T) => string): T[] {
  const read = (words: string) => words.trim().toLowerCase().replace(/\s+/g, " ");
  const seen = new Set(held.map(read));
  return (given ?? []).filter((e) => {
    const words = read(wordsOf(e));
    if (!words || seen.has(words)) return false;
    seen.add(words);
    return true;
  });
}
const milestoneEntry = (m: { title: string; date?: number }) => ({ title: m.title, ...(m.date ? { date: m.date } : {}) });
const textEntry = (text: string) => ({ text });
const counted = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
const sourcesNote = (k: number) => k ? `; its record names ${counted(k, "source")} for it` : "";

export async function applyInitiative(ctx: Ctx, userId: Id<"users">, boundary: Boundary, p: OrgInitiativeChange, opts: ApplyOpts): Promise<ApplyResult> {
  const named = [...(p.sources ?? []), ...(p.evidence ?? [])];
  // Idempotent by title: a re-run after a crash must not set the goal twice.
  const existing = await initiativeByRef(ctx, userId, boundary, p.title).catch(() => null);
  if (existing) return { status: "applied", note: `the goal "${existing.title}" already exists (${existing.short_id})${sourcesNote(await recordSources(ctx, userId, existing._id, opts, named))}` };
  const project_ids = await projectIdsOf(ctx, boundary, p.projects);
  const owner = p.owner?.trim() ? await resolveReportsTo(ctx, userId, boundary, p.owner) : undefined;
  // The top level goal it feeds: a goal that exists, or one set earlier in the same proposal (the apply order keeps the proposal's order within a kind).
  const parent = p.parent?.trim() ? await initiativeByRef(ctx, userId, boundary, p.parent) : null;
  const milestones = unheld(p.milestones, [], (m) => m.title).map(milestoneEntry);
  const questions = unheld(p.questions, [], (q) => q).map(textEntry);
  const decisions = unheld(p.decisions, [], (d) => d).map(textEntry);
  // A new goal's sources are part of its making: the create's undo cancels the goal whole, so they need no row of their own.
  const sources = freshSources(null, opts, named);
  const r = await acceptedRow(ctx, userId, "initiative", () => performCreateInitiative(ctx, userId, initiativeWorkspace(boundary), {
    title: p.title, description: p.description, project_ids,
    ...(owner ? { owner: { ...owner, ...(owner.kind === "role" ? { role_id: String(owner.role_id) } : { user_id: String(owner.user_id) }) } as any } : {}),
    ...(p.target_date ? { target_date: p.target_date } : {}),
    ...(parent ? { parent_initiative_id: String(parent._id) } : {}),
    ...(p.metrics?.length ? { metrics: p.metrics } : {}),
    ...(p.why?.trim() ? { why: p.why } : {}),
    ...(p.done_when?.trim() ? { done_when: p.done_when } : {}),
    ...Object.fromEntries(Object.entries({ milestones, questions, decisions, sources }).filter(([, entries]) => entries.length)),
  }));
  const record = [milestones.length ? counted(milestones.length, "milestone") : "", questions.length ? counted(questions.length, "open question") : "", decisions.length ? counted(decisions.length, "decision") : ""].filter(Boolean);
  return { status: "applied", note: `set the goal "${r.row.title}" (${r.short_id}) with ${project_ids.length} project${project_ids.length === 1 ? "" : "s"}${owner ? `, owned by ${p.owner}` : ""}${parent ? `, under "${parent.title}" (${parent.short_id})` : ""}${p.metrics?.length ? `, measured by ${metricsWords(p.metrics)}` : ""}${record.length ? `, with ${andListOf(record)}` : ""}${sourcesNote(sources.length)}${coverNote(r.scope)}` };
}

// One call into the update core: the parent, the metrics and the words
// replace what is there, and every list entry is an add the goal does not
// hold and has room for, so a re-run finds each one on the record and writes
// nothing twice. Whether the change moved anything is decided before its
// sources are counted: they are a row of their own (recordSources).
export async function applyInitiativeShape(ctx: Ctx, userId: Id<"users">, boundary: Boundary, p: OrgInitiativeShapeChange, opts: ApplyOpts): Promise<ApplyResult> {
  const initiative = await initiativeByRef(ctx, userId, boundary, p.initiative);
  const parent = p.parent ? await initiativeByRef(ctx, userId, boundary, p.parent) : null;
  const sameParent = p.parent === undefined || String(initiative.parent_initiative_id ?? "") === String(parent?._id ?? "");
  const proposedMetrics = p.metrics && keepMetricReads(initiative.metrics ?? [], p.metrics);
  const sameMetrics = proposedMetrics === undefined || JSON.stringify((initiative.metrics ?? []).map(metricShape)) === JSON.stringify(proposedMetrics.map(metricShape));
  // What each list gains, and what it has no room for: a full list drops the entry, never the whole change.
  const crowded: string[] = [];
  const adds = <T>(list: "milestones" | "questions" | "decisions", words: "title" | "text", given: readonly T[] | undefined, wordsOf: (e: T) => string): T[] => {
    const held: any[] = initiative[list] ?? [];
    const fresh = unheld(given, held.map((e) => String(e[words] ?? "")), wordsOf);
    const fit = fresh.slice(0, Math.max(0, INITIATIVE_RECORD_MAX[list] - held.length));
    if (fit.length < fresh.length) crowded.push(counted(fresh.length - fit.length, INITIATIVE_RECORD_NOUN[list]));
    return fit;
  };
  const milestones = adds("milestones", "title", p.milestones, (m) => m.title).map(milestoneEntry);
  const questions = adds("questions", "text", p.questions, (q) => q).map(textEntry);
  const decisions = adds("decisions", "text", p.decisions, (d) => d).map(textEntry);
  const fields: Record<string, any> = {};
  if (!sameParent) fields.parent_initiative_id = parent ? String(parent._id) : null;
  if (!sameMetrics) fields.metrics = proposedMetrics;
  if (p.why !== undefined && p.why.trim() !== (initiative.why ?? "")) fields.why = p.why;
  if (p.done_when !== undefined && p.done_when.trim() !== (initiative.done_when ?? "")) fields.done_when = p.done_when;
  for (const [list, entries] of Object.entries({ milestones, questions, decisions })) if (entries.length) fields[list] = entries;
  if (Object.keys(fields).length) await acceptedRow(ctx, userId, "initiative_shape", () => performUpdateInitiative(ctx, userId, initiative, fields));
  const sources = await recordSources(ctx, userId, initiative._id, opts, p.sources);
  const gained = [milestones.length ? counted(milestones.length, "milestone") : "", questions.length ? counted(questions.length, "open question") : "", decisions.length ? counted(decisions.length, "decision") : "", sources ? counted(sources, "source") : ""].filter(Boolean);
  const said = [
    "parent_initiative_id" in fields ? (parent ? `now feeds "${parent.title}" (${parent.short_id})` : "is now a top level goal") : "",
    "metrics" in fields ? (p.metrics?.length ? `is measured by ${metricsWords(proposedMetrics ?? p.metrics)}` : "has no metric") : "",
    "why" in fields ? "says why it matters" : "",
    "done_when" in fields ? "says what done looks like" : "",
    gained.length ? `gained ${andListOf(gained)}` : "",
  ].filter(Boolean);
  const noRoom = crowded.length ? `; it has no room for ${andListOf(crowded)}` : "";
  if (!said.length) return { status: "applied", note: `${initiative.short_id} "${initiative.title}" already reads that way${noRoom}` };
  return { status: "applied", note: `the goal "${initiative.title}" (${initiative.short_id}) ${andListOf(said)}${noRoom}` };
}

export async function applyInitiativeProjects(ctx: Ctx, userId: Id<"users">, boundary: Boundary, p: OrgInitiativeProjectsChange, opts: ApplyOpts): Promise<ApplyResult> {
  const initiative = await initiativeByRef(ctx, userId, boundary, p.initiative);
  const project_ids = await projectIdsOf(ctx, boundary, p.projects);
  const r = await acceptedRow(ctx, userId, "initiative_projects", () => performAddProjects(ctx, userId, initiative, project_ids));
  const sources = sourcesNote(await recordSources(ctx, userId, initiative._id, opts));
  if (!r.added) return { status: "applied", note: `${initiative.short_id} "${initiative.title}" already carries ${andListOf(p.projects)}${sources}` };
  return { status: "applied", note: `added ${andListOf(p.projects)} to the goal "${initiative.title}" (${initiative.short_id})${sources}${coverNote(r.scope)}` };
}

export async function applyInitiativeOwner(ctx: Ctx, userId: Id<"users">, boundary: Boundary, p: OrgInitiativeOwnerChange, opts: ApplyOpts): Promise<ApplyResult> {
  const initiative = await initiativeByRef(ctx, userId, boundary, p.initiative);
  const owner = await resolveReportsTo(ctx, userId, boundary, p.owner);
  const same = initiative.owner && initiative.owner.kind === owner.kind && String(owner.kind === "role" ? initiative.owner.role_id : initiative.owner.user_id) === String(owner.kind === "role" ? owner.role_id : owner.user_id);
  const r = same ? null : await acceptedRow(ctx, userId, "initiative_owner", () => performUpdateInitiative(ctx, userId, initiative, { owner: { ...owner, ...(owner.kind === "role" ? { role_id: String(owner.role_id) } : { user_id: String(owner.user_id) }) } as any }));
  const sources = sourcesNote(await recordSources(ctx, userId, initiative._id, opts));
  if (!r) return { status: "applied", note: `${p.owner} already owns ${initiative.short_id} "${initiative.title}"${sources}` };
  return { status: "applied", note: `${p.owner} now owns the goal "${initiative.title}" (${initiative.short_id})${sources}${coverNote(r.scope)}` };
}
// A person's profile read from their work (org-people.md P5), through the
// one profile writer, which lets only the person or a team admin write it.
export async function applyPersonProfile(ctx: Ctx, userId: Id<"users">, boundary: Boundary, p: OrgPersonProfileChange, _opts: ApplyOpts): Promise<ApplyResult> {
  const team_id = boundary.team_id;
  if (!team_id) throw new Error("A profile lives on a team membership; this workspace has no team");
  const user = (p.user_id ? await ctx.db.get(p.user_id as Id<"users">) : null) ?? (await memberByRef(ctx, userId, boundary, p.person));
  if (!user) throw new Error(`${p.person} is not a member of this team`);
  const membership = async () => ctx.db.query("team_memberships").withIndex("by_user_team", (q: any) => q.eq("user_id", user._id).eq("team_id", team_id)).first();
  const was: any = await membership();
  const r = await performSetProfile(ctx, userId, { team_id, user_id: user._id, ...proposedProfile(p) }, Date.now());
  const name = personName(user);
  if (!r.changed) return { status: "applied", note: `${name}'s profile already reads that way` };
  const now: any = await membership();
  const moved = PROFILE_FIELDS.filter((k) => JSON.stringify(was?.[k] ?? null) !== JSON.stringify(now?.[k] ?? null));
  const side = (m: any) => Object.fromEntries(moved.map((k) => [k, m?.[k] ?? null])) as PersonProfile;
  await noteOrgChange(ctx, userId, whereOfBoundary(boundary, userId), { kind: "person_profile", subject: { type: "person", id: String(was._id), label: name }, before: { profile: side(was) }, after: { profile: side(now) } });
  return { status: "applied", note: `${name}'s profile: ${moved.join(", ")}` };
}

/** What the owner role's area gained, and the sessions it took over with it, as the core reported them. */
const coverNote = (scope: { added: string[]; took_over?: string } | null | undefined) => `${scope?.added.length ? `; the owner now looks after ${scope.added.length} more project${scope.added.length === 1 ? "" : "s"}` : ""}${scope?.took_over ? `; ${scope.took_over}` : ""}`;
const andListOf = (xs: string[]) => xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;

/** One change of any kind, applied. Throws on a refusal; the caller records it. */
export async function applyOrgChange(ctx: Ctx, userId: Id<"users">, boundary: Boundary, change: OrgChange, opts: ApplyOpts, note?: string): Promise<ApplyResult> {
  if (change.kind === "projects") return applyProjects(ctx, userId, boundary, change.changes, note);
  // A goal change opens its own rows: what it moved, then the sources it brought.
  if (ORG_GOAL_KINDS.includes(change.kind)) return applyOrgChangeCore(ctx, userId, boundary, change, opts, note);
  return acceptedRow(ctx, userId, change.kind, () => applyOrgChangeCore(ctx, userId, boundary, change, opts, note));
}

async function applyOrgChangeCore(ctx: Ctx, userId: Id<"users">, boundary: Boundary, change: OrgChange, opts: ApplyOpts, note?: string): Promise<ApplyResult> {
  switch (change.kind) {
    case "role": return applyRole(ctx, userId, boundary, change, note, opts);
    case "projects": return applyProjects(ctx, userId, boundary, change.changes, note);
    case "move": return applyMove(ctx, userId, boundary, change, opts.human_decision);
    case "retire": return applyRetire(ctx, userId, boundary, change.handle);
    case "scope": return applyScope(ctx, userId, boundary, change, opts);
    case "budget": return applyBudget(ctx, userId, boundary, change, opts);
    case "trust": return applyTrust(ctx, userId, boundary, change, opts);
    case "authority": return applyAuthority(ctx, userId, boundary, change, opts);
    case "hire": return applyHire(ctx, userId, boundary, change, opts);
    case "upgrade": return applyUpgrade(ctx, userId, boundary, change);
    case "routine": return applyRoutine(ctx, userId, boundary, change, opts);
    case "project_meta": return applyProjectMeta(ctx, userId, boundary, change, opts);
    case "charter_edit": return applyCharterEdit(ctx, userId, boundary, change, opts);
    case "role_edit": return applyRoleEdit(ctx, userId, boundary, change, opts);
    case "adopt": return applyAdopt(ctx, userId, boundary, change, opts);
    case "file": return applyFile(ctx, userId, boundary, change, opts);
    case "file_session": return applyFileSession(ctx, userId, boundary, change, opts);
    case "plan_status": return applyPlanStatus(ctx, userId, boundary, change, opts);
    case "task_status": return applyTaskStatus(ctx, userId, boundary, change, opts);
    case "project_status": return applyProjectStatus(ctx, userId, boundary, change, opts);
    case "initiative": return applyInitiative(ctx, userId, boundary, change, opts);
    case "initiative_projects": return applyInitiativeProjects(ctx, userId, boundary, change, opts);
    case "initiative_owner": return applyInitiativeOwner(ctx, userId, boundary, change, opts);
    case "initiative_shape": return applyInitiativeShape(ctx, userId, boundary, change, opts);
    case "person_profile": return applyPersonProfile(ctx, userId, boundary, change, opts);
  }
}

// One answered decision → one org change. Reads the proposal block from the
// decision's context, acts on the verdict, and stamps applied_at so a second
// run skips it. Errors come back as values: the CLI walks a whole stack and
// one refusal must not hide the rest.
export async function performApplyDecision(ctx: Ctx, userId: Id<"users">, ref: string, opts: { provision?: boolean } = {}): Promise<ApplyResult & { decision: string }> {
  const decision = await findDecision(ctx, ref);
  if (!decision) return { status: "error", error: `Decision not found: ${ref}`, decision: ref };
  const id = decision.short_id ?? String(decision._id);
  const proposal = extractOrgProposal(decision.context_md);
  if (!proposal) return { status: "error", error: `${id} carries no org proposal block`, decision: id };
  if ((decision as any).applied_at) return { status: "skipped", note: `already applied: ${(decision as any).applied_note ?? ""}`.trim(), decision: id };
  if (decision.status !== "answered") return { status: decision.status === "pending" ? "unanswered" : "skipped", note: decision.status, decision: id } as any;
  const verdict = orgProposalVerdict(decision.answer_index);
  if (!verdict) return { status: "error", error: `${id}: answer index ${decision.answer_index} is not one of the three proposal options`, decision: id };
  // Reshaping the org is a person's act (org-roles-standing.md T4): scope,
  // caps and charters are human only, and the answer is the human act this
  // apply carries. A role's delegated answer or a policy default is not one.
  const by = (decision as any).answered_by;
  if (by?.kind !== "user") return { status: "error", error: `${id}: an org proposal applies only when a person answered it (answered by ${by?.kind ?? "nobody"})`, decision: id };
  const humanDecision = String(decision._id);

  // The boundary is the stack's; a lone decision falls back to the asking
  // session's workspace. The caller must be able to reshape the stack.
  const stack = decision.stack_id ? await ctx.db.get(decision.stack_id) : null;
  const conv = await ctx.db.get(decision.conversation_id);
  const teamId: Id<"teams"> | undefined = stack ? stack.team_id ?? undefined : conv?.team_id ?? undefined;
  const boundary: Boundary = teamId ? { team_id: teamId } : { scope_user_id: userId };
  if (stack && !(await userCanAdminRole(ctx, userId, { host_user_id: stack.owner_user_id, scope_user_id: stack.scope_user_id, team_id: stack.team_id }))) {
    return { status: "error", error: `${id}: only the stack's owner or a team admin can apply it`, decision: id };
  }

  const stamp = async (note: string) => ctx.db.patch(decision._id, { applied_at: Date.now(), applied_note: note.slice(0, 500) });
  if (verdict === "skip") {
    await stamp("skipped by the person");
    return { status: "skipped", note: "skipped by the person", decision: id };
  }
  const changed = verdict === "apply_with_changes" ? applyProposalChanges(proposal, decision.answer_text) : { proposal, note: undefined };
  const p: OrgProposal = changed.proposal;
  try {
    const result = await applyOrgChange(ctx, userId, boundary, p, { provision: opts.provision ?? true, human_decision: humanDecision }, changed.note);
    if (result.status === "applied") await stamp(result.note);
    return { ...result, decision: id };
  } catch (err) {
    return { status: "error", error: `${id}: ${err instanceof Error ? err.message : String(err)}`, decision: id };
  }
}

export const applyDecision = mutation({
  args: { api_token: v.optional(v.string()), decision: v.string(), provision: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication failed: invalid token or session");
    return performApplyDecision(ctx, userId, args.decision, { provision: args.provision });
  },
});
