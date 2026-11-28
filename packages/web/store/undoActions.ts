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
    const target = (card.parentElement ?? card) as HTMLElement;
    // Drive the keyframe off the row's real height (it may hold a parent card
    // plus subagent cards) so it never coasts on a short row or clips a tall one.
    target.style.setProperty("--row-h", `${target.offsetHeight}px`);
    target.classList.add("session-entering");
    target.addEventListener("animationend", () => {
      target.classList.remove("session-entering");
      target.style.removeProperty("--row-h");
    }, { once: true });
  });
  const timer = setTimeout(() => stop(), ENTER_WAIT_MS);
  function stop() {
    observer.disconnect();
    clearTimeout(timer);
  }
  observer.observe(document.body, { childList: true, subtree: true });
}

export type HideSessionMode = "stash" | "kill";
/** `hidden` = "Stash and hide": the stash survives trigger wakes (stash mode only). */
export type HideSessionOpts = { hidden?: boolean };

type SessionExit = { card: Element | null; done: Promise<void>; cutShort: () => void };

/** Collapse a session card out of its list. Done at once when the card is not
 *  on screen. `cutShort` stops a collapse still running and shows the card
 *  whole again (the write it waited for ran early). */
function startSessionExit(id: string): SessionExit {
  const card = typeof document === "undefined" ? null : document.querySelector(`[data-session-id="${id}"]`);
  const wrapper = card?.parentElement as HTMLElement | null | undefined;
  if (!wrapper) return { card: null, done: Promise.resolve(), cutShort: () => {} };
  // Measure the real height (parent + any subagent rows) so the collapse
  // animates the whole stack, not just the first 80px the old cap allowed.
  wrapper.style.setProperty('--row-h', `${wrapper.offsetHeight}px`);
  wrapper.classList.add('session-dismissing');
  let finished = false;
  const done = new Promise<void>((resolve) => {
    const finish = () => {
      finished = true;
      resolve();
    };
    wrapper.addEventListener('animationend', finish, { once: true });
    setTimeout(finish, 250);
  });
  return {
    card,
    done,
    cutShort: () => {
      if (finished) return;
      finished = true;
      wrapper.classList.remove('session-dismissing');
      wrapper.style.removeProperty('--row-h');
    },
  };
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
  const exits = ids.map((id) => [id, startSessionExit(id)] as const);
  const leaving = new Map(exits.map(([id, exit]) => [id, exit.card]));
  const run = deferUndoGesture(() => {
    for (const [, exit] of exits) exit.cutShort();
    commit(leaving);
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
export function animatedHideSession(id: string, mode: HideSessionMode, opts?: HideSessionOpts) {
  void animatedHideSessions([id], mode, opts);
}

/** Stash or kill a selection as one gesture: every card collapses out, then
 *  all of them are hidden together as one undo. A seat asks to be retired
 *  instead of killed and is left out. Resolves to the ids it hid, and a
 *  Kill's close advice (the gesture's own, for its triggers line). */
export async function animatedHideSessions(ids: string[], mode: HideSessionMode, opts?: HideSessionOpts): Promise<{ ids: string[]; advice: PendingCloseAdvice | null }> {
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
      const verb = opts?.hidden ? "Stashed and hid" : "Stashed";
      undoAsOne(`${verb} ${counted(list.length, "session")}`, () => {
        for (const id of list) store.stashSession(id, opts);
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

/** Close a selection as one gesture: every card collapses out, then each is
 *  set aside (mid-turn) or closed (store closeSessions), as one undo. A role's
 *  own session closes like any other; nothing asks to retire it. */
export async function animatedCloseSessions(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await afterSessionExits(ids, () => {
    const store = useInboxStore.getState();
    if (ids.length === 1) store.closeSession(ids[0]!);
    else if (ids.length <= KILL_DISPATCH_ROWS) store.closeSessions(ids);
    else {
      undoAsOne(`Closed ${counted(ids.length, "session")}`, () => {
        for (let i = 0; i < ids.length; i += KILL_DISPATCH_ROWS) store.closeSessions(ids.slice(i, i + KILL_DISPATCH_ROWS));
      });
    }
  });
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
