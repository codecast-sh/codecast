// Delete now on a temporary session, settled by what the server answered (convex dispatchSettings.deleteTemporaryNow). Kept out of
// temporarySlice.ts so the phone's controls can import it without the store behind it.
//
// The answer is settled where the dispatch succeeds (settleDeleteNowAnswer, called by makeDispatchBinding), never by the press that
// started it: a write the outbox sends again later, in this window or the next one, has no press left to settle it. `settledDeleteNow`
// only turns that same answer into the press's return value or its error.
import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import { CommandReceiptRejectedError } from "@platform/engine";
import { permanentNotice } from "@codecast/shared/contracts/temporarySessions";
import { tActive } from "@codecast/shared/i18n";

/** What the server answered to Delete now (convex sessionDelete.deleteTemporaryNow, handed back whole by the dispatch side effect): it
 *  never throws for these, so its transaction keeps what it did (the stop of a hosted runner, the make-permanent). */
export type DeleteNowOutcome = { status: "expired" | "busy" | "permanent" | "revived" | "changed"; delete_at?: number; reason?: string; replay?: true; rev?: number; unloaded?: true; burst?: true } | null | undefined;

const stillRunning = () => tActive("This session's agent is still running, so it cannot be deleted yet");
const revivedWords = () => tActive("A new message came in, so this session was not deleted");
const changedWords = () => tActive("This session changed since you looked, so it was not deleted");
const unloadedWords = () => tActive("The latest messages haven't loaded");
const offlineWords = () => tActive("Delete now needs a connection");
const burstWords = () => tActive("Too many messages came in just now to check, so it was not deleted");

/** What a refusal says, to the press that waits for it and to the one nobody waits for. A session that turned permanent has its own
 *  words by what kept it, the person's own Keep included. */
export function refusalWords(outcome: NonNullable<DeleteNowOutcome>): string {
  return outcome.status === "busy" ? stillRunning() : outcome.status === "revived" ? revivedWords() : outcome.status === "changed" ? (outcome.burst ? burstWords() : outcome.unloaded ? unloadedWords() : changedWords()) : permanentNotice(tActive, outcome.reason);
}

/** A Delete now is a moment: the dialog it came from showed the person the end of the session as of the read, and a send made much
 *  later (a connection that came back, a tab opened again) would delete something nobody looked at. So it is sent once. */
export const DELETE_NOW_FRESH_MS = 15_000;

/** The refusal for a Delete now that must not be sent, or null when it may go: the binding asks here before every send, a first one,
 *  a retry and a replay after a reload alike, and the refusal is final, so the outbox drops the row. `result` is the action's own
 *  return, kept unchanged in the outbox: { press, pressedAt }. A press with no stamp (one an older build left queued) is dead too. */
export function deadDeleteNow(action: string, result: unknown, now: number = Date.now()): Error | null {
  if (action !== "deleteTemporaryNow") return null;
  const at = (result as { pressedAt?: unknown } | null | undefined)?.pressedAt;
  const fresh = typeof at === "number" && now - at <= DELETE_NOW_FRESH_MS;
  return fresh ? null : new CommandReceiptRejectedError({ code: "DELETE_NOW_STALE", message: offlineWords() });
}

/** What a failed send of Delete now becomes: a send that did not reach the server and left nothing for a retry to act on. A refusal
 *  the server gave (a final error already) is left as it is. */
export function deleteNowNotSent(action: string, error: unknown, refused: boolean): unknown {
  if (action !== "deleteTemporaryNow" || refused) return error;
  return new CommandReceiptRejectedError({ code: "DELETE_NOW_NOT_SENT", message: offlineWords() });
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

// A session this window just deleted stays "going" for a moment after the server accepted it: the answer arrives before the view has
// moved on (leaveDeletedSession), and in between the session reads as an expired one whose message box offers to bring it back.
const GONE_HOLD_MS = 3_000;
const going = new Set<string>();
const holdGoing = (id: string) => {
  going.add(id);
  changed();
  setTimeout(() => { going.delete(id); changed(); }, GONE_HOLD_MS);
};
/** Ends every hold now: the session came back (a Keep) or a test starts clean. */
export function releaseGoingAway(): void {
  if (going.size) { going.clear(); changed(); }
}

/** The message box's read of the same record: a Delete now waits for the server, or has just been accepted and the view is still leaving.
 *  Either way the session is going, so the box does not say sending brings it back. */
export function useGoingAway(id: string | null | undefined): boolean {
  return useSyncExternalStore(subscribe, () => !!id && (awaited.has(id) || going.has(id)), () => false);
}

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

/** Delete now went through: said where the person is, since the view moves on to another session. Undo is a Keep, which works while the
 *  session sits in Recently expired (the day after the delete), and the line says where it can be brought back from. */
export function toastDeleted(title: string | undefined | null, undo: () => unknown): void {
  toast.success(tActive("Deleted: {title}", { title: title || tActive("This session") }), {
    description: tActive("It stays in Recently expired for a day. Undo keeps it."),
    action: { label: tActive("Undo"), onClick: () => { void undo(); } },
  });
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
    if (!outcome || outcome.status === "expired") holdGoing(id);
    return outcome;
  } finally {
    release();
  }
}
