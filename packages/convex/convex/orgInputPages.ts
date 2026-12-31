// The analyzer inputs' paged table reads (orgInit.analysisInputs).
//
// Convex has no field projection: a query that wants a commit's file names is
// charged for its whole diff, and one execution may read 100 MB. On Union the
// inputs passed that limit on every call (ct-121353). So each table that grows
// with a workspace is read here a page at a time, every page a query of its
// own that stops at PAGE_BYTES and hands on only the fields the inputs use.
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { internalQuery } from "./functions";
import { rowsOfWorkspace } from "./data";
import { workspaceKey } from "./lib/access";
import { commitAreaPrefixes, type ActivityCommit } from "./lib/orgActivity";
import { ANALYSIS_CAPS, ANALYSIS_WINDOW_MS, LANDING_WINDOW_MS } from "./lib/orgAnalysisCaps";
import { unreadReason } from "./lib/orgCoverage";
import type { OrgScan } from "./org";
import { slimHealthTask, WORK_STATUSES, type WorkTasks } from "./orgHealth";
import { isActiveTask } from "@codecast/shared/tasks";
import { mapLimit } from "@codecast/shared/async";
import { extractRepoFromRemoteUrl, isRoomlessKey } from "@codecast/shared/contracts";
import { canReadCall } from "./lib/callReadAccess";
import type { InputCut, InputGaps, InputUnread } from "@codecast/shared/contracts/orgInputGaps";

type Ctx = { db: any };
export type InputOwner = { userId: Id<"users">; teamId?: Id<"teams"> };

export const PAGE_BYTES = 8 * 1024 * 1024;
export const PAGE_ROWS = 200;
/** Pages one read may take: a bound on the work, far above what the row caps need. */
export const MAX_PAGES = 100;

/** One table read. `since` is the window's start; rows come newest first. */
export type InputRead =
  | { table: "projects" }
  | { table: "docs" }
  /** By status, or the newest of any; `changed` takes those changed since, newest change first. */
  | { table: "plans"; status?: string; changed?: boolean; since: number }
  | { table: "tasks"; status?: string; since?: number }
  | { table: "decisions"; since: number }
  | { table: "calls"; since: number }
  /** The ids of the calls the caller may read and in which something was said. */
  | { table: "said_calls"; since: number }
  | { table: "routines"; member: string; status: string }
  /** `session_ids` are sessions whose commits count although the row names no team (a personal workspace). */
  | { table: "commits"; repository: string; since: number; session_ids?: string[] };
export type InputPage = { rows: any[]; cursor: string; done: boolean };
export type PageReader = (read: InputRead, cursor: string | null) => Promise<InputPage>;

/** A plan without its body, its timeline cut to what the inputs read: the
 *  window's decisions, and the newest entry for the plan's last word. */
function slimPlan(p: any, since: number) {
  const { body: _body, entries = [], decision_log = [], escalation_log: _escalations, ...rest } = p;
  const newest = entries.reduce((a: any, e: any) => (!a || (e.timestamp ?? 0) > (a.timestamp ?? 0) ? e : a), null);
  return {
    ...rest,
    entries: [
      ...entries.filter((e: any) => e.type === "decision" && (e.timestamp ?? 0) >= since),
      ...(newest ? [{ type: "last", timestamp: newest.timestamp }] : []),
    ],
    decision_log: decision_log.filter((e: any) => (e.timestamp ?? 0) >= since),
  };
}

/** Health's fields, and the parent: a plan's progress counts top level tasks. */
const taskRowOf = (t: any) => ({ ...slimHealthTask(t), ...(t.parent_id ? { parent_id: t.parent_id } : {}) });

function slimProject(p: any) {
  const { line_profile: _profile, line_trial: _trial, instructions: _instructions, ...rest } = p;
  return rest;
}

/** A commit as the activity, landing and people readings take it: the areas its files name, never the files. */
const slimCommit = (c: any): ActivityCommit => ({
  repository: c.repository, timestamp: c.timestamp, author_name: c.author_name, author_email: c.author_email,
  areas: commitAreaPrefixes(c.files), task_ids: (c.task_ids ?? []).map(String), branch: c.branch ?? null, sha: c.sha ?? null,
  message: (c.message ?? "").split("\n")[0].trim(),
});

