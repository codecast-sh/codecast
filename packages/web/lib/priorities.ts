// Priorities as pure functions over the rows convex/priorities.ts returns:
// each owner's active priorities in order and their finished and past ones
// after, the paints the store's priority actions make and the restore when
// the server refuses one, and the pass's timing. What the list page derives
// from them lives in lib/priorityList.
import type { PriorDone, PriorityCorrection, PriorityDetail, PriorityHistory, PriorityHistoryLane, PriorityItem, PriorityList, PriorityRow, PrioritySessionItem, PriorityStatus, PriorityTaskItem } from "@codecast/shared/contracts/priorities";
import type { PriorityDetailRow } from "./priorityDetail";
import { effectivePriorityOrder, isCriticalTask, lastPriorityKey, placePriority, priorityPositions, rankSourceOf } from "@codecast/shared/contracts/priorities";
import { lookup } from "./liveEntities";
import { taskItemState } from "./priorityLive";
import { serverErrorText } from "./errorCause";
import { isOpen, isSleeping } from "./priorityFilters";

export type { PriorityRow };

/**
 * A rank badge's fill and digits: cyan, every priority surface's colour, taken 30% toward the theme's text so the
 * background-coloured digits stay legible in every theme (cream on the classic light cyan alone is about 2.9:1).
 */
export const RANK_FILL = "bg-[color-mix(in_srgb,var(--sol-cyan)_70%,var(--sol-text))] text-sol-bg";
/** The rank's cyan as ink, for a mark that stands beside the ranks without being one: an evaluating priority's ring and filled goal flag. */
export const RANK_INK = "text-[color:color-mix(in_srgb,var(--sol-cyan)_70%,var(--sol-text))]";

/** When the viewer's pass here runs, beside the list's rows (shared/contracts PriorityList). */
export type PriorityListMeta = Pick<PriorityList, "next_pass_at" | "behind_by_ms">;

/** The rows the store mirrors, out of a list answer. */
export function listRows(payload: PriorityList | null | undefined): PriorityRow[] | undefined {
  return payload?.priorities;
}

/** The pass timing out of a list or timing answer (priorities.timing). */
export function listMeta(payload: PriorityListMeta | null | undefined): PriorityListMeta {
  return { next_pass_at: payload?.next_pass_at ?? null, behind_by_ms: payload?.behind_by_ms ?? null };
}

/** The list says a pass runs now: its next pass is due. */
export function passDue(meta: PriorityListMeta, now: number): boolean {
  return meta.next_pass_at != null && meta.next_pass_at <= now;
}

/** Under this the pass is on time and the header says nothing: it runs once a day, so a day's lag plus its run is normal. */
export const BEHIND_SHOWN_MS = 26 * 3_600_000;

/** "Behind by 30h" once the pass is more than a day and two hours late, else null. */
export function behindLabel(ms: number | null | undefined): string | null {
  if (ms == null || ms <= BEHIND_SHOWN_MS) return null;
  return `Behind by ${Math.floor(ms / 3_600_000)}h`;
}

/** "Next pass 3:00 PM" today, "Next pass Wed 3:00 PM" on another day; null with no time or one already past. */
export function nextPassLabel(at: number | null | undefined, now: number): string | null {
  if (at == null || at <= now) return null;
  const when = new Date(at);
  const time = when.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  const sameDay = when.toDateString() === new Date(now).toDateString();
  return `Next pass ${sameDay ? time : `${when.toLocaleDateString("en-US", { weekday: "short" })} ${time}`}`;
}

/** Where a priority opens: its own page; with `session`, at that session's row, highlighted (PriorityPage). */
export function priorityHref(shortId: string, session?: string): string {
  const page = `/priorities/${encodeURIComponent(shortId)}`;
  return session ? `${page}?session=${encodeURIComponent(session)}` : page;
}

export type { PriorityDetail, PriorityHistory, PriorityHistoryLane };

