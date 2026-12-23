// Delete now on a temporary session, settled by what the server answered (convex dispatchSettings.deleteTemporaryNow). Kept out of
// temporarySlice.ts so the phone's controls can import it without the store behind it.
//
// The answer is settled where the dispatch succeeds (settleDeleteNowAnswer, called by makeDispatchBinding), never by the press that
// started it: a write the outbox sends again later, in this window or the next one, has no press left to settle it. `settledDeleteNow`
// only turns that same answer into the press's return value or its error.
import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import { permanentNotice } from "@codecast/shared/contracts/temporarySessions";
import { tActive } from "@codecast/shared/i18n";

/** What the server answered to Delete now (convex sessionDelete.deleteTemporaryNow, handed back whole by the dispatch side effect): it
 *  never throws for these, so its transaction keeps what it did (the stop of a hosted runner, the make-permanent). */
export type DeleteNowOutcome = { status: "expired" | "busy" | "permanent" | "revived" | "changed"; delete_at?: number; reason?: string; replay?: true; rev?: number; unloaded?: true; burst?: true } | null | undefined;

const stillRunning = () => tActive("This session's agent is still running, so it cannot be deleted yet");
const revivedWords = () => tActive("A new message came in, so this session was not deleted");
const changedWords = () => tActive("This session changed since you looked, so it was not deleted");
const unloadedWords = () => tActive("The latest messages haven't loaded");
const burstWords = () => tActive("Too many messages came in just now to check, so it was not deleted");

/** What a refusal says, to the press that waits for it and to the one nobody waits for. A session that turned permanent has its own
 *  words by what kept it, the person's own Keep included. */
export function refusalWords(outcome: NonNullable<DeleteNowOutcome>): string {
  return outcome.status === "busy" ? stillRunning() : outcome.status === "revived" ? revivedWords() : outcome.status === "changed" ? (outcome.burst ? burstWords() : outcome.unloaded ? unloadedWords() : changedWords()) : permanentNotice(tActive, outcome.reason);
}

// The sessions a press is waiting on right now (a count, since a second press can overlap the first). Its answer is told by that press.
// Surfaces read it through useDeletingNow, so the web pill, the phone chip and the message box all say "deleting" from this one place.
const awaited = new Map<string, number>();
const listeners = new Set<() => void>();
const changed = () => { for (const l of [...listeners]) l(); };

function claim(id: string): () => void {
  awaited.set(id, (awaited.get(id) ?? 0) + 1);
  changed();
  return () => {
    const left = (awaited.get(id) ?? 1) - 1;
    if (left > 0) awaited.set(id, left);
    else awaited.delete(id);
    changed();
  };
}

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

/** Whether a press of Delete now on this session is waiting for the server right now. The session stays on screen until it answers, so
 *  its marker says "Deleting…" and its message box does not offer to bring it back. A refusal ends the wait and both come back. */
export function useDeletingNow(id: string | null | undefined): boolean {
  return useSyncExternalStore(subscribe, () => !!id && awaited.has(id), () => false);
}

// Named for the session it is about: the refusal of a press the person has since walked away from lands over another session.
const toastRefusal = (outcome: NonNullable<DeleteNowOutcome>, _id?: string, title?: string) => {
  toast.error(refusedTitle(title), { description: refusalWords(outcome) });
};

/** The heading of a refused Delete now: titled for what was asked, and for the session it was asked of. */
export function refusedTitle(title: string | undefined | null): string {
  return tActive("Not deleted: {title}", { title: title || tActive("This session") });
}
let reportRefusal = toastRefusal;

/** Where a refusal of a write nobody is waiting on is told (a press whose window closed before the answer, sent again from the
 *  outbox): a toast on the web, and the phone, which mounts no toaster, registers an alert. Null puts the toast back. */
export function setDeleteNowRefusalReporter(report: ((outcome: NonNullable<DeleteNowOutcome>, id?: string, title?: string) => void) | null): void {
  reportRefusal = report ?? toastRefusal;
}

type Settling = {
  sessions?: Record<string, { title?: string | null } | undefined>;
  settleDeleteNow: (id: string, outcome: DeleteNowOutcome) => void;
  settleAckedLocks: (lockIds: string[]) => void;
};

/** The server answered Delete now (makeDispatchBinding, for a first send and a replay alike). Every answer settles the write's locks
 *  (they retire on the first push after the answer, in every window: store ackSettledLocks), and a refusal also takes the paint back:
 *  busy puts the session back on its clock, permanent turns its row into the notice of what kept it. A refusal nobody is waiting on is
 *  told here, once, in the words the press would have had. */
export function settleDeleteNowAnswer(store: Settling, id: string, outcome: DeleteNowOutcome, lockIds?: ReadonlySet<string>): void {
  if (lockIds?.size) store.settleAckedLocks([...lockIds]);
  if (!outcome) return;
  store.settleDeleteNow(id, outcome);
  // A replay the server recognised by id is silent: the person read its answer, or the state it left, when the first send was made.
  if (outcome.status !== "expired" && !outcome.replay && !awaited.has(id)) reportRefusal(outcome, id, store.sessions?.[id]?.title ?? undefined);
}

/** Delete now, as a press: the write's answer decides what the press gets. A session whose agent still runs (busy) goes back on its
 *  clock and the call rejects with the reason, so a caller's catch says so. A session something points at (permanent) shows its
 *  notice instead of a countdown. Otherwise the paint stands. A transport failure rejects as it always did. */
export async function settledDeleteNow(store: { deleteTemporaryNow: (id: string) => Promise<DeleteNowOutcome> }, id: string): Promise<DeleteNowOutcome> {
  const release = claim(id);
  try {
    const outcome = await store.deleteTemporaryNow(id);
    // Told to the press that waits, so its caller's catch says so: busy, a new message or a change since the person looked, and a
    // session the person kept elsewhere (nothing on screen would say so: the feed takes its row away). A replay is silent.
    if (!outcome?.replay && (outcome?.status === "busy" || outcome?.status === "revived" || outcome?.status === "changed" || (outcome?.status === "permanent" && outcome.reason === "kept"))) throw new Error(refusalWords(outcome));
    return outcome;
  } finally {
    release();
  }
}
