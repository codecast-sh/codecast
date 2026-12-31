// What one priorities pass reads (priorityPassRun.ts runs it): for one person
// in one workspace, where their cursor stands and what they touched since.
//
// Every run leaves one priority_pass_runs row, and the furthest cursor_at
// among the recent rows is where the next run starts (runs finish out of
// order). Sessions are read oldest first: when more moved than one prompt
// holds, the run reads as many as fit and the next run reads the rest.

import { v } from "convex/values";
import { internalQuery } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { canAccessPullRequest, prStatusFor, readsPullRequestsOf } from "./lib/access";
import { parseWorkspaceKey } from "./lib/accessKeys";
import { placedAcrossWorkspaces, sessionVisibility, type SessionVisibility } from "./lib/prioritySessionVisibility";
import { callSegments, listenerFreed, passReadsCall } from "./priorityCallReads";
import { sessionRun } from "./lib/prioritySessionGate";
import { isStandingSession } from "./lib/orgOwnership";
import { notMaterial } from "./lib/priorityFixSessions";
import { isWorker, personTyped } from "./lib/priorityPassSchedule";
import { refsOf } from "./lib/priorityRefs";
import { isRunLog } from "@codecast/shared/contracts";
import { isCriticalTask } from "@codecast/shared/contracts/priorities";
import { PLAN_TASKS_READ } from "./lib/priorityLinks";
import { pinsAsRead } from "./lib/roleDocs";
import { vendorRefusalFromDb } from "./lib/vendorGuard";
import { PRIORITY_PASS_CAPS, type PassCall, type PassCorrection, type PassLinkedTask, type PassPlan, type PassPlanRef, type PassPriority, type PassSession, type PassTask, type PassUnfiled, type PriorityPassInput } from "./lib/priorityPass";
import { passMayTier } from "./lib/priorityTaskTier";
import { leavesNoMemory } from "./lib/searchSelf";

export const DAY = 86_400_000;
export const MINUTE = 60_000;
/** A first pass reads this far back. */
export const FIRST_PASS_WINDOW_MS = 14 * DAY;
/**
 * A typed message is stamped with its client time and can land minutes after
 * it: a pass reads only up to LATE_MARGIN_MS ago, and re-reads OVERLAP_MS below
 * its cursor for rows that landed since. A row that lands later than that
 * (an offline sync hours on) falls below the cursor and is not read.
 */
export const LATE_MARGIN_MS = 5 * MINUTE;
export const OVERLAP_MS = 10 * MINUTE;
/** The oldest typed messages and pin events a probe reads (each). A typed message holds up to 8 KB: this keeps it far under the read limit. */
const ACTIVITY_READ = 1_000;
/** The sessions touched earliest that one pass reads; the prompt may fit fewer. A pass reads activity until this many sessions, not a count of rows. */
const SESSIONS_READ = 50; // 88 in one chunk overflowed the reply's 16k-token limit in calibration (Nov 25)
/** The most typed messages and pin events one pass scans, together, while it collects its sessions: a guard on the read limit. */
const ACTIVITY_SCAN = 2_000;
const TASKS_PER_SESSION = 12;
const PR_LINKS_PER_SESSION = 10;
/** The workflow runs one session started read for their task and pull request. */
const RUNS_PER_SESSION = 10;
/** Pull request rows one pass loads beyond what sessions fold: a row carries its files and can reach 1 MB. */
const PR_ROWS_READ = 8;
/** Repositories of its sessions' runs one pass asks about; it loads a pull request row or two for each. */
const PR_REPOSITORIES_READ = 6;
const PRIORITIES_READ = 200;
/** The newest calls one pass looks through for the ones the person was in; the prompt keeps fewer (PRIORITY_PASS_CAPS.calls). */
const CALLS_READ = 30;
/** Tasks made from one call read for the ones assigned to the person. */
const CALL_TASKS_READ = 50;
/** A line shorter than this many words ("Yeah", "Okay", "Mhm") says nothing about their work. */
const CALL_LINE_MIN_WORDS = 4;
/** A call started this long before the cursor can still have ended after it. */
const CALL_LONGEST_MS = DAY;
const INITIATIVES_READ = 200;
/** Unfiled rows one pass reads, newest first; the prompt keeps fewer (PRIORITY_PASS_CAPS.unfiled), past those filed since. */
const UNFILED_READ = 200;
/** The newest runs read for the cursor and the failures in a row. */
const RECENT_RUNS = 30;

export type PassInputs = {
  input: PriorityPassInput;
  /** Every session name the input uses, to its conversation: applyPlan and the replays resolve a name here, never by short id (sessionNames). */
  conversations: Record<string, Id<"conversations">>;
  /** Where this run started reading. */
  cursor_at: number;
  /** More moved since the cursor than was read: another run picks it up. */
  more: boolean;
  /** Where the cursor goes when every returned session is read. */
  read_to: number;
  /** Sessions a priority here still holds that have left this workspace (made private, moved): applyPlan lets them go. A teammate's session started on one (lib/priorityLinks linkFromStart) stays while it counts here. */
  strays: Id<"conversations">[];
  /** The pending corrections the input holds: applyPlan marks them applied. */
  corrections: Id<"priority_corrections">[];
  /** Pending ones no prompt can hold (older than all it read, or their priority gone): applyPlan marks them applied as superseded. */
  superseded: Id<"priority_corrections">[];
};

/** `base`, or the shortest longer prefix of `own` that no rival id starts with. */
function longerThanRivals(base: string, own: string, rivals: string[]): string {
  if (!rivals.length) return base;
  for (let n = base.length + 1; n < own.length; n++) if (!rivals.some((id) => id.startsWith(own.slice(0, n)))) return own.slice(0, n);
  return own;
}

/**
 * Names the conversations one pass input shows: each by its short id, or, when
 * one named before it shares that short id (about a quarter of sessions share
 * theirs with some conversation, often a workflow station agent of the same
 * person), by the shortest longer prefix of its id. `ids` maps every name back
 * to its conversation.
 */
