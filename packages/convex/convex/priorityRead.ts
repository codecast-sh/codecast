// The reads behind priorities.ts: rows, their flat lists of items, lists and
// a priority's detail, under the access rules lib/priorityAccess.ts sets, and
// `owned`, the check every write starts from. No Convex functions here.

import { currentEstimate, progressHistory, readProgress } from "./lib/priorityProgress";
import { verifyApiToken } from "./apiTokens";
import { accessStampFor, authorizedFor } from "./lib/accessKeys";
import { teamFeatureOffMessage } from "./lib/teamFeatureGuard";
import { isOpenPriority, rankSourceOf } from "@codecast/shared/contracts/priorities";
import { FEATURE, REF_JUDGE_BUDGET, TEAMMATE_SESSIONS, featureCheck, readerFor, type Reader } from "./lib/priorityAccess";
import { activeGroup, positionOf, positionsOf } from "./lib/priorityGroup";
import { sessionRun } from "./lib/prioritySessionGate";
import { standingOrchestrator } from "./lib/prioritySessionRow";
import { passTiming } from "./priorityPassSweep";
import { listedSessionState, settledDone } from "./lib/prioritySessionState";
import { itemStateOfSession, orderItems } from "@codecast/shared/contracts/priorityDerive";
import { isCriticalTask, type PriorityCorrection, type PriorityDetail, type PriorityItem, type PriorityItemState, type PriorityLinkRef, type PriorityList, type PriorityRow, type PrioritySession, type PrioritySessionItem, type PrioritySessionState, type PriorityStatus } from "@codecast/shared/contracts/priorities";
import type { Doc, Id } from "./_generated/dataModel";
import { personDriven } from "./lib/priorityPassSchedule";
import { callsFor } from "./lib/priorityCallHistory";
import { conversationProjectRoot } from "./projectPaths";
import { sessionOwnerRow } from "./sessionOwners";
import { mayBeTeamOwned, overlayViewerTriage } from "./lib/viewerTriage";

export const DAY = 86_400_000;
/** Sessions a list shows per priority, and how many of the owner's mapped sessions it reads to count them before the pass stored a count ("50+" past that). */
const LIST_SESSIONS = 3;
const LIST_COUNT_CAP = 50;
/**
 * The most teammates' active priorities one list gives full items (itemsFor),
 * every teammate's #1 first, then each #2, and so on; the rest list only the
 * sessions their row read already. Full items read each linked task, its
 * owning session and each linked plan (about 30 reads a priority), and Convex
 * fails a query past 4,096 reads: per-workspace caps let a list hold hundreds.
 */
export const TEAMMATE_LINKED = 25;
/** The most of the viewer's own active priorities one list gives full items, across every workspace by rank (each workspace's #1, then each #2, and so on); the rest list sessions only, like teammates' past TEAMMATE_LINKED. */
export const OWN_LINKED = 40;
/**
 * The most of the viewer's own, and of teammates', most recently completed
 * priorities one list gives full items: the Completed timeline opens each to
 * its critical tasks. Judged after every active one, so the ref budget
 * (REF_JUDGE_BUDGET) runs out on these first.
 */
export const OWN_DONE_LINKED = 20;
export const TEAMMATE_DONE_LINKED = 10;
/**
 * The most of the viewer's own, and of teammates', most recently active
 * stashed priorities (quiet or set aside) one list gives full items, so the
 * Stashed fold shows the open and low-priority work still on each before
 * anyone closes it. Judged after every active one, before the completed ones.
 */
export const OWN_STASHED_LINKED = 20;
export const TEAMMATE_STASHED_LINKED = 10;
/** The most teammates' priorities one list judges in one workspace, the most recently active first (with `all` or a status, TEAMMATE_ALL_CAP across every workspace); past that it says `teammates_truncated`. */
export const TEAMMATE_PRIORITIES_CAP = 60;
/**
 * The most teammates' priorities a list of every workspace judges in all of
 * them together. Each judged row reads its sessions (canRead), so a cap per
 * workspace alone grew with the number of team workspaces and took the query
 * past Convex's 4,096-read cap at about six.
 */
export const TEAMMATE_TOTAL_CAP = 150;
/** With `all` or a status, across every workspace together: each row's reads add up to about 20 documents, and this backend refuses a query past 4,096 (2,386 at 80 in priorityReadBudget's worst case). */
export const TEAMMATE_ALL_CAP = 80;
/** The most of one person's priorities of one status in one workspace any read takes (the active ones a rank orders, a list's own). */
export const OWN_PRIORITIES_READ = 200;
/** The most of the viewer's own priorities a list reads in one workspace, newest first, before splitting them by status. */
export const OWN_SCAN_READ = 1_000;
/** The most mapped sessions `show` reads. */
const SHOW_SESSIONS = 200;
/** The newest mapped sessions a list's items read per priority, and a task's newest sessions a history's reach follows. */
const LINK_MAPPED_READ = 10;
const LINK_TASK_SESSIONS = 2;
/** A plan's newest bound sessions its item reads for one to stand in, beside its current one and the one that made it. */
const LINK_PLAN_SESSIONS = 6;
/** An item's last activity, to the 10 minutes: a heartbeat or a streamed message re-runs the list but leaves its answer as it was. */
const LINK_ACTIVE_ROUND_MS = 10 * 60_000;
/** The most of today's unassigned sessions a history names. */
export const LOOSE_SESSIONS = 30;
export const MAX_HISTORY_DAYS = 30;
/**
 * The most session days (a person's count of typing in one session on one
 * day, lib/sessionSendDaily), and the most sessions, one history reads in all,
 * newest first. The viewer's own read takes at most half when teammates' lanes
 * share it (all of it otherwise); the teammates covered split the rest evenly.
 * Each is a document, and Convex refuses a query past 4,096: these leave room
 * for the priorities and the milestone reach (HISTORY_REACH_READS) at the
 * teammate cap (priorityReadBudget).
 */
