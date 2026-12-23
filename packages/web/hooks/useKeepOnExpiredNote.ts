import { useCallback, useRef, useState } from "react";
import { useInboxStore } from "../store/inboxStore";
import { isRefusedDispatchError } from "../store/mutativeMiddleware";
import { useMountEffect } from "./useMountEffect";
import type { TemporaryMark } from "./useTemporarySessions";

/** How long the note says "Keeping" after the server answered a Keep, while the conversation is still on its way to the screen. */
const KEEPING_AFTER_ANSWER_MS = 8_000;

/** The expired note's Keep, for the web page and the phone's screen: pressing it takes the row out of the owner's expired list at
 *  once (the store paints the kept session), and until the server answers and the conversation arrives the page would fall back to
 *  "This conversation isn't available". So the note the person pressed on stays, saying it is keeping, until the conversation replaces
 *  it (this view unmounts), the Keep failed (it comes back, and the failure is told by the caller) or the server refused it.
 *
 *  The server's answer is read from the store, never from the write's own promise (which settles when the write is queued, and a Keep
 *  with no connection waits in the queue for as long as it takes): the answer puts the session's row back, as kept, or as what the
 *  server holds it as. An expired row back after the Keep took it out is a refusal: the note is the expired one again, and says so
 *  (`refused`). `keep` takes the write itself. */
export function useKeepOnExpiredNote(id: string | null | undefined, mark: TemporaryMark | null): { shown: TemporaryMark | null; keeping: boolean; refused: boolean; keep: (run: () => Promise<unknown>) => void } {
  // The note belongs to the session it was pressed on: the page that moves to another session (or an expired one) starts from nothing.
  const [pressed, setPressed] = useState<{ id: string; mark: TemporaryMark } | null>(null);
  const [refusedId, setRefusedId] = useState<string | null>(null);
  const latest = useRef<{ id: string; mark: TemporaryMark } | null>(null);
  if (id && mark) latest.current = { id, mark };
  const alive = useRef(true);
  // The watch on the store for the answer of the last Keep: it ends with the answer, with the next press, or with the view.
  const unwatch = useRef<() => void>(() => {});
  useMountEffect(() => () => { alive.current = false; unwatch.current(); });
  const keep = useCallback((run: () => Promise<unknown>) => {
    const held = latest.current;
    if (!held || held.id !== id) return;
    const clear = () => { if (alive.current) setPressed((p) => (p?.id === held.id ? null : p)); };
    let taken = false;
    unwatch.current();
    const off = unwatch.current = useInboxStore.subscribe((s: any) => {
      const row = s.temporarySessions?.[held.id];
      if (!row) { taken = true; return; }
      if (!taken) return;
      off();
      if (row.phase === "expired") { clear(); if (alive.current) setRefusedId(held.id); } else setTimeout(clear, KEEPING_AFTER_ANSWER_MS);
    });
    setPressed(held);
    setRefusedId(null);
    // A Keep that could not be sent, or lost its connection on the way, stays queued and the note holds. One the server refused for good
    // is the caller's to tell, and the note comes back at once.
    run().catch((e: unknown) => { if (isRefusedDispatchError(e)) { off(); clear(); } });
  }, [id]);
  const mine = pressed && pressed.id === id ? pressed : null;
  return { shown: mark ?? mine?.mark ?? null, keeping: !!mine, refused: refusedId === id && !mine, keep };
}