/** Whether this workspace made a commit. A repository is shared ground:
 *  several workspaces can work in one checkout, and the commits table holds
 *  every author's. A row belongs here when the webhook stamped this team on
 *  it, or when the session that made it is routed to this workspace; a row
 *  that names neither is left out. Without this, four Union sessions in
 *  another product's checkout read as 301 commits of Union work with no
 *  project (2026-09-20). */
function commitOwnership(ctx: Ctx, owner: InputOwner, sessionIds: ReadonlySet<string>) {
  const known = new Map<string, boolean>();
  return async (c: any): Promise<boolean> => {
    if (c.team_id) return String(c.team_id) === String(owner.teamId ?? "");
    if (!c.conversation_id) return false;
    const key = String(c.conversation_id);
    if (sessionIds.has(key)) return true;
    if (!known.has(key)) {
      const conv: any = await ctx.db.get(c.conversation_id);
      known.set(key, !!conv && (owner.teamId ? String(conv.team_id ?? "") === String(owner.teamId) : !conv.team_id && String(conv.user_id) === String(owner.userId)));
    }
    return known.get(key)!;
  };
}

/** A call the caller may read and in which something was said. A cap over
 *  these never counts the huddles that ended before words: Union had 30 such
 *  rows in a month, and counted against the cap they pushed two weeks of real
 *  calls out of the read. */
async function isSaidCall(ctx: Ctx, userId: Id<"users">, t: any): Promise<boolean> {
  if (t.status !== "ended") return false;
  if (isRoomlessKey(t.room_key) && !t.rec_shared) return false;
  if (!t.summary && !(t.action_items ?? []).length && !(t.participants ?? []).length) return false;
  return canReadCall(ctx as any, userId, t);
}
/** A said call read by its id, null when the caller may no longer read it:
 *  the id came from an earlier query, and the call may have been unshared or
 *  moved to another team since. Every read of a call's words goes through here. */
export async function saidCallById(ctx: Ctx, userId: Id<"users">, teamId: Id<"teams">, id: Id<"transcripts">): Promise<any | null> {
  const t = await ctx.db.get(id);
  return t && String(t.team_id ?? "") === String(teamId) && (await isSaidCall(ctx, userId, t)) ? t : null;
}