export const HISTORY_SESSION_DAYS_CAP = 1_000;
export const HISTORY_CONVERSATION_CAP = 500;
/** The most reads one history's reach makes (priorityHistory reachedSessions): each linked task, its owning session and each linked plan, read once. Past it the least recently active priorities are not followed; it keeps the reach inside the room HISTORY_SESSION_DAYS_CAP leaves under Convex's 4,096-document cap (priorityReadBudget). */
export const HISTORY_REACH_READS = 1_200;
/** Without --all or a status, a list leaves out what finished or went quiet longer ago than this. */
const FINISHED_WINDOW_DAYS = 60;

export type Ctx = { db: any; /** The sessions an agent is not told of (sessionLeftOut): the answer of a write names none of them. */ leftOut?: (c: Doc<"conversations">) => boolean };
/** The sessions a read leaves out for an agent (`sessionLeftOut`, lib/searchSelf). */
export type SessionHider = (c: Doc<"conversations">) => boolean;
export type Priority = Doc<"priorities">;
export type Result<T> = T | { error: string };

export async function tokenUser(ctx: any, api_token: string): Promise<Id<"users"> | null> {
  const result = await verifyApiToken(ctx, api_token);
  return result ? (result.userId as Id<"users">) : null;
}

/** The workspace a CLI call names: a team, the personal one, or none (every workspace). */
export function cliWorkspace(viewer: Id<"users">, args: { team_id?: Id<"teams">; personal?: boolean }): string | undefined {
  if (args.team_id) return `team:${args.team_id}`;
  if (args.personal) return `user:${viewer}`;
  return undefined;
}

export const STATUS_ORDER: Record<PriorityStatus, number> = { active: 0, evaluating: 1, done: 2, quiet: 3, set_aside: 4, merged: 5 };
/** What a list shows without a status: everything but merged, read status by status so merged rows are never read. */
const LISTED_STATUSES: PriorityStatus[] = ["active", "evaluating", "done", "quiet", "set_aside"];
/** The open statuses (shared isOpenPriority): what `cast priorities ls` lists by default, ranked active then evaluating. */
export const OPEN_STATUSES: PriorityStatus[] = ["active", "evaluating"];
/** The statuses the page folds under Stashed. */
const STASHED: PriorityStatus[] = ["quiet", "set_aside"];

/** Its critical tasks as settleStatus last wrote them (lib/priorityLinks). */
export function criticalCounts(p: Priority): { critical_done: number; critical_total: number } {
  return { critical_done: p.critical_done ?? 0, critical_total: p.critical_total ?? 0 };
}

/**
 * Mapped sessions, newest started first (by_priority); null where one is not
 * listed to the viewer. No activity stamp: every streamed message batch moves
 * a conversation's updated_at, and carrying it changed the list's answer (a
 * push to every subscriber) on each one.
 */
type Mapped = Array<PrioritySession | null>;

async function mappedSessions(r: Reader, p: Priority, read: number): Promise<Mapped> {
  const out: Mapped = [];
  for (const c of await r.sessionsOf(p, read)) {
    out.push((await r.listed(c)) ? {
      short_id: c.short_id ?? String(c._id), title: c.title ?? "",
      ...(c.priority_set_by === "person" ? { set_by_person: true } : {}),
    } : null);
  }
  return out;
}

export const isOwner = (viewer: Id<"users">, p: Priority) => String(p.user_id) === String(viewer);

/** How many mapped sessions the count reads: the owner's stored count needs none; else the owner's newest LIST_COUNT_CAP, a teammate's newest TEAMMATE_SESSIONS. */
const countWindow = (viewer: Id<"users">, p: Priority): number =>
  !isOwner(viewer, p) ? TEAMMATE_SESSIONS : p.session_count !== undefined ? 0 : LIST_COUNT_CAP;

/** How many of the newest sessions a list reads: its three (and one spare), or the count's window and one more to know there are more. */
const listRead = (viewer: Id<"users">, p: Priority) => Math.max(LIST_SESSIONS, countWindow(viewer, p)) + 1;

/**
 * The session count a reader sees, the same in a list and in `show`: the
 * owner, the pass's stored count (before it stored one, the newest
 * LIST_COUNT_CAP counted); a teammate, the sessions listed to them among the
 * newest TEAMMATE_SESSIONS; "n+" when more were mapped than counted.
 */
function sessionCount(viewer: Id<"users">, p: Priority, mapped: Mapped): { count: number; more: boolean } {
  const window = countWindow(viewer, p);
  if (!window) return { count: p.session_count!, more: false };
  return { count: mapped.slice(0, window).filter(Boolean).length, more: mapped.length > window };
}

/** A priority's owner as a row names them: their name and their avatar (the photo they set, else GitHub's, as the web's memberAvatarUrl picks). */
export type Owner = { name: string; image: string | null };
const NO_OWNER: Owner = { name: "", image: null };

export async function owners(ctx: Ctx, rows: Priority[]): Promise<Map<string, Owner>> {
  const out = new Map<string, Owner>();
  for (const r of rows) {
    const id = String(r.user_id);
    if (out.has(id)) continue;
    const u: Doc<"users"> | null = await ctx.db.get(r.user_id);
    out.set(id, { name: u?.name ?? "", image: u?.image || u?.github_avatar_url || null });
  }
  return out;
}