/** Who set the rank, in words: the person's own placement, or the pass's. */
export function rankProvenance(row: Pick<PriorityRow, "rank" | "rank_source" | "mine" | "owner">): string | null {
  // A teammate's row says nothing of who placed it: the scale behind it counts priorities the viewer cannot see.
  if (row.rank == null || row.rank_source == null) return null;
  if (row.rank_source !== "person") return "ranked by AI";
  return row.mine ? "you placed it" : `${row.owner || "owner"} placed it`;
}



const sameOwner = (a: PriorityRow, b: PriorityRow) => String(a.user_id) === String(b.user_id) && a.workspace === b.workspace;

// The paints the store's priority actions make on their draft rows
// (store/prioritiesSlice), in place. The server's push settles each one.

/**
 * Every displayed rank, the one place the page, the pills and the phone read
 * it: each owner's open priorities (lib/priorityFilters isOpen) numbered 1..n
 * per workspace, so a completed one leaves no gap and holds no rank. The
 * viewer's rows read `rank` and `rank_source` live from their places
 * (shared/contracts/priorities priorityPositions), not the server's
 * snapshot, so a move paints at once. A teammate's row is renumbered in the
 * server's order over their open rows (the viewer never moves it). A row
 * whose rank holds is the same row.
 */
export function withLiveRanks(rows: readonly PriorityRow[]): PriorityRow[] {
  const positions = priorityPositions(rows.filter((r) => r.mine && isOpen(r)), (r) => String(r._id));
  const theirs = new Map<string, PriorityRow[]>();
  for (const r of rows) {
    // A teammate's row the server gave no rank keeps none.
    if (r.mine || !isOpen(r) || r.rank == null) continue;
    const k = `${r.user_id}|${r.workspace}`;
    theirs.set(k, [...(theirs.get(k) ?? []), r]);
  }
  for (const g of theirs.values()) byServerRank(g).forEach((r, i) => positions.set(String(r._id), i + 1));
  return rows.map((r) => {
    const rank = positions.get(String(r._id)) ?? null;
    // A teammate's row is not told who placed it.
    const rank_source = r.mine ? rankSourceOf(r) : r.rank_source;
    if (rank === r.rank && rank_source === r.rank_source) return r;
    // The same object for the same row and rank, so a list keyed on row identity (the page's memoized rows) keeps it.
    const was = reranked.get(r);
    if (was && was.rank === rank && was.rank_source === rank_source) return was;
    const next = { ...r, rank, rank_source };
    reranked.set(r, next);
    return next;
  });
}
const reranked = new WeakMap<PriorityRow, PriorityRow>();

/** Where the person moves a priority: a position (1 = first), or one up or down. */
export type PriorityMove = number | "up" | "down";

/**
 * A move as the person sees it (a displayed rank, or one up or down among
 * the owner's open priorities, withLiveRanks) as the position among all the
 * owner's active ones that the server and paintMove place by, where a
 * completed priority still holds its place. The moved row lands just before
 * the open one it is dropped on, or just after the last open one. A row the
 * rows do not hold, one not open, or an owner with nothing completed keeps
 * the move as it is.
 */
export function storedMove(rows: readonly PriorityRow[], shortId: string, to: PriorityMove): PriorityMove {
  const row = rows.find((r) => r.short_id === shortId);
  if (!row || !isOpen(row)) return to;
  const order = effectivePriorityOrder(rows.filter((r) => sameOwner(r, row)));
  const open = order.filter(isOpen);
  // Nothing completed among them: the two orders are one.
  if (open.length === order.length) return to;
  const at = open.indexOf(row) + 1;
  const target = Math.max(1, Math.min(open.length, to === "up" ? at - 1 : to === "down" ? at + 1 : Math.round(to)));
  const rest = order.filter((r) => r !== row);
  const others = open.filter((r) => r !== row);
  if (target === at) return order.indexOf(row) + 1;
  return target <= others.length ? rest.indexOf(others[target - 1]) + 1 : rest.indexOf(others[others.length - 1]) + 2;
}