/** One page of one read. A work item is kept by its access key, never by team_id. */
export async function readInputPage(ctx: Ctx, owner: InputOwner, read: InputRead, cursor: string | null): Promise<InputPage> {
  const { userId, teamId } = owner;
  const side = teamId ? "team" : "user";
  const byOwner = (q: any) => (teamId ? q.eq("team_id", teamId) : q.eq("user_id", userId));
  const indexed = (table: string, index: string, range: (q: any) => any) => ctx.db.query(table).withIndex(index, range);

  let query: any;
  switch (read.table) {
    case "projects":
    case "docs":
      query = indexed(read.table, `by_${side}_id`, byOwner);
      break;
    case "plans":
      if (read.changed) query = teamId ? indexed("plans", "by_team_updated", (q) => byOwner(q).gte("updated_at", read.since)) : indexed("plans", "by_workspace_updated", (q) => q.eq("workspace", workspaceKey({ type: "personal", userId })).gte("updated_at", read.since));
      else query = read.status ? indexed("plans", `by_${side}_status`, (q) => byOwner(q).eq("status", read.status)) : indexed("plans", `by_${side}_id`, byOwner);
      break;
    case "tasks":
      query = read.status ? indexed("tasks", `by_${side}_status`, (q) => byOwner(q).eq("status", read.status)) : indexed("tasks", `by_${side}_updated`, (q) => byOwner(q).gte("updated_at", read.since));
      break;
    case "decisions":
      query = indexed("session_decisions", "by_team_status_created", (q) => q.eq("team_id", teamId).eq("status", "answered").gte("created_at", read.since));
      break;
    case "calls":
    case "said_calls":
      query = indexed("transcripts", "by_team_started", (q) => q.eq("team_id", teamId).gte("started_at", read.since));
      break;
    case "routines":
      query = indexed("agent_tasks", "by_user_status", (q) => q.eq("user_id", read.member).eq("status", read.status));
      break;
    case "commits":
      query = indexed("commits", "by_repository_timestamp", (q) => q.eq("repository", read.repository).gte("timestamp", read.since));
      break;
  }
  const page = await query.order("desc").paginate({ numItems: PAGE_ROWS, cursor, maximumBytesRead: PAGE_BYTES });

  let rows: any[] = page.page;
  if (read.table === "projects" || read.table === "docs" || read.table === "plans" || read.table === "tasks") {
    rows = await rowsOfWorkspace(ctx, owner, rows);
  }
  switch (read.table) {
    case "projects": rows = rows.map(slimProject); break;
    case "docs": rows = rows.map((d) => ({ _id: d._id, doc_type: d.doc_type, archived_at: d.archived_at })); break;
    case "plans": rows = rows.map((p) => slimPlan(p, read.since)); break;
    case "tasks": rows = rows.filter(isActiveTask).map(taskRowOf); break;
    case "decisions": rows = rows.map((d) => ({ conversation_id: d.conversation_id, answered_by: d.answered_by })); break;
    case "calls": rows = rows.map((c) => ({ started_by: c.started_by, recorded_people: c.recorded_people })); break;
    case "said_calls": {
      const said: any[] = [];
      for (const c of rows) if (await isSaidCall(ctx, userId, c)) said.push({ _id: c._id });
      rows = said;
      break;
    }
    case "routines":
      rows = rows.filter((t) => t.schedule_type !== "once" && t.originating_conversation_id)
        .map((t) => ({ originating_conversation_id: t.originating_conversation_id, schedule_type: t.schedule_type, short_id: t.short_id, title: t.title, interval_ms: t.interval_ms }));
      break;
    case "commits": {
      const ours = commitOwnership(ctx, owner, new Set(read.session_ids ?? []));
      const kept: any[] = [];
      for (const c of rows) if (await ours(c)) kept.push(slimCommit(c));
      rows = kept;
      break;
    }
  }
  return { rows, cursor: page.continueCursor, done: page.isDone };
}

/** Pages of one read until its cap or its end. `more` says rows past the cap exist. */
export async function readAllPages(page: PageReader, read: InputRead, cap: number, maxPages: number = MAX_PAGES): Promise<{ rows: any[]; more: boolean }> {
  const rows: any[] = [];
  let cursor: string | null = null;
  for (let n = 0; n < maxPages; n++) {
    const got: InputPage = await page(read, cursor);
    rows.push(...got.rows);
    if (rows.length > cap) return { rows: rows.slice(0, cap), more: true };
    if (got.done) return { rows, more: false };
    cursor = got.cursor;
  }
  return { rows, more: true };
}

/** The pages read in this process: tests and server side callers of one small workspace. */
export const pagesInProcess = (ctx: Ctx, owner: InputOwner): PageReader => (read, cursor) => readInputPage(ctx, owner, read, cursor);

/** The org scan (org.collectOrgSessions) as the readings outside a query take it. */
export type SlimSession = {
  _id: string; state: string; updated_at: number | null; user_id: string; owner_user_id: string | null;
  project_path: string | null; repo: string | null; git_root: string | null;
  project_id: string | null; active_plan_id: string | null; active_task_id: string | null;
};
export type SlimScan = { member_ids: string[]; memberships: any[]; roles: any[]; truncated: boolean; sessions: SlimSession[] };
export function slimScanOf(scan: OrgScan): SlimScan {
  const idOf = (x: unknown) => (x ? String(x) : null);
  return {
    member_ids: scan.memberIds.map(String),
    memberships: scan.memberships,
    roles: scan.roles,
    truncated: scan.truncated,
    sessions: Array.from(scan.sessions.values()).map(({ session, raw }) => ({
      _id: String(session._id), state: session.state, updated_at: session.updated_at ?? null,
      user_id: String(raw.user_id), owner_user_id: idOf(session.owner_user_id ?? raw.user_id),
      project_path: session.project_path ?? null, repo: extractRepoFromRemoteUrl(raw.git_remote_url) ?? null, git_root: raw.git_root ?? null,
      project_id: idOf(raw.project_id), active_plan_id: idOf(raw.active_plan_id), active_task_id: idOf(raw.active_task_id),
    })),
  };
}