export function sessionNames() {
  const ids: Record<string, Id<"conversations">> = {};
  const named = new Map<string, { name: string; short: string }>();
  const name = async (conv: Doc<"conversations">): Promise<string> => {
    const own = String(conv._id);
    const had = named.get(own);
    if (had) return had.name;
    if (!conv.short_id) {
      named.set(own, { name: own, short: own });
      ids[own] = conv._id;
      return own;
    }
    const short = conv.short_id;
    const rivals = [...named].filter(([, n]) => n.short === short).map(([id]) => id);
    const out = longerThanRivals(short, own, rivals);
    named.set(own, { name: out, short });
    ids[out] = conv._id;
    return out;
  };
  return { ids, name };
}
/**
 * A session one of `ownerId`'s priorities here holds that has left this workspace (made private, moved), the person's
 * own or a teammate's: the pass lets it go. One of the owner's own placed here on purpose from another workspace
 * (placedAcrossWorkspaces) is no stray: it stays.
 */
export const strayFrom = async (vis: SessionVisibility, conv: Doc<"conversations">, workspace: string, ownerId: Id<"users">) =>
  !placedAcrossWorkspaces(conv, ownerId, workspace) && (await vis.workspaceOf(conv)) !== workspace;

/** The person's own session, counting in this workspace (lib/prioritySessionVisibility: its team's only while listed there). */
export const inWorkspace = async (vis: SessionVisibility, conv: Doc<"conversations">, userId: Id<"users">, workspace: string) =>
  String(conv.user_id) === String(userId) && (await vis.workspaceOf(conv)) === workspace;

/** Whether the pass may read a session in `workspace`: not when its team's data may not go to the model vendor, and not when it ran without memory (agents read what the pass writes, lib/noMemory.ts). One read per team per call of vendorReadable. */
export function vendorReadable(ctx: { db: any }, workspace: string): (conv: Doc<"conversations">) => Promise<boolean> {
  const refusals = new Map<string, boolean>();
  return async (conv) => {
    if (leavesNoMemory(conv)) return false;
    const key = String(conv.team_id ?? "");
    if (!refusals.has(key)) refusals.set(key, (await vendorRefusalFromDb(ctx, { workspace, conversationId: conv._id }, "anthropic")) !== null);
    return !refusals.get(key);
  };
}

/**
 * A session filed across workspaces (placedAcrossWorkspaces) onto a priority outside `workspace`: that pass neither
 * reads nor moves it. Read from where its priority is now, since the session may since have moved into the
 * priority's own workspace, where its own pass reads it again.
 */
export async function filedAcrossFrom(ctx: { db: any }, conv: Doc<"conversations">, workspace: string): Promise<boolean> {
  if (!conv.priority_across || !conv.priority_id) return false;
  const held: Doc<"priorities"> | null = await ctx.db.get(conv.priority_id);
  return !!held && held.workspace !== workspace;
}

/**
 * A call listener's run. It shares the pass's table and its daily spend, and is no pass: it reads no
 * session activity, so it moves no cursor, holds no reservation and supersedes no plan.
 */
export const isListen = (r: Pick<Doc<"priority_pass_runs">, "transcript_id">): boolean => r.transcript_id !== undefined;

/** The pair's newest passes (no listener run, isListen) by start, newest first; runs started in one millisecond in creation order (the index's own tie-break). */
export const recentRuns = (ctx: { db: any }, userId: Id<"users">, workspace: string): Promise<Doc<"priority_pass_runs">[]> =>
  ctx.db
    .query("priority_pass_runs")
    .withIndex("by_user_workspace_started", (q: any) => q.eq("user_id", userId).eq("workspace", workspace))
    .order("desc")
    .filter((q: any) => q.eq(q.field("transcript_id"), undefined))
    .take(RECENT_RUNS);

/**
 * The pair's cursor: the furthest any recent settled run read (runs finish out
 * of order, so the newest started is not always the furthest), and when the
 * last run to apply a plan there started (else the first to reach it): rows
 * that landed before then were read. A running reservation is no position.
 */
export async function cursorState(ctx: { db: any }, userId: Id<"users">, workspace: string): Promise<{ cursor_at: number; set_at: number } | null> {
  const settled = (await recentRuns(ctx, userId, workspace)).filter((r) => r.status !== "running");
  if (!settled.length) return null;
  const cursor_at = Math.max(...settled.map((r) => r.cursor_at));
  const there = settled.filter((r) => r.cursor_at === cursor_at);
  const ok = there.filter((r) => r.status === "ok");
  const set_at = ok.length ? Math.max(...ok.map((r) => r.started_at)) : Math.min(...there.map((r) => r.started_at));
  return { cursor_at, set_at };
}

/** Where a session's activity in a read starts: its first row past the cursor (a late row below it counts as at the cursor). */
export const firstAfter = (s: { typed: Array<{ at: number }>; pin_events: Array<{ at: number }> }, cursor: number): number =>
  Math.min(...[...s.typed, ...s.pin_events].map((r) => Math.max(r.at, cursor)));

export async function cursorFor(ctx: { db: any }, userId: Id<"users">, workspace: string, now: number): Promise<number> {
  return (await cursorState(ctx, userId, workspace))?.cursor_at ?? now - FIRST_PASS_WINDOW_MS;
}

/**
 * The person's typed messages and pin events in (since, until], oldest first,
 * and how far that read is complete (`read_to`). When either list fills its
 * limit, both stop short of where it stopped.
 */
export async function activitySince(ctx: { db: any }, userId: Id<"users">, since: number, until: number, limit = ACTIVITY_READ) {
  let sends: Doc<"user_sends">[] = await ctx.db
    .query("user_sends")
    .withIndex("by_user_timestamp", (q: any) => q.eq("user_id", userId).gt("timestamp", since).lte("timestamp", until))
    .take(limit);
  let pins: Doc<"thread_state_events">[] = await ctx.db
    .query("thread_state_events")
    .withIndex("by_user_at", (q: any) => q.eq("user_id", userId).gt("at", since).lte("at", until))
    .take(limit);
  const horizon = Math.min(sends.length === limit ? sends[limit - 1].timestamp : Infinity, pins.length === limit ? pins[limit - 1].at : Infinity);
  if (horizon !== Infinity) {
    sends = sends.filter((s) => s.timestamp < horizon);
    pins = pins.filter((p) => p.at < horizon);
  }
  const asRead = pinsAsRead(ctx);
  return { sends, pins: await Promise.all(pins.map(asRead)), more: horizon !== Infinity, read_to: horizon !== Infinity ? horizon - 1 : until };
}

