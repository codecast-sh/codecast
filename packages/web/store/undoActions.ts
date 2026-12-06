// The animated session gestures. Undo itself is generic: every action these
// call has a spec in store/undo/policies/sessions.ts, so the engine records the
// cells it changed and puts them back through the ordinary action pipeline.
// What stays here is motion (rows collapse out and grow back in) and the
// grouping that makes a multi-row gesture one undo.
import { askRetireInstead } from "../lib/seatKill";
import { soundDormant } from "../lib/sounds";
import { isFavoriteInStore, useInboxStore, type InboxSession } from "./inboxStore";
import type { UserRest } from "@codecast/shared/contracts";
import { withCloseAdvice, type PendingCloseAdvice } from "../lib/closeAdviceBar";
import { lastMessageId, restoreAsked, startCloseAdvice } from "./closeAdvice";
import { registerUndoRevert } from "./undo/onRevert";
import { USER_REST_LABEL } from "./undo/policies/sessions";
import { counted, undoAsOne } from "./undo/labels";
import { toast } from "sonner";
import { killCanceledTasksFor, taskDisplayTitle, type TaskRow } from "../components/triggerTasks";
import { deferUndoGesture, gestureToast, UNDO_RECEIPT_MS } from "./undoStack";

export { USER_REST_LABEL, undoAsOne };

// How long a restored row may take to mount before its entrance is dropped.
const ENTER_WAIT_MS = 1000;
// The sessionEnter / sessionDismiss durations in globals.css.
const ENTER_MS = 250;
const EXIT_MS = 200;

/**
 * Glide the rows after each of `rows` that are on screen from `shift` px off
 * their place back onto it, in step with the row's own clip (same duration and
 * easing as its keyframe). The rows' heights change at once, so the list lays
 * out once, and the glide is a transform the compositor runs without
 * repainting a row; animating a row's height moved every row below it on
 * every frame, and each of them repainted. A row below several of `rows`
 * glides by their sum. Reads every box before writing anything.
 */
