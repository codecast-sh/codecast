import { useCallback, useEffect, useRef } from 'react';
import { planMessageJump } from '@/lib/scrollToMessage';

// The one jump to a message on the phone's transcript (navigator, Ask this
// session's chips, the recap tile, the ?message= deep link). The screen owns
// the list, the highlight and the pending-scroll state; this owns the decision
// and the order of calls, so the order is tested against the real conversation
// hook instead of read off the screen.
//
// Every jump outside the loaded window goes through the hook's
// jumpToTimestamp, which re-arms its window machinery whatever came before.
// Setting the ?message= param alone does not: the hook keys its target on the
// message id, so a second jump to the SAME id (after jump-to-end dismissed it,
// or after the window moved on) changes nothing, and the list stays dimmed
// waiting for a scroll that never comes. A message with no timestamp in the
// store (an assistant message an Ask answer cites: the navigator keeps only
// user messages) is looked up first for that reason.

export type MessageJumpDeps = {
  /** The conversation this screen shows: a change drops any answer in flight. */
  conversationId: string;
  /** The ?message= route param, if the route carries one. */
  paramMessageId?: string;
  /** The screen's pending scroll: it goes null when a jump has landed. */
  pendingScrollId: string | null;
  /** The loaded window, oldest first. */
  messagesRef: { readonly current: ReadonlyArray<{ _id: string }> };
  /** A timestamp the store already holds for a message outside the window. */
  knownTimestamp: (messageId: string) => number | undefined;
  /** The server's timestamp for a message of this conversation: null when it
   *  is deleted or unreadable. */
  lookupTimestamp: (messageId: string) => Promise<number | null>;
  scrollToLoaded: (messageId: string) => boolean;
  flash: (messageId: string) => void;
  /** The conversation hook's jumpToTimestamp. */
  jumpToTimestamp: (timestamp: number) => void;
  /** Put the target in the route, as the navigator always has. */
  setParams: (messageId: string) => void;
  /** Take the target out of the route again. */
  clearParam: () => void;
  /** The conversation hook's abandonJump: a window still loading for a jump
   *  the reader moved on from is ignored when it arrives. */
  abandonWindow: () => void;
  setPendingScrollId: (messageId: string | null) => void;
  /** The jump has nowhere to land: the screen takes its dim off the list. */
  onUnreachable: () => void;
};

/** How long a jump may stay pending before the dim comes off by itself. A far
 *  jump is one lookup plus one window fetch, a second or two on a good link and
 *  a few more on a slow one. 8s is past that, so a jump that is merely slow
 *  still lands, and short enough that a list left dimmed by a failed fetch (the
 *  conversation hook only logs it) reads as a hiccup, not a freeze. */
export const JUMP_SAFETY_TIMEOUT_MS = 8000;

export function useMessageJump(deps: MessageJumpDeps): {
  jumpToMessage: (messageId: string) => void;
  /** Drop the jump in flight (jump-to-end, jump-to-start): its answer is
   *  ignored, a window it already started loading is dropped with its
   *  ?message= param, and the dim comes off. */
  cancel: () => void;
} {
  const latest = useRef(deps);
  latest.current = deps;
  // Only the newest jump or deep-link check may act on its answer.
  const seq = useRef(0);
  // The id the last jump already looked up, so its own setParams does not
  // look it up a second time through the param effect below.
  const lookedUp = useRef<string | null>(null);

  // The safety net: a jump that has not landed by the timeout is dropped like
  // an unreachable one, whatever kept it from landing.
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearTimer = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, []);

  // Nowhere to land (or no longer wanted): no pending scroll, no dim.
  const unreachable = useCallback(() => {
    lookedUp.current = null;
    clearTimer();
    latest.current.setPendingScrollId(null);
    latest.current.onUnreachable();
  }, [clearTimer]);

  // The message whose window the hook has started to load and that has not
  // landed: only such a jump leaves a window to drop and a param to clear.
  const started = useRef<string | null>(null);

  // Drop what a jump left behind in the conversation hook and the route.
  const abandon = useCallback(() => {
    if (started.current === null) return;
    started.current = null;
    latest.current.abandonWindow();
    latest.current.clearParam();
  }, []);

  const cancel = useCallback(() => {
    seq.current++;
    abandon();
    unreachable();
  }, [abandon, unreachable]);

  const arm = useCallback(() => {
    clearTimer();
    timer.current = setTimeout(cancel, JUMP_SAFETY_TIMEOUT_MS);
  }, [clearTimer, cancel]);

  // The screen clears its pending id when the jump lands.
  const pending = deps.pendingScrollId;
  useEffect(() => {
    if (pending === null) {
      clearTimer();
      started.current = null;
    }
  }, [pending, clearTimer]);

  // A session change (the org route reuses the screen) or an unmount drops
  // whatever is in flight: its answer belongs to a conversation that is gone.
  const conversationId = deps.conversationId;
  // It touches nothing of the hook or route: they now belong to the next one.
  useEffect(() => () => {
    seq.current++;
    started.current = null;
    unreachable();
  }, [conversationId, unreachable]);

  const jumpToMessage = useCallback((messageId: string) => {
    const d = latest.current;
    const mine = ++seq.current;
    const plan = planMessageJump(d.messagesRef.current, messageId, d.knownTimestamp);
    if (plan.kind === 'scroll') {
      // An earlier jump still waiting for its window will never land now.
      if (timer.current !== null) {
        abandon();
        unreachable();
      }
      d.scrollToLoaded(messageId);
      d.flash(messageId);
      return;
    }
    d.setPendingScrollId(messageId);
    arm();
    const land = (timestamp: number) => {
      lookedUp.current = messageId;
      started.current = messageId;
      latest.current.jumpToTimestamp(timestamp);
      latest.current.setParams(messageId);
    };
    if (plan.timestamp !== undefined) {
      land(plan.timestamp);
      return;
    }
    d.lookupTimestamp(messageId).then(
      (timestamp) => {
        if (mine !== seq.current) return;
        if (timestamp === null) unreachable();
        else land(timestamp);
      },
      () => { if (mine === seq.current) unreachable(); },
    );
  }, [abandon, unreachable, arm]);

  // A ?message= param that arrives from outside (a deep link, a notification)
  // owes the same scroll as the one the screen opened with, and the same
  // answer when the message is gone: the hook finds no target for it and the
  // list would stay dimmed for good.
  const param = deps.paramMessageId;
  useEffect(() => {
    if (!param) return;
    latest.current.setPendingScrollId(param);
    arm();
    const alreadyLookedUp = lookedUp.current === param;
    lookedUp.current = null;
    if (alreadyLookedUp) return;
    const mine = ++seq.current;
    latest.current.lookupTimestamp(param).then(
      (timestamp) => { if (timestamp === null && mine === seq.current) unreachable(); },
      // Offline or failed: the conversation hook asks the same question itself.
      () => {},
    );
  }, [param, unreachable, arm]);

  return { jumpToMessage, cancel };
}