/**
 * The workflow runs a session started (by then, for `asOf`): their stations
 * are never pass input (lib/priorityFixSessions), so the session that started
 * a run carries the run's task and pull request.
 */
async function startedRuns(ctx: { db: any }, conv: Doc<"conversations">, asOf?: number): Promise<Doc<"workflow_runs">[]> {
  return await ctx.db
    .query("workflow_runs")
    .withIndex("by_spawner", (q: any) => (asOf === undefined ? q.eq("spawner_conversation_id", conv._id) : q.eq("spawner_conversation_id", conv._id).lte("_creationTime", asOf)))
    .order("desc")
    .take(RUNS_PER_SESSION);
}

/**
 * The tasks a session links (the association rail, the tasks it filed, the
 * tasks of the workflow runs it started, its active task), in this
 * workspace. `asOf` keeps only the links, filings and runs made by then, each
 * with its status as it stood then, and leaves out the active task, whose
 * binding time is not kept.
 */
export async function sessionTasks(ctx: { db: any }, conv: Doc<"conversations">, workspace: string, asOf?: number, runs?: Doc<"workflow_runs">[], plans?: Set<string>, owner?: Id<"users">): Promise<PassTask[]> {
  const by = (row: { _creationTime: number }) => asOf === undefined || row._creationTime <= asOf;
  const ids = new Set<string>();
  const rail = await ctx.db.query("entity_conversations").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conv._id)).take(50);
  for (const row of rail) if (row.entity_type === "task" && by(row)) ids.add(String(row.entity_id));
  const filed = await ctx.db.query("tasks").withIndex("by_created_from_conversation", (q: any) => q.eq("created_from_conversation", conv._id)).take(TASKS_PER_SESSION);
  for (const t of filed) if (by(t)) ids.add(String(t._id));
  for (const run of runs ?? (await startedRuns(ctx, conv, asOf))) {
    const task = run.task_id ?? (run.change_id && ((await ctx.db.get(run.change_id)) as Doc<"code_changes"> | null)?.task_id);
    if (task) ids.add(String(task));
  }
  if (conv.active_task_id && asOf === undefined) ids.add(String(conv.active_task_id));
  const out: PassTask[] = [];
  for (const raw of ids) {
    if (out.length >= TASKS_PER_SESSION) break;
    const id = ctx.db.normalizeId("tasks", raw);
    const t: Doc<"tasks"> | null = id ? await ctx.db.get(id) : null;
    if (!t || t.workspace !== workspace) continue;
    out.push({ short_id: t.short_id, title: t.title, status: asOf === undefined ? t.status : await taskStatusAsOf(ctx, t, asOf), priority: t.priority, ...(await fixedFor(ctx, t, owner)) });
    if (t.plan_id) plans?.add(String(t.plan_id));
  }
  return out;
}

/** A task's priority shown as standing wherever the pass may not change it for `owner` (passMayTier); a canceled one is never tiered. */
async function fixedFor(ctx: { db: any }, t: Doc<"tasks">, owner: Id<"users"> | string | undefined): Promise<{ person_chose?: true }> {
  return owner !== undefined && t.status !== "dropped" && !(await passMayTier(ctx, t, owner)) ? { person_chose: true } : {};
}

/** The most plans one session shows. */
const PLANS_PER_SESSION = 3;

/** The plans a session shows (its tasks' plans, and the plan it is bound to on a live pass, whose binding time is not kept), in this workspace. */
async function sessionPlans(ctx: { db: any }, conv: Doc<"conversations">, workspace: string, ids: Set<string>, asOf?: number): Promise<PassPlanRef[]> {
  if (conv.active_plan_id && asOf === undefined) ids.add(String(conv.active_plan_id));
  const out: PassPlanRef[] = [];
  for (const raw of ids) {
    if (out.length >= PLANS_PER_SESSION) break;
    const id = ctx.db.normalizeId("plans", raw);
    const plan: Doc<"plans"> | null = id ? await ctx.db.get(id) : null;
    if (plan?.short_id && plan.workspace === workspace) out.push({ short_id: plan.short_id, title: plan.title, status: plan.status });
  }
  return out;
}

/**
 * A task's status at `at`: what its last status change by then set, else what
 * the first later change moved it from. Reads the task's whole history (one
 * task's edits, tens to hundreds of rows) and orders by `created_at`, which an
 * import can stamp out of insertion order.
 */
async function taskStatusAsOf(ctx: { db: any }, task: Doc<"tasks">, at: number): Promise<Doc<"tasks">["status"]> {
  let before: Doc<"task_history"> | null = null;
  let after: Doc<"task_history"> | null = null;
  for await (const h of ctx.db.query("task_history").withIndex("by_task_id", (q: any) => q.eq("task_id", task._id)) as AsyncIterable<Doc<"task_history">>) {
    if (h.field !== "status") continue;
    if (h.created_at <= at) { if (!before || h.created_at >= before.created_at) before = h; }
    else if (!after || h.created_at < after.created_at) after = h;
  }
  return ((before ? before.new_value : after?.old_value) ?? task.status) as Doc<"tasks">["status"];
}

/**
 * The pull requests a session links: the one it shepherds (folded on the row,
 * no read), then those of the workflow runs it started (on the run, one question for each repository;
 * merged once the run merged it), then its linked rows, its own commits
 * first, while the pass's row budget lasts. `asOf` keeps only the pull
 * requests opened and linked by then, merged only if they had merged by
 * then; the folded one is current, so a replay reads it through its link.
 * Only those `viewer`, whose pass it is, may read.
 */