function glideFollowers(rows: { row: HTMLElement; shift: number }[], duration: number): Animation[] {
  const live = rows.filter((r) => r.shift && typeof r.row.animate === "function");
  if (live.length === 0 || matchMedia("(prefers-reduced-motion: reduce)").matches) return [];
  let scroller: Element | null = live[0]!.row.parentElement;
  while (scroller && scroller !== document.body && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
  const bottom = (scroller ?? document.documentElement).getBoundingClientRect().bottom;
  const reach = live.reduce((sum, r) => sum + Math.abs(r.shift), 0);
  const shifts = new Map<Element, number>();
  for (const { row, shift } of live) {
    for (let n: Element | null = row; n && n !== scroller && n !== document.body; n = n.parentElement) {
      for (let s = n.nextElementSibling; s; s = s.nextElementSibling) {
        if (s.getBoundingClientRect().top - reach > bottom) break;
        if (!/^(absolute|fixed)$/.test(getComputedStyle(s).position)) shifts.set(s, (shifts.get(s) ?? 0) + shift);
      }
    }
  }
  // A list scrolled to its end clamps its scroll at once when rows give their
  // height back, which drops everything on screen by the clamp in one frame;
  // the content plays that drop over the glide instead, as a collapse did.
  if (scroller && scroller !== document.body) {
    const freed = live.reduce((sum, r) => sum + Math.max(0, r.shift), 0);
    const clamp = Math.max(0, Math.min(freed, scroller.scrollTop + scroller.clientHeight + freed - scroller.scrollHeight));
    if (clamp > 0) for (const el of scroller.children) shifts.set(el, (shifts.get(el) ?? 0) - clamp);
  }
  return [...shifts].filter(([, shift]) => shift).map(([el, shift]) => el.animate([{ transform: `translateY(${shift}px)` }, { transform: "none" }], { duration, easing: "ease-out" }));
}

/**
 * Play the enter animation on a session's row when it next mounts. Call it
 * BEFORE the store write that brings the row back.
 *
 * A MutationObserver callback runs as a microtask right after React inserts
 * the node and before the browser paints, so the first frame of the row is
 * already the first frame of the animation. Adding the class any later (a
 * timer, a rAF) paints the row at full size first, and the keyframe then
 * snaps it to zero height and grows it back: the flash this replaces.
 */
export function animateSessionEnter(id: string, leaving?: Element | null) {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
  const selector = `[data-session-id="${id}"]`;
  // Already on screen: nothing is entering, and animating it would blink it.
  // A row moving between sections is the exception: the card on screen is the
  // one leaving, and the entrance belongs to the copy that mounts in its place.
  const entering = () => Array.from(document.querySelectorAll(selector)).find((el) => el !== leaving);
  if (entering()) return;
  const observer = new MutationObserver(() => {
    const card = entering();
    if (!card) return;
    stop();
    playSessionEnter((card.parentElement ?? card) as HTMLElement);
  });
  const timer = setTimeout(() => stop(), ENTER_WAIT_MS);
  function stop() {
    observer.disconnect();
    clearTimeout(timer);
  }
  observer.observe(document.body, { childList: true, subtree: true });
}

// The row takes its full height at once and is unclipped top down; the rows
// below start where they were and glide down to make room.
function playSessionEnter(row: HTMLElement) {
  glideFollowers([{ row, shift: -row.offsetHeight }], ENTER_MS);
  row.classList.add("session-entering");
  row.addEventListener("animationend", () => row.classList.remove("session-entering"), { once: true });
}

export type HideSessionMode = "stash" | "kill";

type SessionExit = { card: Element | null; row: HTMLElement | null; done: Promise<void>; cutShort: () => void };

/** Collapse session cards out of their list, all in one frame. Done at once
 *  for a card not on screen. `cutShort` stops a collapse still running and
 *  shows the card whole again (the write it waited for ran early). */
function startSessionExit(ids: string[]): SessionExit[] {
  const cards = ids.map((id) => (typeof document === "undefined" ? null : document.querySelector(`[data-session-id="${id}"]`)));
  // The real height (parent + any subagent rows): the row gives it back to the
  // list at once (a negative margin) and the rows below glide up into it.
  const rows = cards.flatMap((card) => {
    const row = card?.parentElement as HTMLElement | null | undefined;
    return row ? [{ row, shift: row.offsetHeight }] : [];
  });
  const glides = glideFollowers(rows, EXIT_MS);
  let finished = false;
  const cutShort = () => {
    if (finished) return;
    finished = true;
    for (const glide of glides) glide.cancel();
    for (const { row } of rows) {
      row.classList.remove("session-dismissing");
      row.style.removeProperty("--row-h");
    }
  };
  return cards.map((card) => {
    const row = rows.find((r) => r.row === card?.parentElement);
    if (!row) return { card: null, row: null, done: Promise.resolve(), cutShort: () => {} };
    row.row.style.setProperty("--row-h", `${row.shift}px`);
    row.row.classList.add("session-dismissing");
    const done = new Promise<void>((resolve) => {
      row.row.addEventListener("animationend", () => resolve(), { once: true });
      // Only for a collapse that never ends (the row left the page). It counts
      // from the keyframe's start: a press that closes a menu first starts it
      // hundreds of ms late, and a timer from the press would commit the
      // write, and remove the row, in the middle of the collapse. The long
      // one covers a collapse that never starts.
      row.row.addEventListener("animationstart", () => setTimeout(resolve, EXIT_MS + 200), { once: true });
      setTimeout(resolve, EXIT_MS + 1800);
    });
    return { card, row: row.row, done: done.then(() => { finished = true; }), cutShort };
  });
}

/**
 * Collapse the cards of `ids` out, then run `commit` (the store write that
 * moves the rows) with the card each one left from. The write waits for the
 * collapse, but the gesture is the user's newest all the same: an undo, redo
 * or history click that arrives during the collapse commits it first
 * (deferUndoGesture) and takes it back, rather than taking back an older
 * entry and letting this one land over its redo.
 */
function afterSessionExits(ids: string[], commit: (leaving: Map<string, Element | null>) => void): Promise<void> {
  const exits = startSessionExit(ids).map((exit, i) => [ids[i]!, exit] as const);
  const leaving = new Map(exits.map(([id, exit]) => [id, exit.card]));
  const run = deferUndoGesture(() => {
    for (const [, exit] of exits) exit.cutShort();
    commit(leaving);
    // A write that only reorders a section (defer) leaves the row on the page:
    // React moves the same node, collapse class and all. Before the next paint
    // it is whole again and grows in where it now sits.
    const kept = exits.flatMap(([, exit]) => (exit.row ? [exit.row] : []));
    if (kept.length && typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        for (const row of kept) {
          if (!row.isConnected || !row.classList.contains("session-dismissing")) continue;
          row.classList.remove("session-dismissing");
          row.style.removeProperty("--row-h");
          playSessionEnter(row);
        }
      });
    }
  });
  return Promise.all(exits.map(([, exit]) => exit.done)).then(run);
}

// One killSessions dispatch carries a patch per conversation, keyed by id, and
// Convex refuses an argument object with more than 1024 keys. A kill of
// thousands (select all on the sessions page) went out as one dispatch, was
// refused on every retry and never reached the server, so it is sent in slices.
const KILL_DISPATCH_ROWS = 500;