/** Places a priority as the server's move does (shared/contracts/priorities placePriority): its person_pos between its new neighbours'. */
export function paintMove(rows: PriorityRow[], shortId: string, to: PriorityMove): void {
  const row = rows.find((r) => r.short_id === shortId);
  if (!row || row.status !== "active") return;
  const peers = rows.filter((r) => sameOwner(r, row) && r.status !== "merged");
  const at = effectivePriorityOrder(peers).indexOf(row) + 1;
  for (const w of placePriority(peers, row, to === "up" ? at - 1 : to === "down" ? at + 1 : to)) {
    if (w.person_pos !== undefined) w.row.person_pos = w.person_pos;
    else w.row.ai_rank = w.ai_rank ?? null;
  }
}

/**
 * Stash leaves the ranking. Restore brings a priority back to the ranked list
 * as the server's restore does (convex priorityWrite doSetAside): a sleeping
 * one wakes in its place, a quiet one comes back to the place it holds, any
 * other (stashed, done, closed) last, as the pass's, its close and its hide
 * cleared. Reopening a priority the pass marked done or quiet becomes the
 * person's call.
 */
export function paintStatus(rows: PriorityRow[], shortId: string, status: "active" | "set_aside"): void {
  const row = rows.find((r) => r.short_id === shortId);
  if (!row) return;
  const snoozed = row.snoozed_until != null;
  // Cleared fields are undefined, as the server's rows leave them out (convex priorityRead rowFor).
  row.snoozed_until = undefined;
  if (status === "active" && row.status === "active" && snoozed) return;
  if (status === "active" && row.status === "quiet") {
    row.status = "active";
    row.status_set_by = "person";
    return;
  }
  row.person_pos = null;
  row.ai_rank = status === "active" ? lastPriorityKey(rows.filter((r) => sameOwner(r, row))) : null;
  if (status === "active") {
    row.status_set_by = row.status === "done" && row.status_set_by !== "person" ? "person" : "pass";
    row.done_at = null;
    row.abandoned = undefined;
    row.archived = undefined;
  }
  row.status = status;
}

/** Snooze until a time (it keeps its place and sleeps until then), or wake it now (null). */
export function paintSnooze(row: PriorityRow, until: number | null): void {
  if (row.status === "active") row.snoozed_until = until ?? undefined;
}

/** Hide a done or closed priority from the Completed timeline, or show it again. */
export function paintArchive(row: PriorityRow, archived: boolean): void {
  if (row.status !== "done") return;
  row.archived = archived || undefined;
}
/** The inbox's conversation rows, by _id: each carries its own priority link (store/priorityOrder sessionPriorityOf). */
type ConversationLinks = Record<string, { priority_id?: string | null; title?: string } | undefined>;

/** The rows a write paints: the list's, and the detail rows (lib/priorityDetail) a page or a reference opened. */

export type PaintState = { priorities: Record<string, PriorityRow>; priorityDetails?: Record<string, PriorityDetailRow>; sessions?: ConversationLinks };

/** A session's own link, painted with the write that moves it, so the inbox's ranks and order follow at once. */
function relink(s: PaintState, conversationId: string | undefined, priorityId: string | null) {
  const conv = conversationId ? s.sessions?.[conversationId] : undefined;
  if (conv) conv.priority_id = priorityId;
}

const detailOf = (s: PaintState, shortId: string) => Object.values(s.priorityDetails ?? {}).find((d) => d.short_id === shortId);

/** The priority a write paints: the list's row, else the detail's own copy of one the list does not hold. */
export function paintedRow(s: PaintState, shortId: string): PriorityRow | undefined {
  return (lookup(s.priorities, shortId) as PriorityRow | undefined) ?? detailOf(s, shortId)?.base;
}

/** Its orchestrator's start: the priority names the session at once, so its goal line offers Discuss, never a second Start. One it already has stands. */
export function paintOrchestratorStart(s: PaintState, shortId: string, session: string): void {
  const row = paintedRow(s, shortId);
  if (row?.mine && !row.session_id) row.session_id = session;
}

