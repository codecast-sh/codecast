import type { TemporaryMark } from "../hooks/useTemporarySessions";

// The notes a Keep was pressed on, by session, and the watch on the store for each one's answer (hooks/useKeepOnExpiredNote). They live
// beyond the view the press was made in: a Keep that waits in the queue for a connection is the session's last word while the person is
// on another page, and the page they come back to reads the same note, not "This conversation isn't available". The watch ends with the
// answer or with the next press.
export type KeepNote = { mark: TemporaryMark; state: "keeping" | "refused"; user: unknown };
export const keepNotes = new Map<string, KeepNote>();
export const keepWatches = new Map<string, () => void>();
const listeners = new Set<() => void>();
export const setKeepNote = (id: string, note: KeepNote | null) => { if (note) keepNotes.set(id, note); else keepNotes.delete(id); for (const l of [...listeners]) l(); };
export const subscribeKeepNotes = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

/** The server refused a Keep for good, at once or when the queue sent it again later (lib/dispatchBinding applyDispatchFailure). The row
 *  coming back to the list says so too, but a session deleted meanwhile never comes back, and its note would say "Keeping" for as long
 *  as the page lives. */
export function refuseKeep(id: string): void {
  const note = keepNotes.get(id);
  if (note?.state !== "keeping") return;
  keepWatches.get(id)?.();
  setKeepNote(id, { ...note, state: "refused" });
}

/** Ends every note and watch: a test starts clean. */
export function forgetKeepNotes(): void {
  for (const off of [...keepWatches.values()]) off();
  keepNotes.clear();
  for (const l of [...listeners]) l();
}