/** What the reads could not give, collected as they run (contracts/orgInputGaps). */
export class GapLog implements InputGaps {
  cut: InputCut[] = [];
  unread: InputUnread[] = [];
  /** A read, or `fallback` with the section named as not read: one failure never sinks the rest. */
  async read<T, F>(section: string, run: () => Promise<T>, fallback: F): Promise<T | F> {
    try {
      return await run();
    } catch (e) {
      this.unread.push({ section, reason: unreadReason(e) });
      return fallback;
    }
  }
  /** The rows of a paged read up to its cap, null when it failed. */
  async pages(page: PageReader, section: string, read: InputRead, cap: number): Promise<{ rows: any[]; more: boolean } | null> {
    const got = await this.read(section, () => readAllPages(page, read, cap), null);
    if (got?.more) this.cut.push({ section, read: got.rows.length });
    return got;
  }
}

/** The work items every reading shares. A null table was not read.
 *  `scope_plans` are the plans the roles' clocks run on: every one in hand and
 *  those changed in the window. `changes_read_since` is how far back every
 *  changed task and plan was read: the window's start, or later when a cap
 *  stopped the read. */
export type WorkRows = { projects: any[] | null; plans: any[] | null; open_plans: any[] | null; docs: any[] | null; work: WorkTasks | null; scope_plans: any[] | null; changes_read_since: number | null; truncated: { projects: boolean; plans: boolean; tasks: boolean; docs: boolean } };
export async function readWorkRows(page: PageReader, now: number, gaps: GapLog): Promise<WorkRows> {
  const since = now - ANALYSIS_WINDOW_MS;
  const [projects, plans, active, draft, changed, docs, recent, ...open] = await Promise.all([
    gaps.pages(page, "projects", { table: "projects" }, ANALYSIS_CAPS.projects),
    gaps.pages(page, "newest plans", { table: "plans", since }, ANALYSIS_CAPS.plans),
    gaps.pages(page, "active plans", { table: "plans", status: "active", since }, ANALYSIS_CAPS.open_plans),
    gaps.pages(page, "draft plans", { table: "plans", status: "draft", since }, ANALYSIS_CAPS.open_plans),
    gaps.pages(page, "plans changed in the window", { table: "plans", changed: true, since }, ANALYSIS_CAPS.open_plans),
    gaps.pages(page, "docs", { table: "docs" }, ANALYSIS_CAPS.docs),
    gaps.pages(page, "tasks changed in the window", { table: "tasks", since }, ANALYSIS_CAPS.tasks),
    ...WORK_STATUSES.map((status) => gaps.pages(page, `${status} tasks`, { table: "tasks", status }, ANALYSIS_CAPS.tasks)),
  ]);
  // The tasks are one set: with a status missing, every count over them would be wrong.
  const read = [...open, recent];
  const byId = new Map<string, any>();
  for (const r of read) for (const t of r?.rows ?? []) if (!byId.has(String(t._id))) byId.set(String(t._id), t);
  const truncated = Object.fromEntries([...WORK_STATUSES, "recent"].map((k, i) => [k, !!read[i]?.more]));
  const work: WorkTasks | null = read.every(Boolean) ? { tasks: Array.from(byId.values()), truncated, any_truncated: Object.values(truncated).some(Boolean) } : null;
  // Every open plan, and the newest of any status for the done plans a live
  // task may still work under. The newest 200 alone hid every plan older than
  // the 200th: on Union six landed plans from June and July never reached the
  // stale list, so no run could close them (2026-09-21).
  const plansById = new Map<string, any>();
  for (const r of [active, draft, plans]) for (const p of r?.rows ?? []) if (!plansById.has(String(p._id))) plansById.set(String(p._id), p);
  const openPlans = active && draft && plans ? Array.from(plansById.values()) : null;
  // Both reads come newest change first, so one that stopped has every change after its last row.
  const reachOf = (r: { rows: any[]; more: boolean }) => (r.more ? r.rows.at(-1)?.updated_at ?? now : since);
  return {
    projects: projects?.rows ?? null, plans: plans?.rows ?? null, docs: docs?.rows ?? null, work,
    open_plans: openPlans,
    scope_plans: openPlans && changed ? [...openPlans, ...changed.rows.filter((p) => !plansById.has(String(p._id)))] : null,
    changes_read_since: recent && changed ? Math.max(reachOf(recent), reachOf(changed)) : null,
    truncated: { projects: !!projects?.more, plans: !!plans?.more, tasks: !!work?.any_truncated, docs: !!docs?.more },
  };
}