const ownerOf = (all: Map<string, Owner>, p: Priority): Owner => all.get(String(p.user_id)) ?? NO_OWNER;

/** The owner's corrections on a priority, newest first (none for anyone else). */
const CORRECTIONS_READ = 50;
async function correctionsOf(ctx: Ctx, viewer: Id<"users">, p: Priority, limit = CORRECTIONS_READ): Promise<Doc<"priority_corrections">[]> {
  if (!isOwner(viewer, p)) return [];
  return await ctx.db.query("priority_corrections").withIndex("by_priority_created", (q: any) => q.eq("priority_id", p._id)).order("desc").filter((q: any) => q.eq(q.field("deleted_at"), undefined)).take(limit);
}

export const correctionOut = (c: Doc<"priority_corrections">): PriorityCorrection => ({ _id: c._id, text: c.text, status: c.status, created_at: c.created_at });

/** Whether the owner has a correction on it no pass has read: one indexed read. */
async function correctionPending(ctx: Ctx, viewer: Id<"users">, p: Priority): Promise<boolean> {
  if (!isOwner(viewer, p)) return false;
  return !!(await ctx.db.query("priority_corrections").withIndex("by_priority_status", (q: any) => q.eq("priority_id", p._id).eq("status", "pending")).filter((q: any) => q.eq(q.field("deleted_at"), undefined)).first());
}

/** Its progress fields (lib/priorityProgress), sent with its done condition: the current estimate on every row, and every event on `show`'s. */
type Progress = Pick<PriorityDetail, "progress" | "progress_history">;
const current = (rows: Parameters<typeof currentEstimate>[0]): Progress => {
  const progress = currentEstimate(rows);
  return progress ? { progress } : {};
};

/** The id of the priority's orchestrator as its owner's row names it, one that can still be opened (standingOrchestrator); null for anyone else. */
const ownSessionFor = async (ctx: Ctx, viewer: Id<"users">, p: Priority): Promise<string | null> => {
  const conv = isOwner(viewer, p) ? await standingOrchestrator(ctx, p) : null;
  return conv && String(conv._id);
};

/**
 * `position` is where it shows among the owner's active priorities as the
 * viewer reads them (positionOf, or listFor's numbering; null when not
 * active); `items` are its list as the viewer may see it (itemsFor); the row
 * lists at most `limit` sessions. The critical-path counts are the
 * priority's own, over every linked task.
 */
function rowFor(viewer: Id<"users">, p: Priority, owner: Owner, position: number | null, items: PriorityItem[], mapped: Mapped, pending: boolean, run: boolean, own: string | null, limit = Infinity, progress: Progress = {}): PriorityRow {
  const { count, more } = sessionCount(viewer, p, mapped);
  return {
    _id: p._id,
    short_id: p.short_id,
    title: p.title,
    summary: p.summary,
    status: p.status,
    rank: position,
    // A teammate reads the position alone, never the scale behind it: the scale counts priorities they cannot see.
    person_pos: isOwner(viewer, p) ? p.person_pos ?? null : null,
    ai_rank: isOwner(viewer, p) ? p.ai_rank ?? null : null,
    rank_source: isOwner(viewer, p) ? rankSourceOf(p) : null,
    status_set_by: p.status_set_by ?? "pass",
    serves: p.serves ?? null,
    items,
    // Its work path only once a settle stored it: a client lays no status over a row whose baseline it cannot know.
    counts: { ...criticalCounts(p), ...(p.finished != null && p.in_flight != null ? { finished: p.finished, in_flight: p.in_flight } : {}), ...(p.reopened_total != null ? { reopened_total: p.reopened_total } : {}) },
    workspace: p.workspace,
    user_id: p.user_id,
    owner: owner.name,
    owner_image: owner.image,
    mine: String(p.user_id) === String(viewer),
    first_seen_at: p.first_seen_at,
    last_active_at: p.last_active_at,
    done_at: p.done_at ?? null,
    ...(p.abandoned ? { abandoned: true } : {}),
    ...(p.snoozed_until ? { snoozed_until: p.snoozed_until } : {}),
    ...(p.archived ? { archived: true } : {}),
    // Its session judges done (lib/prioritySessionGate sessionRun): a live view never finishes it off its path. Anyone who reads
    // the row reads that; only its owner is sent the session's id, a closed one's too: the goal line opens it (ownSessionFor).
    // Its done condition, goal brief and progress stay when its orchestrator stops; an evaluating one says when its next check is.
    ...(run ? { session_run: true } : {}), ...(p.session_id || p.done_when ? { ...(p.done_when ? { done_when: p.done_when } : {}), ...(p.goal_brief ? { goal_brief: p.goal_brief } : {}), ...progress, ...(own ? { session_id: own } : {}) } : {}),
    ...(p.status === "evaluating" ? { check_at: p.check_at ?? null } : {}),
    session_count: count,
    session_count_more: more,
    sessions: mapped.filter((c): c is PrioritySession => c !== null).slice(0, limit),
    correction_pending: pending,
    ...(p.from_call ? { from_call: String(p.from_call) } : {}),
    ...(p.call_items?.length ? { call_items: p.call_items.map((c) => ({ call: String(c.call), item: c.item })) } : {}),
    ...(p.client_key && isOwner(viewer, p) ? { client_key: p.client_key } : {}),
    // pl-1199 deploy window: binaries built while priorities had milestones read `steps` unguarded.
    steps: [],
  };
}

