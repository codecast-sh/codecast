// Centralized owner-or-team access layer for Convex functions.
//
// Wave-1 strangler-fig seed: the canonical home for "can this user touch this
// entity" checks. The task/doc/plan helpers moved here from their old files
// (tasks.ts, docs.ts, plans.ts), which now re-export them so every existing
// caller keeps working unchanged. The conversation sibling follows the same
// owner-or-team shape but routes through privacy.ts because conversation access
// is materially more nuanced than tasks/docs/plans (see below).

import { asOpened, workspacePatch } from "./docLimit";
import type { Scheduler } from "convex/server";
import { internal } from "../_generated/api";
import { Doc, Id } from "../_generated/dataModel";
import { findConversationBySessionReference } from "../conversationSessionLookup";
import { type AccessLevel, canOwnerOrTeamAccess, checkConversationAccess, getOwnerMembership, isExpiredTemporary, isTeamMember, teamReadLevelSync, teamVisibleConvTeam, type TeamReadLevel } from "../privacy";
import { effectiveMembershipVisibility } from "../teamVisibility";
import { forbidden, notFound } from "./auth";
import { restampPagesLinkedTo } from "./pageWorkspace";
import {
  accessJudgeFor,
  accessStampFor,
  accessStampFromDoc,
  authorizedFor,
  computeWorkspaceKeyDb,
  currentWorkspaceKey,
  heldKeysFor,
  linkedConversationId,
  parseWorkspaceKey,
  resolveWorkspaceKey,
  strayWorkspaceKey,
  workspaceGrantsAccess,
  workspaceKey,
  type AccessStamp,
  type AuthorizedWorkspace,
  type WorkspaceKey,
} from "./accessKeys";
// The keys and their evaluators are one layer to every caller.
export * from "./accessKeys";

// Re-exported so callers that want the membership primitive can reach it through
// the access layer too (canAccessDoc uses it directly).
export { isTeamMember };

/** `scheduler` is optional only so helpers typed `{ db }` (and their tests)
 *  can call the restamp; a mutation always has one. */
type AccessCtx = { db: any; scheduler?: Scheduler };

// ── Owner-or-workspace: tasks, docs, plans, projects ──
// One rule: the owner always has access; anyone else has access iff the row's
// stored ACCESS key (`workspace`) names a team they belong to. Task assignment
// is also an explicit grant. team_id is ROUTING and is never consulted here —
// see the workspace-key section below.

// Ctx-bound evaluator with the same rule as authorizedFor, short-circuiting on
// owner/grant before touching memberships. A property test pins the two
// evaluators to each other (syncLog.test.ts).
async function authorizedForCtx(ctx: AccessCtx, stamp: AccessStamp | null, userId: Id<"users">): Promise<boolean> {
  if (!stamp?.access_owner) return false;
  const uid = String(userId);
  if (stamp.access_owner === uid) return true;
  if (stamp.access_grants?.includes(uid)) return true;
  // A team grant (a session everyone on a team owns) reads like a team key.
  for (const grant of stamp.access_grants ?? []) {
    if (grant.startsWith("team:") && await workspaceGrantsAccess(ctx, userId, grant)) return true;
  }
  return await workspaceGrantsAccess(ctx, userId, stamp.access_key);
}

export async function canAccessTask(
  ctx: AccessCtx,
  userId: Id<"users">,
  task: any,
): Promise<boolean> {
  return authorizedForCtx(ctx, await accessStampFor(ctx, "tasks", task), userId);
}

export async function canAccessProject(
  ctx: AccessCtx,
  userId: Id<"users">,
  project: { user_id: Id<"users">; team_id?: Id<"teams">; workspace?: string },
): Promise<boolean> {
  return authorizedForCtx(ctx, await accessStampFor(ctx, "projects", project), userId);
}

// An initiative's update has no rule of its own: callers pass the PARENT
// initiative, so an update can never be readable where its initiative is not.
export async function canAccessInitiative(
  ctx: AccessCtx,
  userId: Id<"users">,
  initiative: { user_id: Id<"users">; team_id?: Id<"teams">; workspace?: string },
): Promise<boolean> {
  return authorizedForCtx(ctx, await accessStampFor(ctx, "initiatives", initiative), userId);
}