/** A move on a priority the list does not hold (the phone opens one page): its own rank steps, as the server's echo will say. */
export function paintDetachedMove(row: PriorityRow, to: PriorityMove): void {
  if (row.status !== "active" || row.rank == null) return;
  row.rank = Math.max(1, to === "up" ? row.rank - 1 : to === "down" ? row.rank + 1 : to);
  row.rank_source = "person";
}

export function paintTitle(row: PriorityRow, title: string): void {
  const next = title.trim();
  if (next) row.title = next;
}

/** The person marks a priority done, or closes it unfinished (`abandon`, an ✕ in the timeline): it leaves the ranking and the pass keeps it done. */
export function paintPriorityDone(row: PriorityRow, now: number, abandon = false): void {
  row.done_at = row.status === "done" ? row.done_at ?? now : now;
  row.status = "done";
  row.status_set_by = "person";
  row.abandoned = abandon || undefined;
  row.snoozed_until = undefined;
  row.person_pos = null;
  row.ai_rank = null;
}

/** The undo of the person's Mark done or Close: the status, place and snooze it had (convex priorityWrite doUndoPriorityDone). */
export function paintUndoPriorityDone(row: PriorityRow, prior: PriorDone): void {
  row.status = prior.status;
  row.status_set_by = prior.status_set_by ?? "pass";
  row.person_pos = prior.person_pos ?? null;
  row.ai_rank = prior.ai_rank ?? null;
  row.snoozed_until = prior.snoozed_until;
  row.done_at = null;
  row.abandoned = undefined;
}

/** What Mark done replaces on `row`, for its undo; null for a row it cannot take back (already done). */
export function priorDoneOf(row: Pick<PriorityRow, "status" | "status_set_by" | "person_pos" | "ai_rank" | "snoozed_until">): PriorDone | null {
  if (row.status !== "active" && row.status !== "evaluating" && row.status !== "quiet" && row.status !== "set_aside") return null;
  return {
    status: row.status,
    ...(row.status_set_by === "person" || row.status_set_by === "session" ? { status_set_by: row.status_set_by } : {}),
    ...(row.person_pos != null ? { person_pos: row.person_pos } : {}),
    ...(row.ai_rank != null ? { ai_rank: row.ai_rank } : {}),
    ...(row.snoozed_until != null ? { snoozed_until: row.snoozed_until } : {}),
  };
}

/**
 * Where a priority's items live, one home per id: the detail's full items
 * while a page or card holds its live `show` answer for a row the list reads
 * in part (lib/priorityDetail), else the row itself (or the detail's base).
 * Every write paints only there and every reader reads only there
 * (priorityInStore, withHomeItems), so the list and the page paint together.
 */
export function itemsHome(s: PaintState, row: PriorityRow): { items?: PriorityItem[] } {
  const detail = detailOf(s, row.short_id);
  return detail?.items ? detail : row;
}

/** Who a priority is passed to, as its row draws its owner. */
export type PriorityTaker = { id: string; name: string; image: string | null };

/** One of the person's priorities passed to a teammate: theirs now, out of the person's order (convex priorityHandoff doPass). */
export function paintPass(row: PriorityRow, to: PriorityTaker): void {
  row.user_id = to.id;
  row.owner = to.name;
  row.owner_image = to.image;
  row.mine = false;
  row.person_pos = null;
  row.rank_source = null;
}

/** One priority merged into another of the owner's: its items join (each once), its sessions follow, its counts add, and it is merged. */
export function paintMerge(s: PaintState, from: PriorityRow, into: PriorityRow): void {
  const home = itemsHome(s, into);
  const held = new Set((home.items ?? []).map((i) => i.id));
  home.items = [...(home.items ?? []), ...(itemsHome(s, from).items ?? []).filter((i) => !held.has(i.id))];
  const { finished: af, in_flight: ai } = into.counts;
  const { finished: bf, in_flight: bi } = from.counts;
  // A merged work path only when both sides were settled under it: else the server's next read says.
  const work = af != null && ai != null && bf != null && bi != null ? { finished: af + bf, in_flight: ai + bi } : {};
  into.counts = { critical_done: into.counts.critical_done + from.counts.critical_done, critical_total: into.counts.critical_total + from.counts.critical_total, ...work };
  into.sessions = [...from.sessions, ...into.sessions];
  into.session_count += from.session_count;
  for (const conv of Object.values(s.sessions ?? {})) if (conv?.priority_id === from._id) conv.priority_id = into._id;
  from.status = "merged";
  from.status_set_by = "person";
  from.person_pos = null;
  from.ai_rank = null;
}