/** Work items asked for by id. */
export type ScopeIds = { projects: string[]; plans: string[]; tasks: string[] };
export type ScopeRows = { projects: string[]; plans: any[]; tasks: any[] };
const scopePlanOf = (p: any) => ({ _id: p._id, project_id: p.project_id, updated_at: p.updated_at, _creationTime: p._creationTime });
/** The items of this workspace among those ids, and the plan each task found hangs under. */
export async function readScopeRows(ctx: Ctx, owner: InputOwner, ids: ScopeIds): Promise<ScopeRows> {
  const read = async (table: string, wanted: string[]): Promise<any[]> => {
    const known = wanted.map((id) => ctx.db.normalizeId(table, id)).filter(Boolean);
    return rowsOfWorkspace(ctx, owner, (await Promise.all(known.map((id) => ctx.db.get(id)))).filter(Boolean));
  };
  const projects = await read("projects", ids.projects);
  const tasks = (await read("tasks", ids.tasks)).filter(isActiveTask);
  const under = tasks.filter((t) => !t.project_id && t.plan_id).map((t) => String(t.plan_id));
  const plans = await read("plans", Array.from(new Set([...ids.plans, ...under])));
  return { projects: projects.map((p) => String(p._id)), plans: plans.map(scopePlanOf), tasks: tasks.map(taskRowOf) };
}

/** Each repository's commits, read once over the landing's three months: the
 *  activity takes the window's newest of them, the landing search all. */
export type RepoCommits = { recent: ActivityCommit[] | null; landing: ActivityCommit[]; landing_truncated: boolean };
export async function readRepoCommits(page: PageReader, repos: string[], now: number, gaps: GapLog, sessionIds?: string[], perRepo: number = ANALYSIS_CAPS.landing_commits_per_repo): Promise<RepoCommits> {
  const windowStart = now - ANALYSIS_WINDOW_MS;
  const out: RepoCommits = { recent: [], landing: [], landing_truncated: false };
  const reads = await mapLimit(repos, 4, (repository) => gaps.pages(page, `commits of ${repository} (90 days)`, { table: "commits", repository, since: now - LANDING_WINDOW_MS, session_ids: sessionIds }, perRepo));
  reads.forEach((got, i) => {
    if (!got) { out.recent = null; out.landing_truncated = true; return; }
    out.landing.push(...got.rows);
    if (got.more) out.landing_truncated = true;
    const inWindow = got.rows.filter((c) => c.timestamp >= windowStart);
    const kept = inWindow.slice(0, ANALYSIS_CAPS.activity_commits_per_repo);
    // A read that stopped inside the window leaves out more than it saw: no count then.
    if (inWindow.length > kept.length) gaps.cut.push({ section: `activity of ${repos[i]} (30 days of commits)`, read: kept.length, ...(got.more && inWindow.length === got.rows.length ? {} : { left_out: inWindow.length - kept.length }) });
    out.recent?.push(...kept);
  });
  return out;
}

/** The live recurring routines of each member, by the session each wakes. */
export async function readRoutines(page: PageReader, memberIds: string[], gaps: GapLog): Promise<any[]> {
  const asks = memberIds.flatMap((member) => ["scheduled", "running"].map((status) => ({ member, status })));
  const reads = await mapLimit(asks, 6, ({ member, status }) => gaps.pages(page, `${status} triggers of one member`, { table: "routines", member, status }, ANALYSIS_CAPS.routines_per_member));
  return reads.flatMap((r) => r?.rows ?? []);
}

/** One page in a query of its own. Internal: the caller was checked by the action that asks. */
export const page = internalQuery({
  args: { user_id: v.id("users"), team_id: v.optional(v.id("teams")), read: v.any(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args): Promise<InputPage> => readInputPage(ctx, { userId: args.user_id, teamId: args.team_id }, args.read as InputRead, args.cursor),
});