/** Bring killed sessions back with `restore`, saying which triggers their
 *  kill canceled come back with them. The re-arm itself happens server side on
 *  the un-hide; this only makes it visible (a once-trigger whose time has
 *  passed re-arms a minute out, and reviving it silently would surprise). */
export function restoreWithTriggerNotice(ids: string[], restore: () => void): void {
  const tasks = Object.values((useInboxStore.getState() as any).agentTasks ?? {}) as TaskRow[];
  const revived = ids.flatMap((id) => killCanceledTasksFor(tasks, id));
  restore();
  if (revived.length) {
    toast.success(
      revived.length === 1
        ? `Re-armed trigger "${taskDisplayTitle(revived[0]!)}" — its kill canceled it`
        : `Re-armed ${revived.length} triggers the kill canceled`,
    );
  }
}

/** Close advice's second answer: bring back only `ids` as one undo, and for
 *  Open, open it at its last message. */
function keepAsked(ids: string[], open: boolean): void {
  restoreWithTriggerNotice(ids, () => restoreAsked(ids, !open));
  if (!open) return;
  const last = lastMessageId(ids[0]!);
  useInboxStore.getState().requestNavigate(ids[0]!, last ? { scrollToMessageId: last } : undefined);
}

/** Kill one session straight through the store, with the gesture's close
 *  advice: for a surface with no card to collapse (the agent dock), which
 *  kills a seat too rather than asking to retire it. */
export function killWithCloseAdvice(id: string): void {
  withCloseAdvice(startCloseAdvice([id], "Killed", { receiptMs: UNDO_RECEIPT_MS, keep: keepAsked }), () => useInboxStore.getState().killSession(id));
}

/** Animate a session card sliding out, then stash or kill it. */
export function animatedHideSession(id: string, mode: HideSessionMode) {
  void animatedHideSessions([id], mode);
}

/** Send and stash. The send may be what creates the session (the new-session
 *  page), so the stash waits for its real id: a stash on the placeholder is
 *  lost when the real row replaces it. */
export function stashAfterSend(id: string) {
  void useInboxStore.getState().awaitConvexId(id)
    .catch(() => id)
    .then((real) => animatedHideSession(real, "stash"));
}

/** Stash or kill a selection as one gesture: every card collapses out, then
 *  all of them are hidden together as one undo. A seat asks to be retired
 *  instead of killed and is left out. Resolves to the ids it hid, and a
 *  Kill's close advice (the gesture's own, for its triggers line). */
export async function animatedHideSessions(ids: string[], mode: HideSessionMode): Promise<{ ids: string[]; advice: PendingCloseAdvice | null }> {
  const list = mode === "kill" ? ids.filter((id) => !askRetireInstead(id)) : ids;
  if (list.length === 0) return { ids: list, advice: null };
  const advice = mode === "kill" ? startCloseAdvice(list, "Killed", { receiptMs: UNDO_RECEIPT_MS, keep: keepAsked }) : null;
  await afterSessionExits(list, () => withCloseAdvice(advice, () => {
    const store = useInboxStore.getState();
    if (mode === "kill") {
      if (list.length === 1) store.killSession(list[0]!);
      else if (list.length <= KILL_DISPATCH_ROWS) store.killSessions(list);
      else {
        undoAsOne(`Killed ${counted(list.length, "session")} (agents stay stopped on undo)`, () => {
          for (let i = 0; i < list.length; i += KILL_DISPATCH_ROWS) store.killSessions(list.slice(i, i + KILL_DISPATCH_ROWS));
        });
      }
    } else {
      undoAsOne(`Stashed ${counted(list.length, "session")}`, () => {
        for (const id of list) store.stashSession(id);
      });
    }
  }));
  return { ids: list, advice };
}

/** Close a selection as one gesture: every card collapses out, then each is
 *  set aside (mid-turn) or closed (store closeSessions), as one undo. A role's
 *  own session closes like any other; nothing asks to retire it. */
export async function animatedCloseSessions(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const advice = startCloseAdvice(ids, "Closed", { receiptMs: UNDO_RECEIPT_MS, keep: keepAsked });
  await afterSessionExits(ids, () => withCloseAdvice(advice, () => {
    const store = useInboxStore.getState();
    if (ids.length === 1) store.closeSession(ids[0]!);
    else if (ids.length <= KILL_DISPATCH_ROWS) store.closeSessions(ids);
    else {
      undoAsOne(`Closed ${counted(ids.length, "session")}`, () => {
        for (let i = 0; i < ids.length; i += KILL_DISPATCH_ROWS) store.closeSessions(ids.slice(i, i + KILL_DISPATCH_ROWS));
      });
    }
  }));
}