/**
 * List-channel visibility for a row read off a TEAM routing index (webList and
 * webListPaginated team branches): the same stamp rule, with a sync fast path
 * for rows carrying their stored key so a 300-row page costs no reads. Rows
 * minted before the backfill fall back to the async check. This is what keeps
 * the bootstrap floor and the sync log's projection in agreement on a task with
 * team_id T but workspace user:<owner> (private inside a team).
 */
export async function visibleInTeamList(
  ctx: AccessCtx,
  userId: Id<"users">,
  table: string,
  row: any,
  teamId: Id<"teams"> | string,
): Promise<boolean> {
  const stamp = accessStampFromDoc(table, row);
  if (stamp?.access_key) {
    return authorizedFor(stamp, String(userId), new Set([`user:${String(userId)}`, `team:${String(teamId)}`]));
  }
  return authorizedForCtx(ctx, await accessStampFor(ctx, table, row), userId);
}


export async function canAccessPullRequest(
  ctx: AccessCtx,
  userId: Id<"users">,
  pullRequest: { team_id: Id<"teams"> },
): Promise<boolean> {
  return await isTeamMember(ctx, userId, pullRequest.team_id);
}

// Who reads the pull requests a session carries (conversations.pr_status, written by prShepherd). A line belongs to
// its pull request, so its rule is canAccessPullRequest, asked for each reader and each line: the card's own and every
// one of `others` carries its team. A reader gets the lines they may open, the first of them as the card's own. Every
// place that hands the field on asks here; prStatusReaders.guard.test.ts fails on one that does not.
type StoredPrStatus = NonNullable<Doc<"conversations">["pr_status"]>;
type StoredOther = NonNullable<StoredPrStatus["others"]>[number];
type ReadLine = Omit<StoredOther, "team_id">;
export type ReadPrStatus = ReadLine & { at: number; others?: ReadLine[] };
type PrStatusSession = { user_id: unknown; pr_status?: StoredPrStatus | null };
type InTeam = (team: Id<"teams">) => boolean | Promise<boolean>;

const prLine = ({ team_id: _team, ...rest }: StoredOther): ReadLine => rest;

/** The lines of a status a reader may open. `reads` answers for one team; a line written before it held its team goes to
 *  the session's own person alone (prStatusTeamBackfill fills the team in). */
function readLines(status: StoredPrStatus, reads: (team: Id<"teams"> | undefined) => boolean): ReadPrStatus | null {
  const { others, at, ...first } = status;
  const open = [first, ...(others ?? [])].filter((line) => reads(line.team_id));
  if (open.length === 0) return null;
  const [lead, ...rest] = open;
  return { ...prLine(lead), at, ...(rest.length ? { others: rest.map(prLine) } : {}) };
}

/** The session's pull requests as this viewer may read them, else null. `inTeam` answers for a caller that already knows. */
export async function prStatusFor(ctx: { db: any }, viewer: Id<"users"> | null, session: PrStatusSession, inTeam?: InTeam): Promise<ReadPrStatus | null> {
  const status = session.pr_status;
  if (!status || !viewer) return null;
  const teams = new Map<string, boolean>();
  for (const line of [status, ...(status.others ?? [])]) {
    if (line.team_id && !teams.has(String(line.team_id))) {
      teams.set(String(line.team_id), inTeam ? await inTeam(line.team_id) : await canAccessPullRequest(ctx, viewer, { team_id: line.team_id }));
    }
  }
  const own = String(viewer) === String(session.user_id);
  return readLines(status, (team) => (team ? teams.get(String(team)) === true : own));
}

/** The same rule for a pull request known only by its name, as a workflow run records it. A team holds every pull request
 *  of a repository it is connected to, so this asks for the repository, once for many of its pull requests. One no team
 *  holds stays with `person`, whose run it is. */
export async function readsPullRequestsOf(ctx: { db: any }, viewer: Id<"users">, repository: string, person: unknown): Promise<boolean> {
  const memberships: Doc<"team_memberships">[] = await ctx.db.query("team_memberships").withIndex("by_user_id", (q: any) => q.eq("user_id", viewer)).collect();
  for (const m of memberships) {
    if (await ctx.db.query("pull_requests").withIndex("by_team_repository", (q: any) => q.eq("team_id", m.team_id).eq("repository", repository)).first()) return true;
  }
  return String(viewer) === String(person) && !(await ctx.db.query("pull_requests").withIndex("by_repository_number", (q: any) => q.eq("repository", repository)).first());
}

