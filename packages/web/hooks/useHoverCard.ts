// The hover card's open/close timing, kept out of the component file: an
// export that is not a component makes the module a failed Fast Refresh
// boundary, so every save re-executes its importers.
import { useCallback, useContext, useRef, useState, useEffect } from "react";
import { HoverCardsOff } from "../lib/hoverCardsOff";

const HOVER_CARD_OPEN_MS = 200;
const HOVER_CARD_CLOSE_MS = 150;

export function useHoverCard() {
  const [shown, setShown] = useState(false);
  // A surface that opens nothing on hover (HoverCardsOff) keeps the card shut, whatever asks.
  const off = useContext(HoverCardsOff);
  const open = shown && !off;
  const setOpen = useCallback((next: boolean) => setShown(next && !off), [off]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancel = useCallback(() => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
  }, []);
  // A pointer enter is held until the pointer itself moves. Content scrolling
  // under a still pointer fires an enter on every row it carries past, with no
  // move after it; a real hover's enter is followed at once by a move with
  // movement. A window mousemove listener, live only while held, releases it.
  // Leaving the trigger (closeSoon) drops the hold first, so a held move is
  // always inside it, and no caller has to wire anything for its card to open.
  const unhold = useRef<(() => void) | null>(null);
  const release = useCallback(() => { unhold.current?.(); unhold.current = null; }, []);
  // Always cancel any pending timer before scheduling the next one: the
  // flicker ("disappears then comes back") was a stale close timer surviving
  // re-entry into the card.
  const openSoon = useCallback(function openSoon(e?: { type: string }) {
    cancel();
    release();
    if (off) return;
    if (e?.type === "mouseenter") {
      const moved = (m: MouseEvent) => { if (m.movementX || m.movementY) openSoon(); };
      window.addEventListener("mousemove", moved, { passive: true });
      unhold.current = () => window.removeEventListener("mousemove", moved);
      return;
    }
    timer.current = setTimeout(() => setOpen(true), HOVER_CARD_OPEN_MS);
  }, [cancel, release, off, setOpen]);
  const closeSoon = useCallback(() => { cancel(); release(); timer.current = setTimeout(() => setOpen(false), HOVER_CARD_CLOSE_MS); }, [cancel, release, setOpen]);
  const closeNow = useCallback(() => { cancel(); release(); setOpen(false); }, [cancel, release, setOpen]);
  // eslint-disable-next-line no-restricted-syntax -- drops the pending open/close timer and a held enter's listener when the card goes away
  useEffect(() => () => { cancel(); release(); }, [cancel, release]);
  return { open, setOpen, openSoon, closeSoon, closeNow, cancel };
}