async function sessionPrs(ctx: { db: any }, viewer: Id<"users">, conv: Doc<"conversations">, budget: { left: number; seen: Map<string, { ref: string; merged: boolean } | null>; repositories: Map<string, boolean> }, runs: Doc<"workflow_runs">[], asOf?: number) {
  const out = new Map<string, { ref: string; merged: boolean }>();
  const own = asOf === undefined ? await prStatusFor(ctx, viewer, conv) : null;
  if (own) out.set(String(own.pr_id), { ref: `${own.repository}#${own.number}`, merged: own.state === "merged" });
  for (const run of runs) {
    if (!run.pr || (asOf !== undefined && run.pr.at > asOf)) continue;
    const ref = `${run.pr.repository}#${run.pr.number}`;
    const asked = `${run.pr.repository}|${run.user_id}`;
    if (!budget.repositories.has(asked)) budget.repositories.set(asked, budget.repositories.size < PR_REPOSITORIES_READ && (await readsPullRequestsOf(ctx, viewer, run.pr.repository, run.user_id)));
    if (!budget.repositories.get(asked)) continue;
    if (!out.get(`run:${ref}`)?.merged) out.set(`run:${ref}`, { ref, merged: !!run.merge && (asOf === undefined || run.merge.at <= asOf) });
  }
  const links = await ctx.db.query("pull_request_sessions").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conv._id)).take(PR_LINKS_PER_SESSION);
  links.sort((a: any, b: any) => Number(b.tier === "committed") - Number(a.tier === "committed"));
  for (const link of links) {
    const key = String(link.pull_request_id);
    if (out.has(key) || (asOf !== undefined && link._creationTime > asOf)) continue;
    let pr = budget.seen.get(key);
    if (pr === undefined) {
      if (budget.left <= 0) break;
      budget.left--;
      const row: Doc<"pull_requests"> | null = await ctx.db.get(link.pull_request_id);
      pr = !row || !(await canAccessPullRequest(ctx, viewer, row)) || (asOf !== undefined && row.created_at > asOf) ? null : { ref: `${row.repository}#${row.number}`, merged: asOf === undefined ? row.state === "merged" : (row.merged_at ?? Infinity) <= asOf };
      budget.seen.set(key, pr);
    }
    if (pr) out.set(key, pr);
  }
  // One per pull request: a run's and a link's may name the same one, and either may have seen it merge.
  const byRef = new Map<string, { ref: string; merged: boolean }>();
  for (const pr of out.values()) if (!byRef.get(pr.ref)?.merged) byRef.set(pr.ref, pr);
  return [...byRef.values()];
}

/** A priority's short id by its id, one read each per call. */
function shortIds(ctx: { db: any }) {
  const seen = new Map<string, Promise<string | null>>();
  return (id: Id<"priorities">): Promise<string | null> => {
    const key = String(id);
    if (!seen.has(key)) seen.set(key, ctx.db.get(id).then((p: Doc<"priorities"> | null) => p?.short_id ?? null));
    return seen.get(key)!;
  };
}

/** Where the person (or a known link) put a session and which priorities they said it is not part of, as the pass shows them. A classifier's filing is a first guess the pass may revise, so it shows as the pass's own. */
async function personLinks(conv: Doc<"conversations">, shortId: (id: Id<"priorities">) => Promise<string | null>): Promise<Pick<PassSession, "placed" | "not_for">> {
  const out: Pick<PassSession, "placed" | "not_for"> = {};
  const by = conv.priority_set_by;
  const placedOn = (by === "person" || by === "link") && conv.priority_id ? await shortId(conv.priority_id) : null;
  if (placedOn) out.placed = { priority: placedOn, ...(by === "link" ? { by } : {}) };
  const not: string[] = [];
  for (const id of conv.priority_not ?? []) {
    const short = await shortId(id);
    if (short) not.push(short);
  }
  if (not.length) out.not_for = not;
  return out;
}

/** The most older pending corrections one pass marks superseded; a later pass takes the rest. */
const SUPERSEDED_READ = 200;

/**
 * The person's corrections in the workspace the pass reads, newest
 * PRIORITY_PASS_CAPS.corrections, oldest first, and the pending ones the
 * pass turns applied when it succeeds: those it read, those whose priority is
 * gone, and those older than every correction it read. A prompt only ever
 * holds the newest ones, so an older correction can never reach a pass: left
 * pending, it would put the pair in the sweep forever. It counts as
 * superseded by the newer ones the pass read (`superseded`, apart from the
 * ones a prompt holds), and stays listed as applied.
 */
async function correctionsFor(ctx: { db: any }, userId: Id<"users">, workspace: string, shortId: (id: Id<"priorities">) => Promise<string | null>): Promise<{ input: PassCorrection[]; pending: Id<"priority_corrections">[]; superseded: Id<"priority_corrections">[] }> {
  const rows: Doc<"priority_corrections">[] = await ctx.db
    .query("priority_corrections")
    .withIndex("by_user_workspace_created", (q: any) => q.eq("user_id", userId).eq("workspace", workspace))
    .order("desc")
    .filter((q: any) => q.eq(q.field("deleted_at"), undefined))
    .take(PRIORITY_PASS_CAPS.corrections);
  const input: PassCorrection[] = [];
  const pending: Id<"priority_corrections">[] = [];
  const superseded: Id<"priority_corrections">[] = [];
  for (const c of rows.reverse()) {
    const priority = await shortId(c.priority_id);
    if (priority) input.push({ priority, text: c.text, at: c.created_at });
    if (c.status === "pending") (priority ? pending : superseded).push(c._id);
  }
  if (rows.length === PRIORITY_PASS_CAPS.corrections) {
    const read = new Set(rows.map((c) => String(c._id)));
    const waiting: Doc<"priority_corrections">[] = await ctx.db
      .query("priority_corrections")
      .withIndex("by_user_workspace_status", (q: any) => q.eq("user_id", userId).eq("workspace", workspace).eq("status", "pending"))
      .filter((q: any) => q.eq(q.field("deleted_at"), undefined))
      .take(SUPERSEDED_READ + read.size);
    for (const c of waiting) if (!read.has(String(c._id))) superseded.push(c._id);
  }
  return { input, pending, superseded };
}

