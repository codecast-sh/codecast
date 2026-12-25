import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";

/**
 * Inside a reveal band the transcript is the point: the composer waits behind a
 * small button until the reader means to write (or a draft exists). Returns
 * whether the composer is open and the way to open it, which also focuses it.
 */
export function useBandComposer(hasDraft: boolean, boxRef: RefObject<HTMLElement | null>): readonly [boolean, () => void] {
  const [open, setOpen] = useState(hasDraft);
  const focus = useRef(false);
  useLayoutEffect(() => {
    if (!open || !focus.current) return;
    focus.current = false;
    boxRef.current?.querySelector("textarea")?.focus();
  }, [open, boxRef]);
  const openAndFocus = useCallback(() => {
    focus.current = true;
    setOpen(true);
  }, []);
  return [open, openAndFocus];
}