/**
 * What a session's item becomes on the priority it leaves: nothing, or, when
 * it stood for one of the priority's tasks, that task again as its own row
 * (convex priorityRead itemsFor lists it once no session there stands for it).
 */
function leftBehind(s: PaintState & { tasks?: Record<string, any> }, item: PrioritySessionItem): PriorityItem[] {
  if (!item.task || !item.task_status || !item.task_priority) return [];
  const t = lookup(s.tasks, item.task) as { _id?: string; title?: string; created_at?: number } | undefined;
  const status = item.task_status;
  return [{
    kind: "task", id: t?._id ? String(t._id) : item.task, short_id: item.task, title: t?.title ?? item.task, status, priority: item.task_priority,
    critical: isCriticalTask({ priority: item.task_priority, status }), state: taskItemState(status), last_active_at: item.last_active_at, created_at: t?.created_at ?? item.last_active_at, by: "pass",
  }];
}

/** Whether a session's short id names `session`, given as its short id or its _id (whose first 7 characters are the short id). */
const isSession = (shortId: string, session: string) => shortId === session || (session.length > shortId.length && session.startsWith(shortId));

/** Takes a session (by short id or _id) off a priority's items, its stand-in task left behind; unless it stays on the priority, off its sessions too. Returns its item. */
function takeSession(s: PaintState, row: PriorityRow, session: string, stays: boolean): PrioritySessionItem | undefined {
  let taken: PrioritySessionItem | undefined;
  const home = itemsHome(s, row);
  const at = (home.items ?? []).findIndex((i) => i.kind === "session" && isSession(i.short_id, session));
  if (at !== -1) {
    taken = home.items![at] as PrioritySessionItem;
    home.items = [...home.items!.slice(0, at), ...leftBehind(s, taken), ...home.items!.slice(at + 1)];
  }
  if (!stays && row.sessions.some((x) => isSession(x.short_id, session))) {
    row.sessions = row.sessions.filter((x) => !isSession(x.short_id, session));
    row.session_count = Math.max(0, row.session_count - 1);
  }
  return taken;
}

/**
 * The person puts one of their sessions on a priority, from the one it shows
 * on or from none: the pass never moves it. `session` is its short id or its
 * _id (a short id is the _id's first 7 characters).
 */
export function paintSessionMove(s: PaintState, session: string, from: PriorityRow | undefined, to: PriorityRow): void {
  if (from === to) return;
  const held = from?.sessions.find((x) => isSession(x.short_id, session));
  const item = from ? takeSession(s, from, session, false) : undefined;
  const short = item?.short_id ?? held?.short_id ?? session.slice(0, 7);
  const conv = item?.id ?? (s.sessions?.[session] ? session : undefined);
  const entry = { short_id: short, title: item?.title ?? held?.title ?? (conv ? s.sessions?.[conv]?.title : undefined) ?? "", set_by_person: true };
  if (!to.sessions.some((x) => x.short_id === short)) to.session_count += 1;
  to.sessions = [entry, ...to.sessions.filter((x) => x.short_id !== short)];
  if (item) {
    const { task: _t, task_status: _s, task_priority: _p, plan: _pl, ...own } = item;
    const home = itemsHome(s, to);
    home.items = [{ ...own, set_by_person: true }, ...(home.items ?? []).filter((i) => i.id !== item.id)];
  }
  relink(s, conv, to._id);
}

