import { useEffect, useRef } from 'react';

// What a far jump owes the list around its window: dim it while the window
// loads, and once the target is in the loaded window, scroll to it, light the
// highlight and bring the list back. The screen owns the list; this owns the
// order and the timer, so a new far jump that dims the list while an earlier
// one is still landing is tested instead of read off the screen.

/** The lay-out delay before the scroll: the inverted list lays out a fresh
 *  window first (onScrollToIndexFailed retries one that lays out later). */
export const LANDING_DELAY_MS = 250;

export type JumpLandingDeps = {
  /** The screen's pending scroll: set when a jump starts, cleared when it lands. */
  pendingScrollId: string | null;
  /** The loaded window. */
  messages: ReadonlyArray<{ _id: string }>;
  setPendingScrollId: (messageId: string | null) => void;
  /** Mark the target the moment it is found (no timer), so the sticky pill's
   *  landing hold takes over from its pending form in the same frame. */
  markTarget: (messageId: string) => void;
  scrollToLoaded: (messageId: string) => boolean;
  flash: (messageId: string) => void;
  /** Dim the list: a far jump waits for its window. */
  dim: () => void;
  /** Bring the list back at full opacity. */
  undim: () => void;
};

export function useJumpLanding(deps: JumpLandingDeps): void {
  const latest = useRef(deps);
  latest.current = deps;
  const landing = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelLanding = () => {
    if (landing.current !== null) clearTimeout(landing.current);
    landing.current = null;
  };

  // A far jump waits over a second for its window while the list keeps
  // painting the old frame; dim it so the wait reads as in flight rather than
  // a stall. A jump that starts while an earlier one is still landing takes
  // that landing with it: its fade-in would undo this dim and its scroll would
  // chase a window that is about to be replaced.
  const pending = deps.pendingScrollId;
  useEffect(() => {
    if (!pending) return;
    cancelLanding();
    latest.current.dim();
  }, [pending]);

  // The target is in the loaded window: scroll to it and light the highlight.
  // Depends on the ARRAY, not its length: a jump between two 50+50 windows can
  // land a new window of identical length.
  const messages = deps.messages;
  useEffect(() => {
    if (!pending || messages.length === 0) return;
    if (!messages.some((m) => m._id === pending)) return;
    const target = pending;
    const d = latest.current;
    d.setPendingScrollId(null);
    d.markTarget(target);
    // Flash INSIDE the timeout, with the scroll: fired at effect time the 3s
    // highlight is partly spent before the fresh window has even laid out.
    cancelLanding();
    landing.current = setTimeout(() => {
      landing.current = null;
      latest.current.scrollToLoaded(target);
      latest.current.flash(target);
      latest.current.undim();
    }, LANDING_DELAY_MS);
  }, [pending, messages]);

  useEffect(() => cancelLanding, []);
}