/** For the conversation page: null, never absent, so an open tab drops one it held. A link's answer has no such field (lib/shareLinkFields). */
export async function prStatusOverlay(ctx: { db: any }, viewer: Id<"users"> | null, access: AccessLevel, session: PrStatusSession): Promise<{ pr_status?: ReadPrStatus | null }> {
  return access === "owner" || access === "team" ? { pr_status: await prStatusFor(ctx, viewer, session) } : {};
}

const prStatusMemos = new WeakMap<object, Map<string, Promise<boolean>>>();

/** Lays it on an inbox row that carries the field. `getDoc` is the call's memo, so a list asks once for each team. */
export async function stampPrStatus(row: any, session: PrStatusSession, viewer: Id<"users">, getDoc: { ctx?: { db: any } }): Promise<void> {
  if (!("pr_status" in row)) return;
  const ctx = getDoc.ctx;
  const asked = prStatusMemos.get(getDoc) ?? new Map<string, Promise<boolean>>();
  prStatusMemos.set(getDoc, asked);
  row.pr_status = await prStatusFor(ctx!, viewer, session, async (team) => {
    if (!ctx) return false;
    const key = `${viewer}|${team}`;
    if (!asked.has(key)) asked.set(key, canAccessPullRequest(ctx, viewer, { team_id: team }));
    return await asked.get(key)!;
  });
}

/** A sync log change of a session, as this viewer reads it: a status they may not read clears the one their copy holds. */
export function prStatusCargo<C extends { patch?: Record<string, any>; unset?: string[] }>(cargo: C, viewer: { userId: string; heldKeys: ReadonlySet<string> } | undefined, person: unknown): C {
  const status: StoredPrStatus | undefined = cargo.patch?.pr_status;
  if (!status) return cargo;
  const { pr_status: _status, ...patch } = cargo.patch!;
  const own = viewer?.userId != null && String(viewer.userId) === String(person);
  const shown = readLines(status, (team) => (team ? !!viewer?.heldKeys.has(`team:${team}`) : own));
  return shown ? { ...cargo, patch: { ...patch, pr_status: shown } } : { ...cargo, patch, unset: [...(cargo.unset ?? []), "pr_status"] };
}

/**
 * A commit is readable through whichever provenance it has.
 *
 * A commit written from a session transcript carries conversation_id, and the
 * session decides who may read it. A commit that arrived by webhook or backfill
 * has no session, so it falls back to the team the GitHub App is installed for.
 * Neither path is a guess: the row records which one applies, and a commit with
 * neither is readable by nobody.
 */
export async function canAccessCommit(
  ctx: AccessCtx & { db: any },
  userId: Id<"users">,
  commit: { conversation_id?: Id<"conversations">; team_id?: Id<"teams"> },
): Promise<boolean> {
  if (commit.conversation_id) {
    const conversation = await ctx.db.get(commit.conversation_id);
    if (conversation && (await canAccessConversation(ctx, userId, conversation))) return true;
  }
  return commit.team_id ? await isTeamMember(ctx, userId, commit.team_id) : false;
}

/** Resolve the membership row or fail closed for an explicitly requested team. */
export async function requireTeamMembership(
  ctx: AccessCtx,
  userId: Id<"users">,
  teamId: Id<"teams">,
): Promise<any> {
  const membership = await ctx.db
    .query("team_memberships")
    .withIndex("by_user_team", (q: any) => q.eq("user_id", userId).eq("team_id", teamId))
    .first();
  if (!membership) forbidden("Forbidden: team membership required");
  return membership;
}

/** The fields canAccessConversation reads off a conversation, as a viewer's
 *  presence row stores them (user_presence.viewing_access). Owners are not
 *  copied: the access rule reads session_owners live, and owner_user_id is
 *  only ever a cache of that set. */
export function viewingAccessStamp(conv: {
  user_id: Id<"users">;
  team_id?: Id<"teams">;
  is_private?: boolean;
  team_visibility?: string;
  started_at?: number;
}) {
  return {
    user_id: conv.user_id,
    team_id: conv.team_id,
    is_private: conv.is_private !== false,
    team_visibility: conv.team_visibility,
    started_at: conv.started_at,
  };
}