/** The person puts a task on one of their priorities (convex priorityWrite doTaskMove): its row joins that priority's items as theirs and leaves `from`'s. */
export function paintTaskMove(s: PaintState & { tasks?: Record<string, any> }, task: string, from: PriorityRow | undefined, to: PriorityRow): void {
  if (from === to) return;
  const isIt = (i: PriorityItem) => i.kind === "task" && i.short_id === task;
  let was: PriorityTaskItem | undefined;
  if (from) {
    const home = itemsHome(s, from);
    was = (home.items ?? []).find(isIt) as PriorityTaskItem | undefined;
    if (was) home.items = home.items!.filter((i) => !isIt(i));
  }
  const t = lookup(s.tasks, task) as { _id?: string; title?: string; status?: string; priority?: string; created_at?: number; updated_at?: number } | undefined;
  if (!was && !t) return;
  const status = t?.status ?? was?.status ?? "open";
  const priority = t?.priority ?? was?.priority ?? "medium";
  const now = Date.now();
  const item: PriorityTaskItem = {
    kind: "task", id: String(t?._id ?? was?.id), short_id: task, title: t?.title ?? was?.title ?? task, status, priority,
    critical: isCriticalTask({ priority, status }), state: taskItemState(status), last_active_at: t?.updated_at ?? was?.last_active_at ?? now,
    created_at: t?.created_at ?? was?.created_at ?? now, by: "person",
  };
  const home = itemsHome(s, to);
  home.items = [item, ...(home.items ?? []).filter((i) => !isIt(i))];
}

/** "Not this priority": the session (its short id or _id) leaves it, and the pass never maps it there again. */
export function paintSessionNotThis(s: PaintState, session: string, from: PriorityRow): void {
  const item = takeSession(s, from, session, false);
  relink(s, item?.id ?? (s.sessions?.[session] ? session : undefined), null);
}

/** What the person's New priority sends (convex priorities.create): its workspace and title, and the task or call action item it is made from. */
export type PriorityCreate = { workspace: string; title: string; task?: string; from_call?: string; call_item?: string };

/** The row a New priority paints until the real one, carrying the same client key, supersedes it (store/clientSyncRegistry altKey). */
export const localPriorityId = (clientKey: string) => `local-priority-${clientKey}`;

/**
 * The person makes a priority of their own (convex priorityCreate
 * doWebCreate): active, last in their order in its workspace, as the server
 * places it among `theirs` (the person's rows in that workspace), holding the
 * call action item it was made from. A task it is made from is the caller's
 * to paint on (paintTaskMove). Returns the row.
 */
export function paintCreate(s: PaintState, clientKey: string, init: PriorityCreate, me: { _id: string; name?: string; image?: string | null }, theirs: readonly PriorityRow[]): PriorityRow {
  const id = localPriorityId(clientKey);
  const now = Date.now();
  s.priorities[id] = {
    _id: id, short_id: id, title: init.title.trim(), summary: "", status: "active", rank: null, person_pos: null, ai_rank: lastPriorityKey(theirs),
    rank_source: "ai", status_set_by: "pass", serves: null, items: [], counts: { critical_done: 0, critical_total: 0, finished: 0, in_flight: 0 }, workspace: init.workspace,
    user_id: me._id, owner: me.name ?? "", owner_image: me.image ?? null, mine: true, first_seen_at: now, last_active_at: now, done_at: null,
    session_count: 0, session_count_more: false, sessions: [], correction_pending: false, client_key: clientKey, steps: [],
    ...(init.from_call ? { from_call: init.from_call } : {}),
    ...(init.from_call && init.call_item ? { call_items: [{ call: init.from_call, item: init.call_item }] } : {}),
  };
  return s.priorities[id];
}

/** A correction the person wrote: the row reads "correction pending" until a pass reads it, and the page lists it. */
export function paintCorrection(s: PaintState, row: PriorityRow, correction: PriorityCorrection): void {
  row.correction_pending = true;
  const detail = detailOf(s, row.short_id);
  if (detail) detail.corrections = [correction, ...detail.corrections];
}