/** A plan as items read it, and the session it is bound to now. */
type ItemPlan = Doc<"plans">;

export type LinkReads = {
  conv: (id: string) => Promise<Doc<"conversations"> | null>;
  task: (shortId: string) => Promise<Doc<"tasks"> | null>;
  /** A plan by short id, only when the viewer may read it. */
  plan: (shortId: string) => Promise<ItemPlan | null>;
  /** The session that owns a task now (the one `cast task start` bound: conversations.active_task_id), never one reviewing it. */
  owner: (task: Doc<"tasks">) => Promise<Doc<"conversations"> | null>;
  listed: (c: Doc<"conversations">) => Promise<boolean>;
  /** The viewer's own session (theirs, or one they co-own). */
  mine: (c: Doc<"conversations">) => Promise<boolean>;
  /** The session as the viewer's inbox reads it: one a team owns wears the viewer's own close, stash and snooze (lib/viewerTriage), never the shared row's. */
  viewed: (c: Doc<"conversations">) => Promise<Doc<"conversations">>;
};

/** The reads items make, each once per list call. A plan answers only when the viewer may read it. */
export function linkReads(ctx: Ctx, r: Reader): LinkReads {
  const memo = <T>(fn: (k: string) => Promise<T>) => {
    const seen = new Map<string, Promise<T>>();
    return (k: string) => {
      if (!seen.has(k)) seen.set(k, fn(k));
      return seen.get(k)!;
    };
  };
  // Asked of a conversation the caller holds: keyed by its id, never read again.
  const byConv = <T>(fn: (c: Doc<"conversations">) => Promise<T>) => {
    const seen = new Map<string, Promise<T>>();
    return (c: Doc<"conversations">) => {
      const k = String(c._id);
      if (!seen.has(k)) seen.set(k, fn(c));
      return seen.get(k)!;
    };
  };
  const listed = byConv((c) => r.listed(c));
  const convs = memo(async (ref): Promise<Doc<"conversations"> | null> => {
    const id = ctx.db.normalizeId("conversations", ref);
    return id ? await ctx.db.get(id) : await ctx.db.query("conversations").withIndex("by_short_id", (q: any) => q.eq("short_id", ref)).first();
  });
  const owners = memo(async (taskId): Promise<Doc<"conversations"> | null> => {
    const bound: Doc<"conversations">[] = await ctx.db.query("conversations").withIndex("by_active_task", (q: any) => q.eq("active_task_id", taskId)).take(5);
    return bound.filter((c) => String(c.review_of_task_id ?? "") !== taskId).sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))[0] ?? null;
  });
  return {
    conv: convs,
    task: (shortId) => r.linkRow("task", shortId) as Promise<Doc<"tasks"> | null>,
    plan: memo(async (shortId): Promise<ItemPlan | null> => {
      const plan = (await r.linkRow("plan", shortId)) as Doc<"plans"> | null;
      if (!plan || !authorizedFor(await accessStampFor(ctx, "plans", plan), String(r.viewer), r.held)) return null;
      return plan;
    }),
    owner: (task) => owners(String(task._id)),
    listed,
    mine: r.owns,
    viewed: byConv(async (c) => {
      if (!mayBeTeamOwned(c)) return c;
      const owned = await sessionOwnerRow(ctx, c._id, r.viewer, c);
      if (!owned?.team_id) return c;
      const row = { ...c };
      overlayViewerTriage(row, owned.triage);
      return row;
    }),
  };
}

const roundActive = (at: number) => Math.floor(at / LINK_ACTIVE_ROUND_MS) * LINK_ACTIVE_ROUND_MS;

/** A task as its item sorts: done or dropped is done; started (in progress, in review) is idle; else not started. */
function taskState(t: Doc<"tasks">): PriorityItemState {
  if (t.status === "done" || t.status === "dropped") return "done";
  return t.status === "in_progress" || t.status === "in_review" ? "idle" : "unstarted";
}

/** A plan as its item sorts: done or abandoned is done; with nothing done yet, not started; else idle. */
function planState(plan: ItemPlan): PriorityItemState {
  if (plan.status === "done" || plan.status === "abandoned") return "done";
  return (plan.progress?.done ?? 0) === 0 && (plan.progress?.in_progress ?? 0) === 0 ? "unstarted" : "idle";
}

/** A session that may stand on a priority's list, as the viewer reads it (LinkReads.viewed): one a person drives (no worker, subagent, role's, trigger's or workflow station's session) and the viewer may see. */
async function listable(reads: LinkReads, c: Doc<"conversations"> | null): Promise<Doc<"conversations"> | null> {
  return c && personDriven(c) && (await reads.listed(c)) ? reads.viewed(c) : null;
}

/**
 * The checkout a session ran in (conversationProjectRoot: none for home or a
 * temp folder, as the priority's own session runs in), for the person who
 * started it only (a teammate's folder is on their machine), and never for one
 * filed here from another workspace, whose folder would start a session the
 * priority cannot hold: New session on the priority opens there (web lib/priorityStartFolder).
 */
function folderOf(c: Doc<"conversations">, viewer: Id<"users">): { folder?: string } {
  if (String(c.user_id) !== String(viewer) || c.priority_across) return {};
  const folder = conversationProjectRoot(c);
  return folder ? { folder } : {};
}

/** A live session: not done or closed. Only a live one stands for the task or plan it works. */
const isLive = (state: PrioritySessionState) => state !== "done" && state !== "killed";

