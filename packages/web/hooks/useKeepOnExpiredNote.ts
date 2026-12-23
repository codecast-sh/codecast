import { useCallback, useRef, useState } from "react";
import { useMountEffect } from "./useMountEffect";
import type { TemporaryMark } from "./useTemporarySessions";

/** How long the note says "Keeping" after the server answered a Keep, while the conversation is still on its way to the screen. */
const KEEPING_AFTER_ANSWER_MS = 8_000;

/** The expired note's Keep, for the web page and the phone's screen: pressing it takes the row out of the owner's expired list at
 *  once (the store paints the kept session), and until the server answers and the conversation arrives the page would fall back to
 *  "This conversation isn't available". So the note the person pressed on stays, saying it is keeping, until the conversation replaces
 *  it (this view unmounts) or the Keep failed (it comes back, and the failure is told by the caller). `keep` takes the write itself. */
export function useKeepOnExpiredNote(mark: TemporaryMark | null): { shown: TemporaryMark | null; keeping: boolean; keep: (run: () => Promise<unknown>) => void } {
  const [pressed, setPressed] = useState<TemporaryMark | null>(null);
  const latest = useRef(mark);
  latest.current = mark ?? latest.current;
  const alive = useRef(true);
  useMountEffect(() => () => { alive.current = false; });
  const keep = useCallback((run: () => Promise<unknown>) => {
    const held = latest.current;
    if (!held) return;
    setPressed(held);
    run().then(
      () => { setTimeout(() => { if (alive.current) setPressed(null); }, KEEPING_AFTER_ANSWER_MS); },
      () => { if (alive.current) setPressed(null); },
    );
  }, []);
  return { shown: mark ?? pressed, keeping: !!pressed, keep };
}