/**
 * The team a user is working in right now: the team they are looking at
 * (`active_team_id`), else their home team, counted only with a live
 * membership row behind it. The user row keeps pointing at a team after
 * membership lapses (routing ≠ visibility), so the pointer alone proves
 * nothing. Null when the user is in no team they belong to.
 */
export async function activeTeamMembershipFor(
  ctx: AccessCtx,
  userId: Id<"users">,
): Promise<{ teamId: Id<"teams">; membership: any } | null> {
  const user = await ctx.db.get(userId);
  const teamId = (user?.active_team_id ?? user?.team_id) as Id<"teams"> | undefined;
  if (!teamId) return null;
  const membership = await ctx.db
    .query("team_memberships")
    .withIndex("by_user_team", (q: any) => q.eq("user_id", userId).eq("team_id", teamId))
    .first();
  return membership ? { teamId, membership } : null;
}

export async function requireTeamAdmin(
  ctx: AccessCtx,
  userId: Id<"users">,
  teamId: Id<"teams">,
): Promise<any> {
  const membership = await requireTeamMembership(ctx, userId, teamId);
  if (membership.role !== "admin") forbidden("Forbidden: team admin required");
  return membership;
}

/** Store a row's new key. A stray one it replaces, or the one the caller names, is kept first, for the owner alone (workspaceKeySchema). */
export async function rewriteWorkspaceKey(ctx: AccessCtx, table: string, row: any, key: string, kept: string | null = strayWorkspaceKey(asOpened(row))): Promise<void> {
  if (kept && kept !== key) {
    await ctx.db.insert("replaced_workspace_keys", { user_id: row.user_id, row_table: table, row_id: String(row._id), workspace: kept, replaced_at: Date.now() });
  }
  await ctx.db.patch(row._id, workspacePatch(row, key) ?? {});
}

/**
 * THE propagation hook: rewrite the stored workspace key of every work item
 * linked to this conversation, after its visibility changed (share, unshare,
 * lock private, late path restamp, fork/reparent inheritance changes). Call it
 * AFTER patching the conversation, passing the POST-patch row.
 *
 * Coverage: every link comes off a reverse index. Array links
 * (conversation_ids / related_conversation_ids) are found through
 * first_linked_conversation, the indexed copy of the array's first id
 * (lib/accessKeys.ts firstLinkedConversationStamp), whoever owns the row. A
 * doc that only lists the session keeps its key (currentWorkspaceKey).
 */
export async function recomputeWorkspaceForConversation(
  ctx: AccessCtx,
  conv: {
    _id: Id<"conversations">;
    user_id: Id<"users">;
    team_id?: Id<"teams">;
    is_private?: boolean;
    auto_shared?: boolean;
    team_visibility?: string;
  },
): Promise<number> {
  const convId = String(conv._id);
  const seen = new Set<string>();
  const rows: Array<{ table: "tasks" | "plans" | "docs"; row: any }> = [];
  const gather = (table: "tasks" | "plans" | "docs", batch: any[]) => {
    for (const row of batch) {
      const id = String(row._id);
      if (!seen.has(id)) { seen.add(id); rows.push({ table, row }); }
    }
  };

  gather("tasks", await ctx.db.query("tasks")
    .withIndex("by_created_from_conversation", (q: any) => q.eq("created_from_conversation", conv._id))
    .collect());
  gather("plans", await ctx.db.query("plans")
    .withIndex("by_created_from_conversation_id", (q: any) => q.eq("created_from_conversation_id", conv._id))
    .collect());
  gather("docs", await ctx.db.query("docs")
    .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conv._id))
    .collect());
  gather("tasks", await ctx.db.query("tasks")
    .withIndex("by_first_linked_conversation", (q: any) => q.eq("first_linked_conversation", conv._id))
    .collect());
  gather("docs", await ctx.db.query("docs")
    .withIndex("by_first_linked_conversation", (q: any) => q.eq("first_linked_conversation", conv._id))
    .collect());

  let updated = 0;
  const movedTasks: Id<"tasks">[] = [];
  const pageLinks = { conversation: conv._id, tasks: [] as Id<"tasks">[], plans: [] as Id<"plans">[] };
  for (const { table, row } of rows) {
    // A task that only carries a change's run stays in the change's workspace (changes.md CH8).
    if (linkedConversationId(row) !== convId || row.carrier_of) continue;
    // For a doc limited to its owner the rules read and move the key it opens with.
    const key = currentWorkspaceKey(asOpened(row), conv);
    if (workspacePatch(row, key)) {
      await rewriteWorkspaceKey(ctx, table, row, key);
      updated++;
      if (/^ct-\d+$/.test(row.short_id ?? "")) movedTasks.push(row._id);
      if (table === "tasks") pageLinks.tasks.push(row._id);
      if (table === "plans") pageLinks.plans.push(row._id);
    }
  }
  // Published pages take their workspace from the task or plan they are
  // evidence for, else from this session: restamp their stored copy.
  await restampPagesLinkedTo(ctx, pageLinks);
  await tasksMoved(ctx, movedTasks);
  return updated;
}

