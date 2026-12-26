import { useCallback, useRef, useSyncExternalStore } from "react";
import { useInboxStore } from "../store/inboxStore";
import { keepNotes, keepWatches, refuseKeep, setKeepNote, subscribeKeepNotes, type KeepNote } from "../store/keepNotes";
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
 *  That the server accepted is read from the store, never from the write's own promise (which settles when the write is queued, and a Keep
 *  with no connection waits in the queue for as long as it takes): the answer puts the session's row back, as kept, or as what the
 *  server holds it as. An expired row back after the Keep took it out is a refusal, and so is the server's own refusal of the write,
 *  which is all a session deleted meanwhile gets: the note is the expired one again, and says so (`refused`). `keep` takes the write
 *  itself. */
export function useKeepOnExpiredNote(id: string | null | undefined, mark: TemporaryMark | null): { shown: TemporaryMark | null; keeping: boolean; refused: boolean; keep: (run: () => Promise<unknown>) => void } {
  // The note belongs to the session it was pressed on: the page that moves to another session (or an expired one) starts from nothing.
  // A note is the account's who pressed it: another account on this window never reads it.
  const user = useInboxStore((s) => s.currentUser?._id);
  const stored = useSyncExternalStore(subscribeKeepNotes, () => (id ? keepNotes.get(id) : undefined), () => undefined);
  const note = stored && stored.user === user ? stored : undefined;
  const latest = useRef<{ id: string; mark: TemporaryMark } | null>(null);
  if (id && mark) latest.current = { id, mark };
  // A refusal is told on the view it came back to, and forgotten when that view goes.
  const viewed = useRef<string | null | undefined>(id);
  viewed.current = id;
  useMountEffect(() => () => { const was = viewed.current; if (was && keepNotes.get(was)?.state === "refused") setKeepNote(was, null); });
  const keep = useCallback((run: () => Promise<unknown>) => {
    const held = latest.current;
    if (!held || held.id !== id) return;
    const user = useInboxStore.getState().currentUser?._id;
    const mine: KeepNote = { mark: held.mark, state: "keeping", user };
    const clear = () => { if (keepNotes.get(held.id) === mine) setKeepNote(held.id, null); };
    let taken = false;
    keepWatches.get(held.id)?.();
    const off = () => { unsubscribe(); if (keepWatches.get(held.id) === off) keepWatches.delete(held.id); };
    const unsubscribe = useInboxStore.subscribe((s: any) => {
      const row = s.temporarySessions?.[held.id];
      if (!row) { taken = true; return; }
      if (!taken) return;
      off();
      if (row.phase === "expired") { if (keepNotes.get(held.id) === mine) setKeepNote(held.id, { mark: held.mark, state: "refused", user }); } else setTimeout(clear, KEEPING_AFTER_ANSWER_MS);
    });
    keepWatches.set(held.id, off);
    setKeepNote(held.id, mine);
    // A Keep that could not be sent, or lost its connection on the way, stays queued and the note holds. One the server refused for good
    // ends it here, also when the row never comes back (the session was deleted meanwhile). The same refusal of a queued Keep, sent again
    // later, reaches the note from the dispatch binding. What went wrong is the caller's to tell.
    run().catch((e: unknown) => { if (isRefusedDispatchError(e) && keepNotes.get(held.id) === mine) refuseKeep(held.id); });
  }, [id]);
  return { shown: mark ?? note?.mark ?? null, keeping: note?.state === "keeping", refused: note?.state === "refused", keep };
}
