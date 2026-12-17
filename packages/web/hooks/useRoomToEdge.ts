import { useLayoutEffect, useState, type RefObject } from "react";

const MARGIN = 8;

/** The room between an anchor and the window's edge on `side`, less `gap`
 *  (the popover's own offset from the anchor) and a margin, for a popover
 *  that opens from it: its max height. Measured before paint while `open`,
 *  and again on a resize. Undefined while closed or unmeasured. */
export function roomToEdge(rect: { top: number; bottom: number }, viewportHeight: number, side: "above" | "below", gap: number): number {
  return Math.max(0, Math.floor(side === "above" ? rect.top - gap - MARGIN : viewportHeight - rect.bottom - gap - MARGIN));
}

export function useRoomToEdge(anchorRef: RefObject<HTMLElement | null>, open: boolean, side: "above" | "below" = "above", gap = 12): number | undefined {
  const [room, setRoom] = useState<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (!open) return setRoom(undefined);
    const measure = () => {
      const r = anchorRef.current?.getBoundingClientRect();
      if (r) setRoom(roomToEdge(r, window.innerHeight, side, gap));
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [open, side, gap, anchorRef]);
  return room;
}