/**
 * What follows a change of these tasks' stored workspace. One may sit on a
 * dependency edge or parent link into its old workspace, which readiness
 * cannot read across: that is cut and the dependent told. One that is back in
 * its issue's workspace sends the edits it held (issue-sync.md S5).
 */
export async function tasksMoved(ctx: { scheduler?: Scheduler }, task_ids: Id<"tasks">[]): Promise<void> {
  if (!task_ids.length || !ctx.scheduler) return;
  await ctx.scheduler.runAfter(0, internal.taskLinks.cutCrossedEdges, { task_ids });
  await ctx.scheduler.runAfter(0, internal.issuePush.resume, { task_ids });
}

/**
 * The team a record's ACCESS key names, or undefined when it is personal.
 * Thin view over resolveWorkspaceKey for callers that still think in
 * "effective team" terms; new code should compare workspace keys directly.
 */
export async function effectiveTeamForResource(
  ctx: AccessCtx,
  record: { team_id?: Id<"teams">; workspace?: string },
): Promise<Id<"teams"> | undefined> {
  const ws = parseWorkspaceKey(await resolveWorkspaceKey(ctx, record));
  return ws?.type === "team" ? ws.teamId : undefined;
}

/**
 * The workspace a resource lives in for CONTAINMENT (parent/child, plan/task,
 * project/task joins). Stored access key when present; for legacy rows the
 * raw tag, which the backfill makes identical for unlinked rows.
 */
export function workspaceForResource(
  resource: { user_id: Id<"users">; team_id?: Id<"teams">; workspace?: string },
): AuthorizedWorkspace {
  const stored = parseWorkspaceKey(resource.workspace);
  if (stored) return stored;
  return resource.team_id
    ? { type: "team", teamId: resource.team_id }
    : { type: "personal", userId: resource.user_id };
}

/** Conversation team_id is routing; only a team-visible conversation is team-scoped. */
export function workspaceForConversation(
  conversation: {
    user_id: Id<"users">;
    team_id?: Id<"teams">;
    is_private?: boolean;
    auto_shared?: boolean;
    team_visibility?: string;
  },
): AuthorizedWorkspace {
  const teamId = teamVisibleConvTeam(conversation);
  return teamId
    ? { type: "team", teamId }
    : { type: "personal", userId: conversation.user_id };
}

export function workspacesMatch(
  left: AuthorizedWorkspace,
  right: AuthorizedWorkspace,
): boolean {
  return left.type === "team" && right.type === "team"
    ? String(left.teamId) === String(right.teamId)
    : left.type === "personal" && right.type === "personal"
      ? String(left.userId) === String(right.userId)
      : false;
}

export function requireWorkspaceMatch(
  left: AuthorizedWorkspace,
  right: AuthorizedWorkspace,
  label: string,
): void {
  if (!workspacesMatch(left, right)) {
    forbidden(`Forbidden: ${label} belongs to another workspace`);
  }
}

export function isSameWorkspace(
  resource: { user_id: Id<"users">; team_id?: Id<"teams">; workspace?: string },
  workspace: AuthorizedWorkspace,
): boolean {
  return workspacesMatch(workspaceForResource(resource), workspace);
}

/** Relationships may only join resources inside the same authorization domain. */
export function requireSameWorkspace(
  resource: { user_id: Id<"users">; team_id?: Id<"teams">; workspace?: string },
  workspace: AuthorizedWorkspace,
  label: string,
): void {
  if (!isSameWorkspace(resource, workspace)) {
    forbidden(`Forbidden: ${label} belongs to another workspace`);
  }
}

