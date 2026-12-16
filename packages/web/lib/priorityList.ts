// What /priorities draws (components/priorities), derived on read from the
// store's priority rows (their items come from convex priorities.list), the
// history answer (typing per day) and the inbox's live session states.
// Nothing here is stored: each item's live state, the ten days of typing.
import { isCriticalTask, type PriorityHistory, type PriorityItem, type PriorityItemState, type PriorityRow } from "@codecast/shared/contracts/priorities";
import { orderItems } from "@codecast/shared/contracts/priorityDerive";
import type { SessionStatus } from "./sessionStatus";
import type { DrawnMark } from "../store/inboxMark";

export const LIST_DAYS = 10;
const DAY = 86_400_000;

/** "2026-11-25" for a timestamp, in the viewer's local calendar. */
export function localDayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** The last `n` local days, oldest first, today last. */
export function lastDays(n: number, now: number): string[] {
  const d = new Date(now);
  d.setHours(12, 0, 0, 0);
  return Array.from({ length: n }, (_, i) => localDayKey(d.getTime() - (n - 1 - i) * DAY));
}

/** A history series re-keyed onto `days`. */
export function alignCounts(history: PriorityHistory | undefined, days: readonly string[], counts: readonly number[] | undefined): number[] {
  if (!history || !counts) return days.map(() => 0);
  return days.map((d) => {
    const i = history.days.indexOf(d);
    return i === -1 ? 0 : counts[i] ?? 0;
  });
}