/**
 * The sessions that may stand for a plan: its current one, then, while each
 * is still bound to it (conversations.active_plan_id), the priority's mapped
 * sessions already read, the one that made the plan and its newest
 * LINK_PLAN_SESSIONS bound ones. A worker binding the plan takes its
 * current_session_id over (plans.bindSession: last bind wins), so the lead a
 * person drives is found among the rest: among the mapped ones when it is
 * recent, else as the plan's maker or a recent bind (a list reads only a
 * priority's newest mapped sessions, and a long-running lead is older).
 */
async function planSessions(reads: LinkReads, plan: ItemPlan, mapped: Doc<"conversations">[]): Promise<Doc<"conversations">[]> {
  const ids = [plan.current_session_id, plan.created_from_conversation_id, ...(plan.session_ids ?? []).slice(-LINK_PLAN_SESSIONS).reverse()];
  const read = await Promise.all([...new Set(ids.filter(Boolean).map(String))].map((id) => reads.conv(id)));
  const seen = new Set<string>();
  return [...read, ...mapped].filter((c): c is Doc<"conversations"> => {
    if (!c || seen.has(String(c._id))) return false;
    seen.add(String(c._id));
    return String(c._id) === String(plan.current_session_id) || String(c.active_plan_id ?? "") === String(plan._id);
  });
}

/**
 * A priority's items as the viewer sees them, best first (orderItems): the
 * sessions mapped to it among the newest `mapped` (each one a person drives,
 * listed to the viewer), then, when `refs` are given, each linked task and
 * plan. A task whose owning session is live, listable and filed on this
 * priority is that session alone, carrying the task's id; a plan whose
 * sessions (planSessions) are, likewise, each carrying the plan's id. Filed
 * here is what says the person typed in it (the classifier and the pass file
 * only those, lib/priorityPassSchedule personTyped), and no cheaper stored
 * signal says so; any other session leaves the task or plan its own row. A
 * session appears once. A task or plan outside the priority's workspace never
 * shows, its owner's view included: a ref can outlive the owner's access to it
 * (a team they left). Without `refs` (a list's rows past its link caps) no
 * task or plan is read.
 */
async function itemsFor(r: Reader, reads: LinkReads, p: Priority, refs: PriorityLinkRef[] | null, mapped: number, now: number): Promise<PriorityItem[]> {
  type Through = Pick<PrioritySessionItem, "task" | "task_status" | "task_priority" | "plan">;
  type Found = { session: Doc<"conversations">; mine: boolean; through?: Through } | { item: PriorityItem } | null;
  const standsIn = (c: Doc<"conversations"> | null): c is Doc<"conversations"> => !!c && String(c.priority_id ?? "") === String(p._id) && isLive(listedSessionState(c, now));
  const asSession = async (c: Doc<"conversations">, through?: Through): Promise<Found> => ({ session: c, mine: await reads.mine(c), through });
  // Every read starts at once (each is memoized per call); what they found is laid down below in the order this list names them.
  const mappedRows = await r.sessionsOf(p, mapped);
  const found: Found[] = (await Promise.all<Found | Found[]>([
    ...mappedRows.map(async (row): Promise<Found> => {
      const c = await listable(reads, row);
      return c && asSession(c);
    }),
    ...(refs ?? []).map(async (ref): Promise<Found | Found[]> => {
      if (ref.kind === "task") {
        const t = await reads.task(ref.id);
        if (t?.workspace !== p.workspace) return null;
        const owner = await listable(reads, await reads.owner(t));
        if (standsIn(owner)) return asSession(owner, { task: t.short_id, task_status: t.status, task_priority: t.priority });
        return { item: { kind: "task", id: String(t._id), short_id: t.short_id, title: t.title, state: taskState(t), last_active_at: roundActive(t.updated_at), status: t.status, priority: t.priority, critical: isCriticalTask(t), created_at: t.created_at, closed_at: t.closed_at ?? null, by: ref.by } };
      }
      const plan = await reads.plan(ref.id);
      if (plan?.workspace !== p.workspace) return null;
      const standing = (await Promise.all((await planSessions(reads, plan, mappedRows)).map((c) => listable(reads, c)))).filter(standsIn);
      if (standing.length) return Promise.all(standing.map((c) => asSession(c, { plan: plan.short_id })));
      return { item: { kind: "plan", id: String(plan._id), short_id: plan.short_id, title: plan.title, state: planState(plan), last_active_at: roundActive(plan.updated_at), status: plan.status, done: plan.progress?.done ?? 0, total: plan.progress?.total ?? plan.task_ids?.length ?? 0, by: ref.by } };
    }),
  ])).flat();
  const sessions = new Map<string, PrioritySessionItem>();
  const others: PriorityItem[] = [];
  for (const f of found) {
    if (!f) continue;
    if ("item" in f) { others.push(f.item); continue; }
    const c = f.session;
    const id = String(c._id);
    const had = sessions.get(id);
    // A session owns at most one task (conversations.active_task_id), so this only lays a plan onto a task's stand-in, or repeats one.
    if (had) { Object.assign(had, f.through ?? {}); continue; }
    const session_state = listedSessionState(c, now);
    sessions.set(id, {
      kind: "session",
      id,
      short_id: c.short_id ?? id,
      title: c.title ?? "",
      state: itemStateOfSession(session_state),
      session_state,
      ...(session_state === "killed" && settledDone(c) ? { finished: true as const } : {}),
      last_active_at: roundActive(c.updated_at),
      mine: f.mine,
      started_by_viewer: String(c.user_id) === String(r.viewer),
      ...folderOf(c, r.viewer),
      ...(String(c.priority_id ?? "") === String(p._id) && c.priority_set_by === "person" ? { set_by_person: true } : {}),
      ...f.through,
    });
  }
  return orderItems([...sessions.values(), ...others]);
}