export async function requireAccessibleTask(
  ctx: AccessCtx,
  userId: Id<"users">,
  taskId: Id<"tasks">,
): Promise<any> {
  const task = await ctx.db.get(taskId);
  if (!task || !(await canAccessTask(ctx, userId, task))) notFound("Task not found");
  return task;
}

export async function requireAccessiblePlan(
  ctx: AccessCtx,
  userId: Id<"users">,
  planId: Id<"plans">,
): Promise<any> {
  const plan = await ctx.db.get(planId);
  if (!plan || !(await canAccessPlan(ctx, userId, plan))) notFound("Plan not found");
  return plan;
}

export async function requireAccessibleProject(
  ctx: AccessCtx,
  userId: Id<"users">,
  projectId: Id<"projects">,
): Promise<any> {
  const project = await ctx.db.get(projectId);
  if (!project || !(await canAccessProject(ctx, userId, project))) notFound("Project not found");
  return project;
}

export async function requireAccessibleInitiative(
  ctx: AccessCtx,
  userId: Id<"users">,
  initiativeId: Id<"initiatives">,
): Promise<any> {
  const initiative = await ctx.db.get(initiativeId);
  if (!initiative || !(await canAccessInitiative(ctx, userId, initiative))) notFound("Initiative not found");
  return initiative;
}

export async function requireAccessibleDoc(
  ctx: AccessCtx,
  userId: Id<"users">,
  docId: Id<"docs">,
): Promise<any> {
  const doc = await ctx.db.get(docId);
  if (!doc || !(await canAccessDoc(ctx, userId, doc))) notFound("Doc not found");
  return doc;
}

export async function requireAccessibleConversation(
  ctx: AccessCtx,
  userId: Id<"users">,
  conversationId: Id<"conversations">,
): Promise<any> {
  const conversation = await ctx.db.get(conversationId);
  if (!conversation || !(await canAccessConversation(ctx, userId, conversation))) {
    notFound("Conversation not found");
  }
  return conversation;
}

export async function requireAccessiblePullRequest(
  ctx: AccessCtx,
  userId: Id<"users">,
  pullRequestId: Id<"pull_requests">,
): Promise<any> {
  const pullRequest = await ctx.db.get(pullRequestId);
  if (!pullRequest || !(await canAccessPullRequest(ctx, userId, pullRequest))) {
    notFound("Pull request not found");
  }
  return pullRequest;
}

export async function canAccessDoc(
  ctx: AccessCtx,
  userId: Id<"users">,
  doc: { user_id: Id<"users">; team_id?: Id<"teams">; workspace?: string },
): Promise<boolean> {
  return authorizedForCtx(ctx, await accessStampFor(ctx, "docs", doc), userId);
}

export async function canAccessPlan(
  ctx: AccessCtx,
  userId: Id<"users">,
  plan: any,
): Promise<boolean> {
  return authorizedForCtx(ctx, await accessStampFor(ctx, "plans", plan), userId);
}

type WorkItemLine = { _id: string; short_id: string; title: string; status: string };

const workItemLine = (item: any): WorkItemLine => ({ _id: item._id, short_id: item.short_id, title: item.title, status: item.status });

/** A plan as a session names it to this reader: null unless they may open the plan, whatever they are shown of the session. */
export async function planLineFor(ctx: AccessCtx, viewer: Id<"users">, plan: any): Promise<WorkItemLine | null> {
  return plan && (await canAccessPlan(ctx, viewer, plan)) ? workItemLine(plan) : null;
}

type SessionWork = { active_plan_id?: unknown; active_task_id?: unknown; plan_ids?: unknown[] };

/** The plans and the task a session works on, for its page: each only when this reader may open it, its id included. A
 *  link's reader gets none. */
export async function workItemsOverlay(ctx: AccessCtx, viewer: Id<"users"> | null, access: AccessLevel, session: SessionWork) {
  const none = { active_plan: null, active_task: null };
  if (!viewer || (access !== "owner" && access !== "team")) return none;
  if (!session.active_plan_id && !session.active_task_id && !session.plan_ids?.length) return none;
  const judge = await accessJudgeFor(ctx, viewer);
  const line = async (table: "plans" | "tasks", id: unknown): Promise<WorkItemLine | null> => {
    const item = id ? await ctx.db.get(id) : null;
    return item && (await judge(table, item)) ? workItemLine(item) : null;
  };
  const [active_plan, active_task, ...plans] = await Promise.all([
    line("plans", session.active_plan_id), line("tasks", session.active_task_id), ...(session.plan_ids ?? []).map((id) => line("plans", id)),
  ]);
  return { active_plan, active_task, active_plan_id: active_plan?._id, active_task_id: active_task?._id, plan_ids: session.plan_ids && plans.flatMap((p) => (p ? [p._id] : [])) };
}