/** "just now", "12m", "3h", "2d". */
export function ago(ts: number, now: number): string {
  const m = Math.max(0, Math.round((now - ts) / 60_000));
  if (m < 1) return "just now";
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h}h` : `${Math.round(h / 24)}d`;
}

/** When an evaluating priority's session next checks its goal: "in 40m", "in 2d", or "check due" once the time has passed. */
export function checkLabel(at: number, now: number): string {
  if (at <= now) return "check due";
  const a = ago(now, at);
  return `in ${a === "just now" ? "1m" : a}`;
}

/** "7d", "now": a line's age (itemAgeAt), with no "ago". */
export function ageLabel(ts: number, now: number): string {
  const a = ago(ts, now);
  return a === "just now" ? "now" : a;
}

/** What a line's age counts from: a session's last activity, a task's making. A plan shows its progress instead (null). */
export function itemAgeAt(item: PriorityItem): number | null {
  if (item.kind === "session") return item.last_active_at;
  return item.kind === "task" ? item.created_at ?? null : null;
}

/**
 * Where a session item sorts once the inbox's verdict is laid over it: an ask
 * is handled before this (lineOf), so a needs-you glyph here waits on someone
 * else and reads idle; an error is a failure the person must clear, so it
 * sorts with Needs you; Done is the inbox's finished-and-waiting (its result
 * not yet read), still open as delivered; only a session that left the inbox
 * (dismissed or closed, the Closed mark) is done. Total over SessionStatus, so
 * a new inbox state is a compile error here, never a silent Idle.
 */
const STATE_OF_MARK: Record<SessionStatus, PriorityItemState> = {
  needs_you: "idle", error: "needs_you", working: "working", starting: "working", shipping: "working",
  done: "delivered", dormant: "idle", idle: "idle", stashed: "idle", killed: "done",
};

/**
 * One row of a priority's list as both apps draw it: the server's item
 * (PriorityItem), its state with the inbox's verdict laid over a session,
 * where a press opens it, and for a session the mark its row draws.
 */
export type ItemLine = PriorityItem & {
  /** web's route to it: a session's conversation (or the lead it rides, where the answer is), a task's or a plan's page. */
  href: string;
  /** A session's mark (sessionRowStatus): the inbox's own when it draws the row, else its server state's. */
  mark?: SessionStatus;
  /** A settled session whose work reached main (show's shipped_sessions): its row says Shipped. */
  shipped?: boolean;
};

/** An item's title as its line draws it: a session with none reads "Untitled session", a task or plan its id. */
export const itemTitle = (item: Pick<ItemLine, "kind" | "title" | "short_id">): string => item.title || (item.kind === "session" ? "Untitled session" : item.short_id);


/**
 * A session's row mark: its inbox's mark (Done's check, the stash tray, an
 * error), else its own state's, except that a settled one (Done or Closed)
 * whose work reached main draws done, so shipped work never reads as merely
 * closed, and Needs you shows only on a line that sorts as needs you (one
 * that asks no one the viewer answers for sorts, and reads, idle).
 */
export function sessionRowStatus(s: { mark?: SessionStatus; session_state: SessionStatus; shipped?: boolean; state?: PriorityItemState }): { mark: SessionStatus; shipped: boolean } {
  const own = s.mark ?? s.session_state;
  const mark = own === "needs_you" && s.state != null && s.state !== "needs_you" ? "idle" : own;
  const shipped = !!s.shipped && (mark === "done" || mark === "killed");
  return { mark: shipped ? "done" : mark, shipped };
}

/**
 * An item as the list draws it. A session the inbox draws takes the inbox's
 * verdict: Needs you exactly when it asks the viewer (Questions, Needs You,
 * the Decisions queue, a pinned card waiting on them), or, a teammate's, when
 * it asks its own person; else its mark's state (STATE_OF_MARK). A session the
 * inbox does not draw keeps the server's state, except that the viewer's own
 * needs_you reads idle (nothing asks them through a session their inbox does
 * not draw). A task or a plan stands as the server sent it (with the store's
 * task row laid on first, lib/priorityLive).
 */
function lineOf(item: PriorityItem, live: (conversationId: string) => DrawnMark | undefined, shipped: ReadonlySet<string>): ItemLine {
  if (item.kind === "task") return { ...item, href: `/tasks/${item.short_id}` };
  if (item.kind === "plan") return { ...item, href: `/plans/${item.short_id}` };
  const drawn = live(item.id);
  const was = shipped.has(item.id) ? { shipped: true } : {};
  if (drawn) {
    const asks = drawn.asks || (!item.mine && drawn.mark === "needs_you");
    return { ...item, ...was, state: asks ? "needs_you" : STATE_OF_MARK[drawn.mark], mark: drawn.mark, href: `/conversation/${drawn.target}` };
  }
  if (item.state === "needs_you" && item.mine) return { ...item, ...was, state: "idle", session_state: "idle", href: `/conversation/${item.id}` };
  return { ...item, ...was, href: `/conversation/${item.id}` };
}

/**
 * A task off the critical path ("low priority"): what a priority's row folds
 * and its page draws quiet. A session is never low, whatever task it stands
 * for: a priority always shows its sessions.
 */
export const lowPriority = (item: PriorityItem): boolean => item.kind === "task" && !item.critical;

export type PriorityModel = {
  row: PriorityRow;
  /** Its open sessions, plans and critical tasks, best first (orderItems: needs you, working, idle, unstarted). */
  open: ItemLine[];
  /** Its open low-priority tasks (lowPriority): a list folds them beside "N done", its page draws them quiet after the open ones. */
  low: ItemLine[];
  /** Its done items, most recent first: folded under "N done". */
  done: ItemLine[];
  /** Messages typed into it per shown day. */
  counts: number[];
  /** Its own session, on its owner's row of a priority a session runs (row.session_id): what its title opens. */
  session?: PrioritySessionLine;
};

/** A priority's own session as its row draws it: its state (the inbox's mark, else the server's), and where its title goes. */
export type PrioritySessionLine = { id: string; mark: SessionStatus; href: string };

/**
 * A priority's goal (its done condition) as the conditions it lists: one per
 * line when it is written in lines (a leading "-", "*", "•", "1." or "2)"
 * dropped), else one per clause of a ";" list (a leading "and " dropped from
 * every clause after the first). A goal with no list is one condition.
 */
export function goalParts(goal: string): string[] {
  const lines = goal.split(/\n+/).map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").trim()).filter(Boolean);
  const parts = lines.length > 1 ? lines : goal.split(/;\s+/).map((p, i) => (i > 0 ? p.replace(/^and\s+/i, "") : p).trim()).filter(Boolean);
  return parts.length ? parts : [goal.trim()];
}

/** The row's own session (row.session_id), the inbox's verdict laid over it as over any item; undefined when the row names none. */
function ownSessionOf(row: PriorityRow, live: (conversationId: string) => DrawnMark | undefined): PrioritySessionLine | undefined {
  const id = row.session_id;
  if (!id) return undefined;
  const drawn = live(id);
  if (drawn) return { id, mark: drawn.asks ? "needs_you" : drawn.mark, href: `/conversation/${drawn.target}` };
  // The server's state as lineOf reads it with no live mark: a stale Needs you on the viewer's own reads idle.
  const item = itemsOf(row).find((i) => i.kind === "session" && i.id === id);
  const line = item ? lineOf(item, live, NO_SHIPPED) : undefined;
  return { id, mark: line?.kind === "session" ? line.session_state : "idle", href: `/conversation/${id}` };
}

const NO_ITEMS: PriorityItem[] = [];
const NO_SHIPPED: ReadonlySet<string> = new Set();
const NO_IDS: string[] = [];

/** A row's items: a row cached before items existed has none. */
export const itemsOf = (row: Pick<PriorityRow, "items">): PriorityItem[] => row.items ?? NO_ITEMS;

/**
 * Every priority's model. `live` answers what its inbox draws for a session
 * (by conversation id); the server's state stands for the rest.
 */
export function buildModels(
  rows: readonly PriorityRow[],
  history: PriorityHistory | undefined,
  live: (conversationId: string) => DrawnMark | undefined,
  days: readonly string[],
): PriorityModel[] {
  const lanes = new Map((history?.lanes ?? []).map((l) => [l.short_id ?? l.key, l]));
  return rows.map((row) => {
    // A priority's own page lays show's answer on (lib/priorityDetail PriorityView); a list row has none.
    const shipped = new Set((row as { shipped_sessions?: readonly string[] }).shipped_sessions ?? NO_IDS);
    const lines = orderItems(itemsOf(row).map((i) => lineOf(i, live, shipped)));
    const session = ownSessionOf(row, live);
    return {
      row,
      open: lines.filter((l) => l.state !== "done" && !lowPriority(l)),
      low: lines.filter((l) => l.state !== "done" && lowPriority(l)),
      done: lines.filter((l) => l.state === "done"),
      counts: alignCounts(history, days, lanes.get(row.short_id)?.counts),
      ...(session ? { session } : {}),
    };
  });
}

/** The conversation ids a row's items name (its sessions'), and its own session's when the row names it. */
export function itemSessionIds(row: Pick<PriorityRow, "items" | "session_id">): string[] {
  const ids = itemsOf(row).flatMap((i) => (i.kind === "session" ? [i.id] : []));
  return row.session_id && !ids.includes(row.session_id) ? [...ids, row.session_id] : ids;
}

const workMemo = new WeakMap<PriorityModel, PriorityModel>();
/**
 * A list row's work (web and phone): its own session (model.session), which
 * its title opens, is listed among the work only while it needs you, as the
 * same line any session there draws; else it is left out. Its page lists it
 * always. The same object while the model is.
 */
/** `id` when it is this row's own session or one of its session lines (what its head or an item line lights), else undefined. */
export function sessionHeldBy(m: PriorityModel, id: string | null | undefined): string | undefined {
  if (!id) return undefined;
  if (m.session?.id === id) return id;
  return [m.open, m.low, m.done].some((list) => list.some((d) => d.kind === "session" && d.id === id)) ? id : undefined;
}

export function workModel(m: PriorityModel): PriorityModel {
  const own = m.session?.id;
  if (!own) return m;
  let out = workMemo.get(m);
  if (!out) {
    const keep = (i: ItemLine) => !(i.kind === "session" && i.id === own) || i.state === "needs_you";
    out = { ...m, open: m.open.filter(keep), low: m.low.filter(keep), done: m.done.filter(keep) };
    workMemo.set(m, out);
  }
  return out;
}

// ── Layout ───────────────────────────────────────────────────────────────

export type ListLayout = "phone" | "wide";

/**
 * Under a coarse pointer (a phone, Daylight), a press area at least 44px each
 * way centred on a small control, drawn as its ::after: the look is the same
 * at every pointer. The control is the area's containing block, and nothing
 * between it and its line may clip it.
 */
export const TOUCH_AREA = "relative [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:top-[min(0px,calc(50%-22px))] [@media(pointer:coarse)]:after:bottom-[min(0px,calc(50%-22px))] [@media(pointer:coarse)]:after:left-[min(0px,calc(50%-22px))] [@media(pointer:coarse)]:after:right-[min(0px,calc(50%-22px))] [@media(pointer:coarse)]:after:content-['']";

/** A button 44px tall under a coarse pointer, its look kept on a mouse (the Modern style sizes buttons itself, so it is named too). */
export const COARSE_TALL = "[@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:modern:h-11";

/**
 * The desktop grid for a list at least 520px wide, or on a touch screen at
 * least 900px wide (Daylight, 947), however narrow its sidebars leave the
 * list; a phone-sized list (~370px at 402) folds into the phone layout.
 */
const WIDE_MIN_LIST_WIDTH = 520;
export const TABLET_QUERY = "(pointer: coarse) and (min-width: 900px)";
export const layoutForWidth = (width: number, tablet = false): ListLayout => (tablet || width >= WIDE_MIN_LIST_WIDTH ? "wide" : "phone");

/** A list row's day strip gives way to its title as the list narrows: a day N days old hides at (16 + N)rem and below, so the oldest go first and none show at 16rem. */
const ROW_DAY_HIDE = [
  "[@container(max-width:16rem)]:hidden", "[@container(max-width:17rem)]:hidden", "[@container(max-width:18rem)]:hidden", "[@container(max-width:19rem)]:hidden",
  "[@container(max-width:20rem)]:hidden", "[@container(max-width:21rem)]:hidden", "[@container(max-width:22rem)]:hidden", "[@container(max-width:23rem)]:hidden",
  "[@container(max-width:24rem)]:hidden", "[@container(max-width:25rem)]:hidden",
];

/** The class that hides a day `age` days back; the row strips and the day columns under the list share it, so they drop the same days. */
export const rowDayHide = (age: number) => ROW_DAY_HIDE[Math.min(Math.max(age, 0), ROW_DAY_HIDE.length - 1)];

/**
 * The list's columns, shared by every row and heading so they line up: the
 * rank column (ranks, faces and workspace icons, centred in it), then the
 * text edge every heading and priority title starts at.
 */
export const RANK_COLUMN = { wide: "grid grid-cols-[20px_minmax(0,1fr)] gap-x-2", phone: "grid grid-cols-[16px_minmax(0,1fr)] gap-x-2" } as const;
/** The text edge as a left padding: the rank column and its gap. */
export const TEXT_EDGE = { wide: "pl-[28px]", phone: "pl-[24px]" } as const;
/** The title edge in Workspace grouping, past the face column (24px) and its gap: where its rows' titles start. */
export const FACE_TEXT_EDGE = { wide: "pl-[60px]", phone: "pl-[56px]" } as const;

/** An item on the critical path: a critical task, or a session standing for one. */
export function onCriticalPath(item: PriorityItem): boolean {
  if (item.kind === "task") return item.critical;
  return item.kind === "session" && !!item.task_priority && isCriticalTask({ priority: item.task_priority, status: item.task_status ?? "" });
}

/** Whether a line takes actions (web's hover cluster, the phone's ⋯): an open item the viewer may act on (their own session; a task or plan on their own priority). */
export function itemActionable(item: ItemLine, owner: boolean): boolean {
  if (item.state === "done") return false;
  // A session the inbox does not hold still takes them (an old idle one is what a person most wants closed): lib/holdSessions fetches its row first.
  return item.kind === "session" ? item.mine : owner;
}

/**
 * The task an item's High priority raises onto the critical path (both apps'
 * item actions): a task off it, or the open task off it a session stands for.
 * Null on the critical path and for a session that stands for no task.
 */
export function raisableTask(item: PriorityItem): string | null {
  if (onCriticalPath(item)) return null;
  if (item.kind === "task") return item.short_id;
  return item.kind === "session" && item.task && item.task_status !== "done" && item.task_status !== "dropped" ? item.task : null;
}

type SessionLine = Extract<ItemLine, { kind: "session" }>;
/** Clear finished's sessions: the viewer's own among a model's open and low lines that their inbox reads Done or idle (not working, asking, asleep or stashed). Never the priority's own session (model.session), which Clear finished would close. */
export function finishedSessions(m: Pick<PriorityModel, "open" | "low" | "session">): SessionLine[] {
  const own = m.session?.id;
  return [...m.open, ...m.low].filter((item): item is SessionLine => {
    if (item.kind !== "session" || !item.mine || item.id === own) return false;
    // Its own mark, not the line's: a session marked Needs you reads idle on a line that asks no one the viewer answers for, but it is not finished.
    const mark = item.mark ?? item.session_state;
    return mark === "done" || mark === "idle";
  });
}

const leftoverMemo = new WeakMap<PriorityModel, PriorityModel>();
/** What a finished priority left open: its sessions and plans off the critical path, then its open low-priority tasks. A Completed timeline entry draws them under its head. */
export function leftoverModel(m: PriorityModel): PriorityModel {
  let out = leftoverMemo.get(m);
  if (!out) {
    out = { ...m, open: m.open.filter((i) => !onCriticalPath(i)), done: [] };
    leftoverMemo.set(m, out);
  }
  return out;
}