/** A deleted correction leaves the page, and "correction pending" goes with the last one still waiting. */
export function paintCorrectionDelete(s: PaintState, correctionId: string): void {
  const detail = Object.values(s.priorityDetails ?? {}).find((d) => d.corrections.some((c) => c._id === correctionId));
  if (!detail) return;
  detail.corrections = detail.corrections.filter((c) => c._id !== correctionId);
  const row = paintedRow(s, detail.short_id);
  if (!row) return;
  const waiting = detail.corrections.filter((c) => c.status === "pending");
  row.correction_pending = waiting.length > 0;
}

/** A teammate's active priorities in the order the server numbered them (their rows carry no place on the scale). */
function byServerRank(rows: PriorityRow[]): PriorityRow[] {
  return rows.filter((r) => r.status === "active").sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || b.last_active_at - a.last_active_at);
}

/** `sleeping` is the group's Sleeping fold (soonest to wake first), `past` its Stashed fold (quiet and stashed). */
export type OwnerGroup = { user_id: string; owner: string; mine: boolean; active: PriorityRow[]; sleeping: PriorityRow[]; past: PriorityRow[] };

const PAST_ORDER: Partial<Record<PriorityStatus, number>> = { done: 0, quiet: 1, set_aside: 2 };


/** One group per owner, the viewer's first, then by name: active in rank order, sleeping by when it wakes, then done, quiet and stashed. Evaluating ones are the page's Evaluating section's (lib/priorityFilters evaluatingRows). */
export function ownerGroups(rows: readonly PriorityRow[]): OwnerGroup[] {
  const groups: OwnerGroup[] = [];
  for (const r of rows) {
    if (r.status === "merged" || r.status === "evaluating") continue;
    let g = groups.find((x) => x.user_id === String(r.user_id));
    if (!g) groups.push((g = { user_id: String(r.user_id), owner: r.owner, mine: r.mine, active: [], sleeping: [], past: [] }));
    (isSleeping(r) ? g.sleeping : r.status === "active" ? g.active : g.past).push(r);
  }
  groups.sort((a, b) => Number(b.mine) - Number(a.mine) || a.owner.localeCompare(b.owner) || a.user_id.localeCompare(b.user_id));
  for (const g of groups) {
    g.active = g.mine ? effectivePriorityOrder(g.active) : byServerRank(g.active);
    g.sleeping.sort((a, b) => (a.snoozed_until ?? 0) - (b.snoozed_until ?? 0));
    g.past.sort((a, b) => (PAST_ORDER[a.status] ?? 9) - (PAST_ORDER[b.status] ?? 9) || (b.done_at ?? b.last_active_at) - (a.done_at ?? a.last_active_at));
  }
  return groups;
}

const shortDate = (at: number) => new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" });

/** What a finished or past priority's row says where its count would be. */
export function pastBadge(row: Pick<PriorityRow, "status" | "done_at" | "last_active_at" | "abandoned">): string {
  if (row.status === "done") return `${row.abandoned ? "✕ Closed" : "✓ Done"} ${row.done_at ? shortDate(row.done_at) : ""}`.trim();
  if (row.status === "quiet") return `Idle since ${shortDate(row.last_active_at)}`;
  return "Stashed";
}

/** A sleeping priority's one-liner: "Wakes Mon Dec 15", with the time when it wakes today or tomorrow ("Wakes tomorrow 9 AM"). */
export function wakesLabel(at: number, now: number): string {
  const d = new Date(at);
  const day = (t: number) => new Date(t).toDateString();
  const time = d.toLocaleTimeString("en-US", { hour: "numeric", ...(d.getMinutes() ? { minute: "2-digit" } : {}) });
  if (day(at) === day(now)) return `Wakes today ${time}`;
  if (day(at) === day(now + 86_400_000)) return `Wakes tomorrow ${time}`;
  const date = d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", ...(d.getFullYear() !== new Date(now).getFullYear() ? { year: "numeric" } : {}) });
  return `Wakes ${date.replace(/,/g, "")}`;
}