/**
 * What the person said on a call: their own turns (a run of their lines with
 * no one else between), oldest first, each holding its lines of at least
 * CALL_LINE_MIN_WORDS words. A diarized line carries a voice key, which is
 * theirs only when a person said so (source "person"), never on a voice
 * match's guess. A summary is about the call's main subject and can leave out
 * what they said of their own work.
 */
async function saidOn(ctx: { db: any }, t: Doc<"transcripts">, me: string): Promise<NonNullable<PassCall["said"]>> {
  const { segments, isMine } = await callSegments(ctx, t, me);
  const turns: NonNullable<PassCall["said"]> = [];
  let lastMine = false;
  for (const s of segments) {
    const text = s.text.trim();
    const mine = isMine(s);
    // Anyone else's line ends their turn; their own short one ("Yeah.") neither shows nor ends it.
    if (!mine) lastMine = lastMine && !text;
    else if (text.split(/\s+/).length >= CALL_LINE_MIN_WORDS) {
      if (lastMine) turns[turns.length - 1].lines.push(text);
      else turns.push({ at: t.started_at + s.t0, lines: [text] });
      lastMine = true;
    }
  }
  return turns;
}

/** Tasks made from a call that are assigned to the person and filed in `workspace`, as they stood at `asOf` in a replay. */
async function callTasksFor(ctx: { db: any }, t: Doc<"transcripts">, me: string, workspace: string, asOf?: number): Promise<PassTask[]> {
  const rows: Doc<"tasks">[] = await ctx.db.query("tasks").withIndex("by_from_call", (q: any) => q.eq("from_call", t._id)).take(CALL_TASKS_READ);
  const out: PassTask[] = [];
  for (const task of rows) {
    if (task.assignee !== me || task.workspace !== workspace || (asOf !== undefined && task._creationTime > asOf)) continue;
    out.push({ short_id: task.short_id, title: task.title, status: asOf === undefined ? task.status : await taskStatusAsOf(ctx, task, asOf), priority: task.priority, ...(await fixedFor(ctx, task, me)) });
  }
  return out;
}

/** A team's newest calls started by `until`, newest first: the ones a pass looks through (callsRead). */
export const teamCalls = (ctx: { db: any }, teamId: Id<"teams">, until: number): Promise<Doc<"transcripts">[]> =>
  ctx.db.query("transcripts").withIndex("by_team_started", (q: any) => q.eq("team_id", teamId).lte("started_at", until)).order("desc").take(CALLS_READ);

/**
 * Of a team's calls (teamCalls), the ones a person's pass over (since, until]
 * reads: each whose summary landed in it, or that the call listener left to
 * the pass in it (listenerFreed), and that `fresh` keeps (a summary below the
 * cursor counts only if it landed after the run that set it), which the person
 * was in (spoke, was filmed, or ran the scribe) and the whole team may read.
 * The daily sweep asks the same question to see whether a pass is due
 * (priorityPassSweep sweepCandidates).
 */
export async function callsRead(ctx: { db: any }, vis: SessionVisibility, userId: Id<"users">, rows: Doc<"transcripts">[], since: number, until: number, asOf?: number, fresh: (landed: number) => boolean = () => true): Promise<Array<{ t: Doc<"transcripts">; landed: number; heard: boolean }>> {
  const inWindow = (at: number) => at > since && at <= until && fresh(at);
  const kept: Array<{ t: Doc<"transcripts">; landed: number; heard: boolean }> = [];
  for (const t of rows) {
    const landed = t.summary_at ?? t.ended_at;
    if (t.started_at <= since - CALL_LONGEST_MS || !t.ended_at || !landed || landed > until || !(t.summary?.trim() || t.action_items?.length)) continue;
    if (!(await passReadsCall(ctx, vis, userId, t))) continue;
    // A replay of a past window reads calls as a pass of then did: nothing says what the listener held then.
    const freed = asOf === undefined ? await listenerFreed(ctx, userId, t, landed, until) : landed;
    if (!inWindow(landed) && !(freed !== null && inWindow(freed))) continue;
    kept.push({ t, landed, heard: freed === null });
  }
  return kept;
}

/**
 * The calls a pass reads (callsRead), oldest first, with what the person said
 * on each and the tasks made from it for them. A call is a team's record: a
 * personal workspace has none.
 */
async function callsIn(ctx: { db: any }, vis: SessionVisibility, userId: Id<"users">, teamId: Id<"teams">, workspace: string, since: number, until: number, asOf: number | undefined, fresh: (landed: number) => boolean): Promise<PassCall[]> {
  const me = String(userId);
  const kept = await callsRead(ctx, vis, userId, await teamCalls(ctx, teamId, until), since, until, asOf, fresh);
  kept.sort((a, b) => a.landed - b.landed);
  // Words and tasks only for the calls a prompt shows (lib/priorityPass shownCalls, the newest). A chunked first pass
  // shows each chunk the newest of its own calls, so there an older chunk's calls come with their summary alone.
  const worded = new Set(kept.slice(-PRIORITY_PASS_CAPS.calls).map((k) => k.t));
  const out: PassCall[] = [];
  for (const { t, landed, heard } of kept) {
    const said = worded.has(t) ? await saidOn(ctx, t, me) : [];
    const tasks = worded.has(t) ? await callTasksFor(ctx, t, me, workspace, asOf) : [];
    out.push({ id: t.short_id ?? String(t._id), title: t.title ?? "Call", at: landed, summary: t.summary ?? "", action_items: t.action_items ?? [], ...(said.length ? { said } : {}), ...(tasks.length ? { tasks } : {}), ...(heard ? { heard } : {}) });
  }
  return out;
}

/**
 * One person's priorities in one workspace the pass reads, newest first (one
 * read of their newest 4 × `limit`): the active, evaluating and set-aside ones, and the
 * done or quiet ones that moved within PRIORITY_PASS_CAPS.finished_days
 * (older ones the prompt hides are left out whole), at most `limit` of each,
 * and every one that needs a rewrite (up to `limit`), however old.
 */
