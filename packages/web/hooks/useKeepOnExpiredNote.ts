import { useCallback, useRef, useState } from "react";
import { useMountEffect } from "./useMountEffect";
import type { TemporaryMark } from "./useTemporarySessions";

/** How long the note says "Keeping" after the server answered a Keep, while the conversation is still on its way to the screen. */
const KEEPING_AFTER_ANSWER_MS = 8_000;

/** The expired note's Keep, for the web page and the phone's screen: pressing it takes the row out of the owner's expired list at
 *  once (the store paints the kept session), and until the server answers and the conversation arrives the page would fall back to
 *  "This conversation isn't available". So the note the person pressed on stays, saying it is keeping, until the conversation replaces
 *  it (this view unmounts) or the Keep failed (it comes back, and the failure is told by the caller). `keep` takes the write itself. */
export function useKeepOnExpiredNote(id: string | null | undefined, mark: TemporaryMark | null): { shown: TemporaryMark | null; keeping: boolean; keep: (run: () => Promise<unknown>) => void } {
  // The note belongs to the session it was pressed on: the page that moves to another session (or an expired one) starts from nothing.
  const [pressed, setPressed] = useState<{ id: string; mark: TemporaryMark } | null>(null);
  const latest = useRef<{ id: string; mark: TemporaryMark } | null>(null);
  if (id && mark) latest.current = { id, mark };
  const alive = useRef(true);
  useMountEffect(() => () => { alive.current = false; });
  const keep = useCallback((run: () => Promise<unknown>) => {
    const held = latest.current;
    if (!held || held.id !== id) return;
    setPressed(held);
    const clear = () => { if (alive.current) setPressed((p) => (p?.id === held.id ? null : p)); };
    run().then(() => { setTimeout(clear, KEEPING_AFTER_ANSWER_MS); }, clear);
  }, [id]);
  const mine = pressed && pressed.id === id ? pressed : null;
  return { shown: mark ?? mine?.mark ?? null, keeping: !!mine, keep };
}