/** An item as its row paints it. */
function itemSig(i: PriorityItem): string {
  const base = `${i.kind}.${i.id}.${i.short_id}.${i.state}.${i.last_active_at}.${i.title}`;
  if (i.kind === "task") return `${base}.${i.status}.${i.priority}.${i.critical ? 1 : 0}`;
  if (i.kind === "plan") return `${base}.${i.status}.${i.done}/${i.total}`;
  return `${base}.${i.session_state}.${i.mine ? 1 : 0}.${i.started_by_viewer ? 1 : 0}.${i.set_by_person ? 1 : 0}.${i.task ?? ""}.${i.task_status ?? ""}.${i.task_priority ?? ""}.${i.plan ?? ""}`;
}

/** What a priority row paints, for the store reader's wake signature. */
export function prioritySig(r: PriorityRow): string {
  const sessions = r.sessions.map((s) => `${s.short_id}:${s.title}`).join(",");
  const items = (r.items ?? []).map(itemSig).join(",");
  const calls = (r.call_items ?? []).map((c) => `${c.call}.${c.item}`).join(",");
  return [r.rank, r.person_pos, r.ai_rank, r.status, r.snoozed_until, r.abandoned, r.archived, r.title, r.summary, r.serves, r.done_at, r.last_active_at, r.owner, r.owner_image, r.correction_pending, r.counts.critical_done, r.counts.critical_total, r.counts.finished, r.counts.in_flight, r.session_run ? 1 : 0, r.session_id, r.done_when, r.goal_brief, r.check_at, r.progress ? `${r.progress.pct}.${r.progress.confidence}.${r.progress.at}` : "", sessions, items, r.items_partial ? 1 : 0, r.items_cut ? 1 : 0, calls].join("|");
}

/** The person's controls, as the page hands them to its rows. */
export type PriorityWrites = {
  move: (shortId: string, to: PriorityMove) => void;
  setAside: (shortId: string) => void;
  /** Back into the ranked list: wakes a sleeping one, and brings back a stashed, quiet, done or closed one. */
  restore: (shortId: string) => void;
  /** Close it unfinished: done, with an ✕ in the Completed timeline. */
  close: (shortId: string) => void;
  /** Sleep until a time (ms), keeping its place; null wakes it now. */
  snooze: (shortId: string, until: number | null) => void;
  /** Hide a done or closed priority from the Completed timeline, or show it again. */
  archive: (shortId: string, archived: boolean) => void;
  /** The person's title for one of their priorities: the pass keeps it. */
  renamePriority: (shortId: string, title: string) => void;
  markDone: (shortId: string) => void;
  /** The undo of the person's own done: the priority back at its prior status and place. */
  undoDone: (shortId: string, prior: PriorDone) => void;
  merge: (shortId: string, into: string) => void;
  /** To a teammate, with the sessions and open tasks the person holds on it. */
  pass: (shortId: string, to: PriorityTaker) => void;
  /** A session (its short id or _id) from the priority it shows on (empty: none) to another. */
  moveSession: (session: string, from: string, to: string) => void;
  /** A task (its short id) onto one of the person's priorities, off the one it shows on (empty: none). */
  moveTask: (task: string, from: string, to: string) => void;
  /** A new priority of the person's own, made from a task (off `from`, the one of theirs it shows on) or a call's action item. */
  create: (init: PriorityCreate & { from?: string }) => void;
  sessionNotThis: (session: string, from: string) => void;
  correct: (shortId: string, text: string) => void;
  deleteCorrection: (correctionId: string) => void;
};

/**
 * A write whose paint the server may refuse: runs it, and on a refusal puts
 * the rows as they were before it back and reports the server's reason. Any
 * other failure is a write still on its way (the outbox retries it), so its
 * paint stays.
 */
export async function writeOrRestore<T>(
  write: () => Promise<unknown>,
  before: T,
  restore: (rows: T) => void,
  onError: (message: string, error: unknown) => void,
  refused: (error: unknown) => boolean,
): Promise<void> {
  try {
    await write();
  } catch (e) {
    if (!refused(e)) return;
    restore(before);
    onError(serverErrorText(e), e);
  }
}