export async function livePriorities(ctx: { db: any }, userId: Id<"users">, workspace: string, now: number, limit: number): Promise<Doc<"priorities">[]> {
  const rows: Doc<"priorities">[] = await ctx.db
    .query("priorities")
    .withIndex("by_user_workspace_active", (q: any) => q.eq("user_id", userId).eq("workspace", workspace))
    .order("desc")
    .take(4 * limit);
  const hiddenBefore = now - PRIORITY_PASS_CAPS.finished_days * DAY;
  const of = (status: Doc<"priorities">["status"]) =>
    rows.filter((p) => p.status === status && (status === "active" || status === "evaluating" || status === "set_aside" || p.last_active_at >= hiddenBefore)).slice(0, limit);
  const rewrite: Doc<"priorities">[] = await ctx.db
    .query("priorities")
    .withIndex("by_user_workspace_rewrite", (q: any) => q.eq("user_id", userId).eq("workspace", workspace).eq("needs_rewrite", true))
    .take(limit);
  const out = new Map([...of("active"), ...of("evaluating"), ...of("set_aside"), ...of("done"), ...of("quiet"), ...rewrite.filter((p) => p.status !== "merged")].map((p) => [String(p._id), p]));
  return [...out.values()].sort((a, b) => b.last_active_at - a.last_active_at);
}

/**
 * A session's pin for the pass. A live pass (`asOf` null) sees the pin as it
 * is, none when the person cleared it. A calibration replay of a past window
 * passes its `now` as `asOf` and sees the pin as it stood then: the current
 * pin when it was written by then, else the newest pin event at or before it,
 * with its status. Nothing written after the window reaches a replay.
 */
async function pinAsOf(ctx: { db: any }, conv: Doc<"conversations">, asOf: number | null): Promise<PassSession["pin"]> {
  if (asOf === null || (conv.thread_state && (conv.thread_state_at ?? 0) <= asOf)) {
    return conv.thread_state ? { text: conv.thread_state, ...(conv.thread_state_status ? { status: conv.thread_state_status } : {}) } : null;
  }
  const then: Doc<"thread_state_events"> | null = await ctx.db.query("thread_state_events").withIndex("by_conversation_at", (q: any) => q.eq("conversation_id", conv._id).lte("at", asOf)).order("desc").first();
  return then?.text ? { text: (await pinsAsRead(ctx)(then)).text, status: then.status } : null;
}

/** The most task refs of one priority the pass reads (its newest links), and plan refs. */
const LINKED_TASKS_READ = 2 * PRIORITY_PASS_CAPS.tasks_per_priority;
const LINKED_PLANS_READ = PRIORITY_PASS_CAPS.plans_per_priority;

/**
 * What a priority links, as the pass reads it: its tasks (canceled ones too,
 * so the pass never proposes them again), each with its own priority and, for
 * an open one, whether a person chose that priority; and its plans with their
 * progress and their open critical tasks, which count on its critical path
 * (linkedTasks reads as many of a plan's tasks). Only rows in the pass's
 * workspace.
 */
async function linkedWork(ctx: { db: any }, p: Doc<"priorities">, workspace: string): Promise<{ tasks: PassLinkedTask[]; plans: PassPlan[] }> {
  const refs = refsOf(p);
  const tasks: PassLinkedTask[] = [];
  for (const ref of refs.filter((r) => r.kind === "task").slice(-LINKED_TASKS_READ)) {
    const t: Doc<"tasks"> | null = await ctx.db.query("tasks").withIndex("by_short_id", (q: any) => q.eq("short_id", ref.id)).first();
    if (!t || t.workspace !== workspace) continue;
    tasks.push({ short_id: t.short_id, title: t.title, status: t.status, priority: t.priority, by: ref.by, ...(await fixedFor(ctx, t, p.user_id)) });
  }
  const plans: PassPlan[] = [];
  for (const ref of refs.filter((r) => r.kind === "plan").slice(-LINKED_PLANS_READ)) {
    const plan: Doc<"plans"> | null = await ctx.db.query("plans").withIndex("by_short_id", (q: any) => q.eq("short_id", ref.id)).first();
    if (!plan || plan.workspace !== workspace) continue;
    const planTasks: Doc<"tasks">[] = await ctx.db.query("tasks").withIndex("by_plan_id", (q: any) => q.eq("plan_id", plan._id)).order("desc").take(PLAN_TASKS_READ);
    const critical: PassTask[] = [];
    for (const t of planTasks) {
      if (critical.length >= PRIORITY_PASS_CAPS.plan_critical_tasks) break;
      if (t.workspace !== workspace || t.status === "done" || !isCriticalTask(t)) continue;
      critical.push({ short_id: t.short_id, title: t.title, status: t.status, priority: t.priority, ...(await fixedFor(ctx, t, p.user_id)) });
    }
    plans.push({ short_id: ref.id, title: plan.title, status: plan.status, by: ref.by, done: plan.progress?.done ?? 0, total: plan.progress?.total ?? plan.task_ids?.length ?? 0, ...(critical.length ? { critical } : {}) });
  }
  return { tasks, plans };
}

/**
 * A plan's tasks in this workspace as a replay reads them at `asOf`: those
 * made by then, newest first, as many as linkedTasks reads, each with its
 * status then. Null when no such plan is in the workspace.
 */
export async function planTasksAsOf(ctx: { db: any }, planShortId: string, workspace: string, owner: Id<"users">, asOf: number): Promise<PassTask[] | null> {
  const plan: Doc<"plans"> | null = await ctx.db.query("plans").withIndex("by_short_id", (q: any) => q.eq("short_id", planShortId)).first();
  if (!plan || plan.workspace !== workspace) return null;
  const rows: Doc<"tasks">[] = await ctx.db.query("tasks").withIndex("by_plan_id", (q: any) => q.eq("plan_id", plan._id)).order("desc").take(PLAN_TASKS_READ);
  const out: PassTask[] = [];
  for (const t of rows) {
    if (t.workspace !== workspace || t._creationTime > asOf) continue;
    out.push({ short_id: t.short_id, title: t.title, status: await taskStatusAsOf(ctx, t, asOf), priority: t.priority, ...(await fixedFor(ctx, t, owner)) });
  }
  return out;
}

