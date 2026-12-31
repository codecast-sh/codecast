import { useCallback, useEffect, useRef, useState } from 'react';
import { shouldLoadOlder } from '@codecast/web/components/conversationScroll';

/** Scrolled this far up from the newest message, the reader is looking back, and the scroll itself asks for older pages. */
export const LOOKING_BACK_PX = 400;

/** How long the list gets to draw a landed page before its height is read. */
const SETTLE_MS = 300;

type Paging = {
  /** Clean chat is on and the transcript is loaded. */
  on: boolean;
  hasMoreAbove: boolean;
  loadingOlder: boolean;
  loadingNewer: boolean;
  /** The last read of an older page failed: the pill asks for it again. */
  olderFailed: boolean;
  /** The oldest loaded message, so each page that lands is looked at once. */
  oldestId: string | undefined;
  load: () => void;
};

/**
 * Clean chat hides the agent's work, so a page of 200 messages may draw nothing
 * at all, and a list too short to scroll can never ask for what is above it.
 * This loads older pages, one at a time, until the list is long enough for the
 * scroll to take over. Give the list's viewport and content heights to the two
 * callbacks it returns.
 */
export function useFillCleanChat(paging: Paging): { onViewportHeight: (h: number) => void; onContentHeight: (h: number) => void } {
  const { on, hasMoreAbove, loadingOlder, loadingNewer, olderFailed, oldestId } = paging;
  const latest = useRef(paging);
  latest.current = paging;
  const heights = useRef({ viewport: 0, content: 0 });
  const [underfilled, setUnderfilled] = useState(false);
  const measure = useCallback((part: Partial<{ viewport: number; content: number }>) => {
    const h = Object.assign(heights.current, part);
    setUnderfilled(h.viewport > 0 && h.content <= h.viewport + LOOKING_BACK_PX);
  }, []);

  useEffect(() => {
    if (!on || !oldestId) return;
    if (!shouldLoadOlder({ underfilled, failed: olderFailed, hasMoreAbove, isLoadingOlder: loadingOlder, isLoadingNewer: loadingNewer, nearTop: false, userScrolled: false, cooldownActive: false })) return;
    const timer = setTimeout(() => latest.current.load(), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [on, oldestId, underfilled, olderFailed, hasMoreAbove, loadingOlder, loadingNewer]);

  return {
    onViewportHeight: useCallback((viewport: number) => measure({ viewport }), [measure]),
    onContentHeight: useCallback((content: number) => measure({ content }), [measure]),
  };
}