/** Its ids alone, for a page that draws no title. */
export async function workIdsOverlay(ctx: AccessCtx, viewer: Id<"users"> | null, access: AccessLevel, session: SessionWork) {
  const { active_plan: _plan, active_task: _task, ...ids } = await workItemsOverlay(ctx, viewer, access, session);
  return ids;
}

// A signal is born with its stored key (signals.ingest), so the pure stamp is
// the whole answer.
export async function canAccessSignal(
  ctx: AccessCtx,
  userId: Id<"users">,
  signal: { user_id: Id<"users">; workspace: string },
): Promise<boolean> {
  return authorizedForCtx(ctx, accessStampFromDoc("signals", signal), userId);
}

// ── Owner-or-team: conversations (faithful, NOT oversimplified) ──
// Conversations do NOT use the plain owner-or-team rule above. team_id is
// routing — it's stamped even on private conversations — so "team member" alone
// is not enough. A teammate gets access only when the conversation is actually
// team-visible (is_private:false or a team_visibility override, AND the owner
// hasn't opted out of sharing). This is exactly the rule every conversation
// caller already enforces (comments.ts, messages.ts): `isOwner ||
// canTeamMemberAccess`. We route through privacy.ts so there is one source of
// truth for that nuance. The `shared`/share_token guest path is deliberately
// out of scope — it is a separate, unauthenticated access concern.
export async function canAccessConversation(
  ctx: AccessCtx,
  userId: Id<"users">,
  conversation: {
    _id?: Id<"conversations">;
    user_id: Id<"users">;
    owner_user_id?: Id<"users">;
    team_id?: Id<"teams">;
    is_private: boolean;
    team_visibility?: string;
    share_token?: string;
  },
): Promise<boolean> {
  return await canOwnerOrTeamAccess(ctx, userId, conversation);
}

/** The most sessions of other people one listing checks: each can cost several reads. */
export const CHECKED_CHILDREN_LIMIT = 500;

/**
 * The sessions nested under one its reader has open, as that reader is shown
 * them: those that open for them, and those with a link of their own (the rule
 * isSharedChildOf in conversations.ts follows). `children` come newest first;
 * past the limit, other people's older ones are left out.
 */
export async function childrenForReader(ctx: AccessCtx, viewerId: Id<"users"> | null, children: Doc<"conversations">[]): Promise<Doc<"conversations">[]> {
  const opens = viewerId ? conversationAccessMemo(ctx, viewerId) : null;
  let checked = 0;
  const shown = await Promise.all(children.map(async (c) => {
    if (c.share_token) return !isExpiredTemporary(c);
    if (!opens || (String(c.user_id) !== String(viewerId) && ++checked > CHECKED_CHILDREN_LIMIT)) return false;
    return opens(c);
  }));
  return children.filter((_, i) => shown[i]);
}

type AccessConversation = Parameters<typeof checkConversationAccess>[2];

// What a viewer's teams let them read of many conversations in one call
// (teamReadLevel for a member, "none" for anyone else): reads the viewer's
// membership once per team and each runner's once per team.
export function teamReadLevelMemo(ctx: AccessCtx, viewerId: Id<"users">): (conversation: AccessConversation) => Promise<TeamReadLevel> {
  const member = new Map<string, Promise<boolean>>();
  const runner = new Map<string, ReturnType<typeof getOwnerMembership>>();
  return async (conversation) => {
    if (!conversation.team_id || isExpiredTemporary(conversation as { temporary_expired_at?: number })) return "none";
    const team = String(conversation.team_id);
    let isMember = member.get(team);
    if (!isMember) member.set(team, (isMember = isTeamMember(ctx, viewerId, conversation.team_id)));
    if (!(await isMember)) return "none";
    const key = `${conversation.user_id}:${team}`;
    let membership = runner.get(key);
    if (!membership) runner.set(key, (membership = getOwnerMembership(ctx, conversation.user_id, conversation.team_id)));
    return teamReadLevelSync(conversation as any, effectiveMembershipVisibility(await membership, conversation.started_at));
  };
}