/**
 * The sessions a priority's links reach without holding them, handed to
 * `add`: each linked task's owning session and its newest LINK_TASK_SESSIONS
 * sessions, and each linked plan's current session, as ids, unread, since a
 * count needs only that; only for a task or plan in the priority's workspace,
 * as itemsFor shows them. historyFor counts their typing.
 */
export async function refReach(reads: LinkReads, p: Pick<Priority, "workspace">, refs: PriorityLinkRef[], add: (c: string) => Promise<void>) {
  for (const ref of refs) {
    if (ref.kind === "task") {
      const task = await reads.task(ref.id);
      if (task?.workspace !== p.workspace) continue;
      const owner = await reads.owner(task);
      if (owner) await add(String(owner._id));
      for (const cid of (task.conversation_ids ?? []).slice(-LINK_TASK_SESSIONS)) await add(String(cid));
      continue;
    }
    const plan = await reads.plan(ref.id);
    if (plan?.workspace === p.workspace && plan.current_session_id) await add(String(plan.current_session_id));
  }
}

/** One priority's row as a write echoes it: its mapped sessions as its items, none of its links read (a list or `show` reads them). */
export async function echo(ctx: Ctx, viewer: Id<"users">, id: Id<"priorities">): Promise<PriorityRow> {
  const p: Priority = await ctx.db.get(id);
  const r = await readerFor(ctx, viewer, { leftOut: ctx.leftOut });
  const mapped = await mappedSessions(r, p, listRead(viewer, p));
  const items = await itemsFor(r, linkReads(ctx, r), p, null, listRead(viewer, p), Date.now());
  return { ...rowFor(viewer, p, ownerOf(await owners(ctx, [p]), p), await positionOf(ctx, r, p), items, mapped, await correctionPending(ctx, viewer, p), await sessionRun(ctx, p), await ownSessionFor(ctx, viewer, p), LIST_SESSIONS, current(await readProgress(ctx, p, 1))), items_partial: true };
}

/**
 * At most `total` of the groups' rows (each newest first): every group with
 * rows (a personal workspace has none) its equal share of its newest, so a
 * small workspace is never crowded out by a big one, then the rest by recency.
 */
function fairShare(all: Priority[][], total: number): Priority[] {
  const groups = all.filter((g) => g.length > 0);
  const share = Math.floor(total / Math.max(groups.length, 1));
  const picked = groups.flatMap((g) => g.slice(0, share));
  const rest = groups.flatMap((g) => g.slice(share)).sort((a, b) => b.last_active_at - a.last_active_at);
  return [...picked, ...rest.slice(0, total - picked.length)];
}

/**
 * The priorities the viewer can read in one workspace (or all of theirs).
 * Merged ones only when asked for by status. Without a status or `all`, done
 * and quiet ones only from the last FINISHED_WINDOW_DAYS. The viewer's own are
 * read newest first (by_user_workspace_active, OWN_SCAN_READ rows a workspace,
 * at most OWN_PRIORITIES_READ a status), and `own_truncated` says when more
 * were there; teammates' newest first (by_workspace_status_active), at most
 * TEAMMATE_PRIORITIES_CAP judged in each workspace and TEAMMATE_TOTAL_CAP in
 * all of them (fairShare); with `all` or a status, at most TEAMMATE_ALL_CAP
 * across every workspace together, so no cap multiplies past the read cap.
 * `teammates_truncated` says when any were left out.
 */
export async function visiblePriorities(ctx: Ctx, r: Reader, workspace: string | undefined, statuses: PriorityStatus[] | undefined, all: boolean): Promise<{ rows: Priority[]; own_truncated: boolean; teammates_truncated: boolean }> {
  const status = statuses?.length ? statuses : undefined;
  const since = Date.now() - FINISHED_WINDOW_DAYS * DAY;
  const windowed = (st: PriorityStatus) => !status && !all && (st === "done" || st === "quiet");
  const cap = status || all ? TEAMMATE_ALL_CAP : TEAMMATE_PRIORITIES_CAP;
  const featureOn = featureCheck(ctx);
  const keys = workspace ? (r.held.has(workspace) ? [workspace] : []) : [...r.held];
  const own: Priority[] = [];
  const judged: Priority[] = [];
  let truncated = false;
  let ownTruncated = false;
  const newest = (theirs: Priority[], most: number) => {
    theirs.sort((a, b) => b.last_active_at - a.last_active_at);
    if (theirs.length > most) truncated = true;
    return theirs.slice(0, most);
  };
  const everyWorkspace: Priority[] = [];
  const perWorkspace: Priority[][] = [];
  for (const key of keys) {
    if (!(await featureOn(key))) continue;
    // The viewer's own in this workspace, newest first, in one read split by status.
    const scan: Priority[] = await ctx.db
      .query("priorities")
      .withIndex("by_user_workspace_active", (q: any) => q.eq("user_id", r.viewer).eq("workspace", key))
      .order("desc")
      .take(OWN_SCAN_READ + 1);
    if (scan.length > OWN_SCAN_READ) ownTruncated = true;
    const theirs: Priority[] = [];
    for (const st of status ?? LISTED_STATUSES) {
      const ofStatus = scan.slice(0, OWN_SCAN_READ).filter((p) => p.status === st && (!windowed(st) || p.last_active_at >= since));
      if (ofStatus.length > OWN_PRIORITIES_READ) ownTruncated = true;
      const mine = ofStatus.slice(0, OWN_PRIORITIES_READ);
      own.push(...mine);
      if (!key.startsWith("team:")) continue;
      // Newest first; the viewer's own come back in this read too, so it reads that many more.
      const limit = cap + mine.length;
      const rows: Priority[] = await ctx.db
        .query("priorities")
        .withIndex("by_workspace_status_active", (q: any) => (windowed(st) ? q.eq("workspace", key).eq("status", st).gte("last_active_at", since) : q.eq("workspace", key).eq("status", st)))
        .order("desc")
        .take(limit + 1);
      if (rows.length > limit) truncated = true;
      for (const p of rows.slice(0, limit)) if (!isOwner(r.viewer, p)) theirs.push(p);
    }
    if (status || all) everyWorkspace.push(...theirs);
    else perWorkspace.push(newest(theirs, cap));
  }
  const candidates = status || all ? newest(everyWorkspace, cap) : fairShare(perWorkspace, TEAMMATE_TOTAL_CAP);
  if (candidates.length < perWorkspace.reduce((n, g) => n + g.length, 0)) truncated = true;
  r.prefetch(candidates);
  for (const p of candidates) if (await r.canRead(p)) judged.push(p);
  return { rows: [...own, ...judged], own_truncated: ownTruncated, teammates_truncated: truncated };
}