/**
 * Assembles the pass's input for one person in one workspace: what they
 * touched since the cursor, and their priorities now. A session filed under a
 * team whose data may not go to the model vendor is left out, whichever
 * workspace it reads in.
 */
export const passInputs = internalQuery({
  // `now` is a replay's (live passes read at the present): everything a session shows is as it stood then.
  args: { user_id: v.id("users"), workspace: v.string(), now: v.optional(v.number()), window_start: v.optional(v.number()) },
  handler: async (ctx, args): Promise<PassInputs> => {
    const now = args.now ?? Date.now();
    const vis = sessionVisibility(ctx);
    const state = await cursorState(ctx, args.user_id, args.workspace);
    const cursor_at = args.window_start ?? state?.cursor_at ?? now - FIRST_PASS_WINDOW_MS;
    // Below a run's cursor, only rows that landed after that run started are new.
    const overlap = state && state.cursor_at === cursor_at ? state : null;
    const until = Math.max(cursor_at, now - LATE_MARGIN_MS);
    const since = overlap ? cursor_at - OVERLAP_MS : cursor_at;
    const fresh = (at: number, landed: number) => !overlap || at > cursor_at || landed > overlap.set_at;

    const mayRead = vendorReadable(ctx, args.workspace);

    // Touched sessions: the person's own, in this workspace.
    const convs = new Map<string, Doc<"conversations"> | null>();
    const excluded = notMaterial(ctx);
    const convOf = async (id: Id<"conversations">) => {
      const key = String(id);
      if (!convs.has(key)) {
        const conv: Doc<"conversations"> | null = await ctx.db.get(id);
        // A workflow's run log is machine output, not the person's work; a worker's work is its parent's; and fix work and stations are never a priority's material: none is an input (nor a stray).
        // A session filed onto another workspace's priority is that work's: this workspace's pass leaves it be (filedAcrossFrom).
        convs.set(key, conv && !isRunLog(conv) && !isWorker(conv) && !(await filedAcrossFrom(ctx, conv, args.workspace)) && (await inWorkspace(vis, conv, args.user_id, args.workspace)) && !(await excluded(conv)) && (await mayRead(conv)) ? conv : null);
      }
      return convs.get(key)!;
    };
    // Priorities read only the places the person types: a session enters only once they typed there (by `now`, for a
    // replay), so a worker's or station's pins alone bring nothing in. A typed session's pins stay its evidence.
    const typedIn = new Map<string, Promise<boolean>>();
    const typed = (conv: Doc<"conversations">) => {
      const key = String(conv._id);
      if (!typedIn.has(key)) typedIn.set(key, personTyped(ctx, conv, now));
      return typedIn.get(key)!;
    };
    // The person's typed messages and pin events, oldest first, collapsed into
    // the sessions they touched: the read stops at the SESSIONS_READ-th session
    // (or ACTIVITY_SCAN rows) and the cursor moves to just before the first
    // session it left out. Each session keeps its newest pin events only.
    const touched = new Map<string, { conv: Doc<"conversations">; last: number; typed: PassSession["typed"]; pin_events: PassSession["pin_events"]; serves?: string }>();
    const sendRows = ctx.db.query("user_sends").withIndex("by_user_timestamp", (q: any) => q.eq("user_id", args.user_id).gt("timestamp", since).lte("timestamp", until))[Symbol.asyncIterator]();
    const pinRows = ctx.db.query("thread_state_events").withIndex("by_user_at", (q: any) => q.eq("user_id", args.user_id).gt("at", since).lte("at", until))[Symbol.asyncIterator]();
    const pinText = pinsAsRead(ctx);
    let send = await sendRows.next();
    let pin = await pinRows.next();
    let scanned = 0;
    let stopAt: number | null = null;
    while (!send.done || !pin.done) {
      const isSend = !send.done && (pin.done || send.value.timestamp <= pin.value.at);
      const row = isSend ? send.value : pin.value;
      const at: number = isSend ? row.timestamp : row.at;
      if (++scanned > ACTIVITY_SCAN) { stopAt = at; break; }
      if (fresh(at, row._creationTime)) {
        const conv = await convOf(row.conversation_id);
        if (conv && (await typed(conv))) {
          const key = String(conv._id);
          if (!touched.has(key) && touched.size >= SESSIONS_READ) { stopAt = at; break; }
          const t = touched.get(key) ?? { conv, last: 0, typed: [], pin_events: [] };
          t.last = Math.max(t.last, at);
          if (isSend) t.typed.push({ at, text: row.text });
          else {
            t.pin_events.push({ at, text: (await pinText(row)).text });
            if (t.pin_events.length > PRIORITY_PASS_CAPS.pin_events) t.pin_events.shift();
            // The newest `serves` hint read stands.
            if (row.serves) t.serves = row.serves;
          }
          touched.set(key, t);
        }
      }
      if (isSend) send = await sendRows.next();
      else pin = await pinRows.next();
    }

    // Earliest first activity first, as they were read.
    const oldestFirst = [...touched.values()].sort((a, b) => firstAfter(a, cursor_at) - firstAfter(b, cursor_at));
    const prBudget = { left: PR_ROWS_READ, seen: new Map<string, { ref: string; merged: boolean } | null>(), repositories: new Map<string, boolean>() };
    const shortId = shortIds(ctx);
    const rows = await livePriorities(ctx, args.user_id, args.workspace, now, PRIORITIES_READ);
    const names = sessionNames();
    const sessions: PassSession[] = [];
    for (const t of oldestFirst) {
      const conv = t.conv;
      const runs = await startedRuns(ctx, conv, args.now);
      const planIds = new Set<string>();
      sessions.push({
        id: await names.name(conv),
        kind: isStandingSession(conv) ? "role" : "session",
        // A replay sees the first generated title (the oldest kept) and no idle summary: when a later one was written is not kept.
        title: (args.now === undefined ? conv.title : conv.earlier_titles?.[0] ?? conv.title) ?? "",
        first_prompt: conv.first_prompt ?? "",
        pin: await pinAsOf(ctx, conv, args.now ?? null),
        idle_summary: args.now === undefined ? conv.idle_summary ?? null : null,
        last_active: t.last,
        tasks: await sessionTasks(ctx, conv, args.workspace, args.now, runs, planIds, args.user_id),
        plans: await sessionPlans(ctx, conv, args.workspace, planIds, args.now),
        prs: await sessionPrs(ctx, args.user_id, conv, prBudget, runs, args.now),
        pin_events: t.pin_events,
        typed: t.typed,
        ...(await personLinks(conv, shortId)),
        ...(t.serves ? { serves: t.serves } : {}),
      });
    }

    // The person's priorities in this workspace (read above), with their newest sessions.
    const priorities: PassPriority[] = [];
    const strays: Id<"conversations">[] = [];
    for (const p of rows) {
      // Twice the slots: teammates' sessions on it (never shown to the pass) leave the slots to the person's own.
      const held: Doc<"conversations">[] = await ctx.db
        .query("conversations")
        .withIndex("by_priority", (q: any) => q.eq("priority_id", p._id))
        .order("desc")
        .take(2 * PRIORITY_PASS_CAPS.sessions_per_priority);
      const readable: Doc<"conversations">[] = [];
      let left = false;
      for (const c of held) {
        if (await strayFrom(vis, c, args.workspace, args.user_id)) {
          strays.push(c._id);
          left = true;
        } else if (placedAcrossWorkspaces(c, args.user_id, args.workspace) && (await vis.workspaceOf(c)) !== args.workspace) {
          // Filed here from another workspace: it stays, but the pass never reads it, so nothing of that workspace's
          // reaches this priority's title or summary, which this workspace's teammates read.
          continue;
        } else if (String(c.user_id) === String(args.user_id) && !isWorker(c) && readable.length < PRIORITY_PASS_CAPS.sessions_per_priority && (await mayRead(c))) readable.push(c);
      }
      // Named one at a time: whether a name must be longer depends on those named before it.
      const sessionsOf: PassPriority["sessions"] = [];
      for (const c of readable) {
        sessionsOf.push({
          id: await names.name(c), title: c.title ?? "", last_active: c.thread_state_at ?? c.updated_at,
          ...(c.priority_set_by === "person" ? { by_person: true } : c.priority_set_by === "link" ? { linked_by: c.priority_set_by } : {}),
        });
      }
      priorities.push({
        short_id: p.short_id,
        title: p.title,
        ...(p.title_set_by ? { title_set_by: p.title_set_by } : {}),
        summary: p.summary,
        status: p.status as PassPriority["status"],
        person_pos: p.person_pos ?? null,
        ai_rank: p.ai_rank ?? null,
        ...(p.status_set_by ? { status_set_by: p.status_set_by } : {}),
        ...(p.snoozed_until ? { snoozed_until: p.snoozed_until } : {}),
        ...(p.archived ? { archived: true as const } : {}),
        serves: p.serves ?? null,
        ...(await linkedWork(ctx, p, args.workspace)),
        ...(args.now === undefined && (await sessionRun(ctx, p)) ? { session_run: true as const } : {}),
        last_active_at: p.last_active_at,
        sessions: sessionsOf,
        // Its title and summary may come from a session it no longer holds: the pass writes them again.
        ...(p.needs_rewrite || left ? { needs_rewrite: true } : {}),
      });
    }
    // The sessions earlier passes read here and left with no priority (priority_unfiled, written by applyPlan), newest
    // first, as the replay measured it (priorities-forward unfiledAfter): across a few of them the pass can see an
    // initiative no single day shows. Not one this pass reads anew, nor one filed since. A replay (`now`) shows none:
    // the rows say what holds a session now, not then.
    const unfiled: PassUnfiled[] = [];
    if (args.now === undefined) {
      const rows: Doc<"priority_unfiled">[] = await ctx.db
        .query("priority_unfiled")
        .withIndex("by_user_workspace_at", (q: any) => q.eq("user_id", args.user_id).eq("workspace", args.workspace).gte("at", now - PRIORITY_PASS_CAPS.unfiled_days * DAY))
        .order("desc")
        .take(UNFILED_READ);
      for (const r of rows) {
        if (unfiled.length >= PRIORITY_PASS_CAPS.unfiled) break;
        if (touched.has(String(r.conversation_id))) continue;
        const c = await convOf(r.conversation_id);
        if (!c || c.priority_id || !(await typed(c))) continue;
        unfiled.push({ id: await names.name(c), title: r.title, last_active: r.at, gist: r.gist });
      }
    }

    const goals: Doc<"initiatives">[] = await ctx.db.query("initiatives").withIndex("by_workspace", (q: any) => q.eq("workspace", args.workspace)).take(INITIATIVES_READ);
    const initiatives = goals.filter((g) => g.status === "active" || g.status === "planned").map((g) => ({ short_id: g.short_id, title: g.title }));

    const user: Doc<"users"> | null = await ctx.db.get(args.user_id);
    const ws = parseWorkspaceKey(args.workspace);
    const team: Doc<"teams"> | null = ws?.type === "team" ? await ctx.db.get(ws.teamId) : null;
    const corrections = await correctionsFor(ctx, args.user_id, args.workspace, shortId);
    const calls = team ? await callsIn(ctx, vis, args.user_id, team._id, args.workspace, overlap ? cursor_at - OVERLAP_MS : cursor_at, until, args.now, (landed) => fresh(landed, landed)) : [];
    return {
      input: {
        person: user?.name ?? "this person",
        workspace: team ? team.name : "their personal workspace",
        now,
        window_start: cursor_at,
        priorities,
        initiatives,
        sessions,
        calls,
        corrections: corrections.input,
        unfiled,
      },
      conversations: names.ids,
      cursor_at,
      more: stopAt !== null,
      read_to: stopAt !== null ? Math.max(cursor_at, Math.max(stopAt, cursor_at) - 1) : until,
      strays,
      corrections: corrections.pending,
      superseded: corrections.superseded,
    };
  },
});