// checkConversationAccess(viewer, conv) !== "denied" for many conversations
// in one call (the inbox scan's escalated window): the team-content grant,
// the common one, goes through teamReadLevelMemo; a conversation it does not
// cover goes through checkConversationAccess itself, so the answer is always
// that one.
export function conversationAccessMemo(ctx: AccessCtx, viewerId: Id<"users">, teamLevel = teamReadLevelMemo(ctx, viewerId)): (conversation: AccessConversation) => Promise<boolean> {
  return async (conversation) => {
    if (isExpiredTemporary(conversation as { temporary_expired_at?: number })) return false;
    if (conversation.user_id.toString() === viewerId.toString()) return true;
    if ((await teamLevel(conversation)) === "content") return true;
    return (await checkConversationAccess(ctx, viewerId, conversation)) !== "denied";
  };
}

/** One reader's view of the rows other rows link to. A row someone may read can name a task, plan, project or session
 *  they may not: each link is judged on its own access, and what does not pass is null, as if it were not there. */
export type LinkReader = {
  may: (table: LinkTable, doc: any) => Promise<boolean>;
  /** The linked row, or null when it is gone or not this reader's to read. Read once per reader. */
  row: (table: LinkTable, id: unknown) => Promise<any | null>;
  /** The rows among `docs` this reader may read, in their order. */
  only: <T>(table: LinkTable, docs: T[]) => Promise<T[]>;
};
type LinkTable = "tasks" | "plans" | "projects" | "conversations";

/** `viewer`'s LinkReader: their memberships are read once, on the first link, so one reader serves a whole list. */
export function linkReaderFor(ctx: { db: any }, viewer: Id<"users">): LinkReader {
  let judge: ReturnType<typeof accessJudgeFor> | undefined;
  const reads = conversationAccessMemo(ctx, viewer);
  const rows = new Map<string, Promise<any | null>>();
  const may: LinkReader["may"] = async (table, doc) =>
    !!doc && (table === "conversations" ? await reads(doc) : await (await (judge ??= accessJudgeFor(ctx, viewer)))(table, doc));
  return {
    may,
    row: (table, id) => {
      if (!id) return Promise.resolve(null);
      const key = `${table}:${String(id)}`;
      if (!rows.has(key)) rows.set(key, ctx.db.get(id).then(async (doc: any) => ((await may(table, doc)) ? doc : null)));
      return rows.get(key)!;
    },
    only: async (table, docs) => {
      const ok = await Promise.all(docs.map((d) => may(table, d)));
      return docs.filter((_, i) => ok[i]);
    },
  };
}

// A CLI call names "this session" by its agent session uuid. The row's stored
// session_id can lag the live uuid — the daemon's rebind at link/resume time
// can lose (stranded task-run stub, cross-machine handover) — while the
// managed_sessions link the daemon also writes stays current. Resolve through
// both, then gate on conversation access. Returns null on miss or denial and
// never throws: for most callers the session is enrichment (a comment
// back-link, a team stamp) and a stale reference must never reject the write
// it rides on — those callers drop the link and keep the write. Callers whose
// whole point is the link (plan bind) throw on null themselves.
export async function resolveSessionConversation(
  ctx: AccessCtx,
  userId: Id<"users">,
  sessionRef: string,
): Promise<Doc<"conversations"> | null> {
  const direct = await ctx.db
    .query("conversations")
    .withIndex("by_session_id", (q: any) => q.eq("session_id", sessionRef))
    .first();
  if (direct && (await canAccessConversation(ctx, userId, direct))) return direct;
  // A conversation's own id: a run's runner holds its primary session that way, with no agent session behind it.
  const byId = ctx.db.normalizeId("conversations", sessionRef);
  const row = byId ? await ctx.db.get(byId) : null;
  if (row && (await canAccessConversation(ctx, userId, row))) return row;
  // Owner-scoped resolution, including the managed_sessions fallback.
  return await findConversationBySessionReference(ctx, sessionRef, userId);
}

/** Who may read a workflow run: whoever ran it, and anyone its workspace grants. */
export async function canReadRun(ctx: { db: any }, userId: Id<"users">, run: any): Promise<boolean> {
  if (String(run.user_id) === String(userId)) return true;
  return workspaceGrantsAccess(ctx, userId, await resolveWorkspaceKey(ctx, run));
}