/**
 * The viewer's own first, then each teammate's; within a person, active
 * before done, quiet and set aside, each in rank order.
 */
export async function listFor(ctx: Ctx, viewer: Id<"users">, args: { workspace?: string; status?: PriorityStatus; statuses?: PriorityStatus[]; all?: boolean; leftOut?: SessionHider }): Promise<PriorityList> {
  const r = await readerFor(ctx, viewer, { refBudget: REF_JUDGE_BUDGET, leftOut: args.leftOut });
  const { rows, own_truncated, teammates_truncated } = await visiblePriorities(ctx, r, args.workspace, args.statuses ?? (args.status ? [args.status] : undefined), !!args.all);
  const people = await owners(ctx, rows);
  // The viewer's own positions come from their whole group, as positionOf, the pin line and a move read them. A teammate's are numbered 1..n in the owner's order over the rows this list judged readable for that owner and workspace, so numbering reads nothing more (positionOf says when a page's number differs).
  const positions = new Map<string, number>();
  for (const ws of new Set(rows.filter((p) => p.status === "active" && isOwner(viewer, p)).map((p) => p.workspace))) {
    for (const [id, at] of positionsOf(await activeGroup(ctx, viewer, ws))) positions.set(id, at);
  }
  for (const [id, at] of positionsOf(rows.filter((p) => !isOwner(viewer, p)))) positions.set(id, at);
  const at = (p: Priority) => positions.get(String(p._id)) ?? Infinity;
  const mine = (p: Priority) => (String(p.user_id) === String(viewer) ? 0 : 1);
  rows.sort((a, b) =>
    mine(a) - mine(b)
    || ownerOf(people, a).name.localeCompare(ownerOf(people, b).name)
    || String(a.user_id).localeCompare(String(b.user_id))
    || a.workspace.localeCompare(b.workspace)
    || STATUS_ORDER[a.status] - STATUS_ORDER[b.status]
    || at(a) - at(b)
    || b.last_active_at - a.last_active_at);
  const byRank = (a: Priority, b: Priority) => at(a) - at(b) || a.workspace.localeCompare(b.workspace) || String(a.user_id).localeCompare(String(b.user_id));
  // Open ones (active, then evaluating: byRank puts the unranked last) show their work.
  const linkedOf = (own: boolean, most: number) => rows.filter((p) => isOwner(viewer, p) === own && isOpenPriority(p)).sort(byRank).slice(0, most).map((p) => String(p._id));
  const newestOf = (own: boolean, statuses: PriorityStatus[], most: number, at: (p: Priority) => number) => rows.filter((p) => isOwner(viewer, p) === own && statuses.includes(p.status)).sort((a, b) => at(b) - at(a)).slice(0, most).map((p) => String(p._id));
  const doneAt = (p: Priority) => p.done_at ?? p.last_active_at;
  const activeAt = (p: Priority) => p.last_active_at;
  const fullLinks = new Set([
    ...linkedOf(true, OWN_LINKED), ...linkedOf(false, TEAMMATE_LINKED),
    ...newestOf(true, STASHED, OWN_STASHED_LINKED, activeAt), ...newestOf(false, STASHED, TEAMMATE_STASHED_LINKED, activeAt),
    ...newestOf(true, ["done"], OWN_DONE_LINKED, doneAt), ...newestOf(false, ["done"], TEAMMATE_DONE_LINKED, doneAt),
  ]);
  // Links judged in rank order (active, then stashed, then done; within each every #1, then each #2), so the ref budget (REF_JUDGE_BUDGET) runs out on the lowest-ranked teammates' priorities. refsFor spends the budget as each call starts, so starting them in that order and awaiting them together keeps it.
  const judgeOrder = (p: Priority) => (isOpenPriority(p) ? 0 : p.status === "done" ? 2 : 1);
  const refsOf = new Map<string, Promise<PriorityLinkRef[]>>();
  for (const p of [...rows].sort((a, b) => judgeOrder(a) - judgeOrder(b) || byRank(a, b))) if (fullLinks.has(String(p._id))) refsOf.set(String(p._id), r.refsFor(p));
  const reads = linkReads(ctx, r);
  const now = Date.now();
  // Each row's reads go at once (every read is memoized per call), in the order the list draws them.
  const out: PriorityRow[] = await Promise.all(rows.map(async (p) => {
    // Full items (its tasks and plans read) for OWN_LINKED of the viewer's own active priorities and TEAMMATE_LINKED teammates' (the read cap), the newest stashed (OWN_STASHED_LINKED, TEAMMATE_STASHED_LINKED) and completed ones (OWN_DONE_LINKED, TEAMMATE_DONE_LINKED); every other row lists the sessions it read already, marked partial so a client never takes them for full ones.
    const refs = (await refsOf.get(String(p._id))) ?? null;
    const [items, mapped, pending, run, own, progress] = await Promise.all([
      itemsFor(r, reads, p, refs, refs ? Math.max(LINK_MAPPED_READ, listRead(viewer, p)) : listRead(viewer, p), now),
      mappedSessions(r, p, listRead(viewer, p)),
      correctionPending(ctx, viewer, p),
      sessionRun(ctx, p),
      ownSessionFor(ctx, viewer, p),
      // Only a priority that has had an orchestrator sends progress: no read for the rest. The newest event says whether an estimate holds.
      p.session_id ? readProgress(ctx, p, 1) : [],
    ]);
    const row = rowFor(viewer, p, ownerOf(people, p), positions.get(String(p._id)) ?? null, items, mapped, pending, run, own, LIST_SESSIONS, current(progress));
    if (!refs) row.items_partial = true;
    if (r.refsCut(p)) row.items_cut = true;
    return row;
  }));
  return { priorities: out, own_truncated, teammates_truncated, ...(args.workspace ? await passTiming(ctx, viewer, args.workspace, Date.now()) : { behind_by_ms: null, next_pass_at: null }) };
}