/** File sessions under a rest verdict the way stash moves them: each card
 *  collapses out of its section, and once every collapse has ended they are
 *  filed together (one undo) and grow into the section they land in. Dormant
 *  sounds its own cue, once per gesture however many rows it files. */
export async function animatedSetSessionRest(ids: string | string[], rest: UserRest): Promise<void> {
  const list = typeof ids === "string" ? [ids] : ids;
  if (list.length === 0) return;
  if (rest === "dormant") soundDormant();
  const rows = useInboxStore.getState().sessions;
  // Already filed there: the row stays put, so nothing should leave or enter.
  const moving = list.filter((id) => rows[id]?.user_rest !== rest);
  await afterSessionExits(moving, (leaving) => {
    // The entrance arms before the write, so it is on the row's first frame.
    for (const id of moving) animateSessionEnter(id, leaving.get(id));
    const label = `Filed ${counted(list.length, "session")} as ${USER_REST_LABEL[rest]}`;
    undoAsOne(label, () => {
      const store = useInboxStore.getState();
      for (const id of list) store.setSessionRest(id, rest);
    });
  });
}

/**
 * File many sessions under one rest verdict at once: the drop on a status
 * section, the multi-selection menu and the selection bar all land here.
 * Killed rows are skipped; the rest file as one undo.
 */
export function fileSessionsAsRest(ids: string[], rest: UserRest): Promise<void> {
  const store = useInboxStore.getState();
  const rows = ids.map((id) => store.sessions[id]).filter((row): row is InboxSession => !!row);
  const live = rows.filter((row) => !row.inbox_killed_at);
  if (live.length === 0) {
    if (rows.length) toast.error("A killed session can't be filed — restore it first");
    return Promise.resolve();
  }
  return animatedSetSessionRest(live.map((row) => row._id), rest);
}

// An undo that un-hides a session row plays the row's entrance, whichever
// gesture hid it: a stash, a kill, a snooze, a teammate's row the hide forgot.
const HIDE_FIELDS = new Set(["inbox_dismissed_at", "inbox_stashed_at", "inbox_killed_at", "inbox_snoozed_until"]);
registerUndoRevert("sessions", (rows) => {
  for (const { id, cells } of rows) {
    const unhid = cells.some((c) =>
      c.field === undefined
        ? c.hadBefore && !c.hadAfter
        : HIDE_FIELDS.has(c.field) && !!c.after && !c.before);
    if (unhid) animateSessionEnter(id);
  }
});

export type SessionToggle = "pin" | "favorite";

const toggleIsOn = (state: any, id: string, kind: SessionToggle) =>
  kind === "pin" ? !!state.sessions[id]?.is_pinned : isFavoriteInStore(state, id);

/**
 * Pin or favorite a selection the way its first row goes, so a mixed
 * selection ends all on (or all off) instead of flipping each row. Rows
 * already in that end state are left alone, and the one undo and its toast
 * count only the rows that changed.
 */
export function toggleSessionsLikeFirst(ids: string[], kind: SessionToggle): void {
  if (ids.length === 0) return;
  const state = useInboxStore.getState() as any;
  const on = toggleIsOn(state, ids[0]!, kind);
  const changing = ids.filter((id) => toggleIsOn(state, id, kind) === on);
  const verb = kind === "pin" ? (on ? "Unpinned" : "Pinned") : on ? "Unfavorited" : "Favorited";
  const many = changing.length > 1 ? ` ${counted(changing.length, "session")}` : "";
  const confirm = kind === "pin" ? `${verb}${many}` : on ? `Removed${many} from favorites` : `Added${many} to favorites`;
  gestureToast(confirm, () =>
    undoAsOne((entries) => `${verb} ${counted(entries.length, "session")}`, () => {
      for (const id of changing) kind === "pin" ? state.pinSession(id) : state.toggleFavorite(id);
    }),
  );
}

/**
 * Collapse the cards of `ids` out, then run `write` on each, as one undo
 * under `label` (null: no undo group, for a write that is not undoable). For
 * gestures that move a row rather than hide it (defer, snooze): a row that
 * lands in another section on screen grows in there, as a rest verdict does.
 */
export async function animatedMoveSessions(ids: string[], label: string | null, write: (id: string) => void, { enters = true } = {}): Promise<void> {
  if (ids.length === 0) return;
  await afterSessionExits(ids, (leaving) => {
    if (enters) for (const id of ids) animateSessionEnter(id, leaving.get(id));
    const run = () => { for (const id of ids) write(id); };
    if (label) undoAsOne(label, run);
    else run();
  });
}