async function byShortId(ctx: Ctx, shortId: string): Promise<Priority | null> {
  return await ctx.db.query("priorities").withIndex("by_short_id", (q: any) => q.eq("short_id", shortId.trim().toLowerCase())).first();
}

/** A priority the viewer can read, or the plain reason they cannot: one that does not exist and one they cannot read get the same answer. */
export async function readable(ctx: Ctx, r: Reader, shortId: string): Promise<Result<Priority>> {
  const p = await byShortId(ctx, shortId);
  // Access first, so the feature message never tells someone a priority exists.
  if (!p || p.status === "merged" || !(await r.canRead(p))) return { error: `no priority ${shortId} you can see` };
  if (!(await featureCheck(ctx)(p.workspace))) return { error: teamFeatureOffMessage(FEATURE) };
  return p;
}

export async function showFor(ctx: Ctx, viewer: Id<"users">, shortId: string, leftOut?: SessionHider): Promise<Result<PriorityDetail>> {
  const r = await readerFor(ctx, viewer, { leftOut });
  const p = await readable(ctx, r, shortId);
  if ("error" in p) return p;
  const mapped = await mappedSessions(r, p, SHOW_SESSIONS);
  const corrections = await correctionsOf(ctx, viewer, p);
  // The page and the reference card draw every item, for any priority the viewer can read.
  const items = await itemsFor(r, linkReads(ctx, r), p, await r.refsFor(p), SHOW_SESSIONS, Date.now());
  // `show` reads every progress event, whole: its page's History and `show --json` read its percent as of any moment.
  const progress = await readProgress(ctx, p);
  const row = rowFor(viewer, p, ownerOf(await owners(ctx, [p]), p), await positionOf(ctx, r, p), items, mapped, corrections.some((c) => c.status === "pending"), await sessionRun(ctx, p), await ownSessionFor(ctx, viewer, p), Infinity, { ...current(progress), ...(progress.length ? { progress_history: progressHistory(progress) } : {}) });
  // The calls that changed it come from its notes, which are its owner's alone.
  const calls = String(p.user_id) === String(viewer) ? await callsFor(ctx, p) : [];
  return { ...row, corrections: corrections.map(correctionOut), shipped_sessions: await shippedOf(ctx, items), other_sessions: row.sessions, ...(calls.length ? { calls } : {}) };
}

/** The most done sessions `show` asks shipped of. */
const SHIPPED_READ = 50;

/**
 * The done session items whose work reached main: one indexed read each
 * (commits.by_conversation_main, main_at set; undefined sorts below every
 * number), at most SHIPPED_READ. Only `show` asks: the list, across every
 * priority, never does.
 */
async function shippedOf(ctx: Ctx, items: readonly PriorityItem[]): Promise<string[]> {
  const closed = items.filter((i) => i.kind === "session" && i.state === "done").map((i) => i.id).slice(0, SHIPPED_READ);
  const landed = await Promise.all(closed.map((id) => ctx.db.query("commits").withIndex("by_conversation_main", (q: any) => q.eq("conversation_id", id).gt("main_at", 0)).first()));
  return closed.filter((_, i) => landed[i]);
}


/** A priority the viewer owns, or the plain reason they cannot change it. */
export async function owned(ctx: Ctx, viewer: Id<"users">, shortId: string): Promise<Result<Priority>> {
  const p = await readable(ctx, await readerFor(ctx, viewer), shortId);
  if ("error" in p) return p;
  if (String(p.user_id) !== String(viewer)) {
    const name = ((await ctx.db.get(p.user_id)) as any)?.name;
    return { error: `${p.short_id} is ${name ? `${name}'s` : "someone else's"} priority; only they can change it` };
  }
  return p;
}
