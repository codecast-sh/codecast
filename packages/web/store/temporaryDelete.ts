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
export type DeleteNowOutcome = { status: "expired" | "busy" | "permanent" | "revived" | "changed" | "stale"; delete_at?: number; reason?: string; replay?: true; rev?: number; unloaded?: true; burst?: true } | null | undefined;

const stillRunning = () => tActive("This session's agent is still running, so it cannot be deleted yet");
const revivedWords = () => tActive("A new message came in, so this session was not deleted");
const changedWords = () => tActive("This session changed since you looked, so it was not deleted");
const unloadedWords = () => tActive("The latest messages haven't loaded");
const offlineWords = () => tActive("Delete now needs a connection");
/** A session whose last two minutes hold more messages than Delete now can check (600, or a few megabytes of them): it stays that way
 *  however long it sits idle, so the line names the two minutes and not "just now". It still deletes itself when it has been idle. */
export const burstWords = () => tActive("The last 2 minutes of this session hold too many messages to check, so it was not deleted");

/** What a refusal says, to the press that waits for it and to the one nobody waits for. A session that turned permanent has its own
 *  words by what kept it, the person's own Keep included. */
export function refusalWords(outcome: NonNullable<DeleteNowOutcome>): string {
  return outcome.status === "busy" ? stillRunning() : outcome.status === "revived" ? revivedWords() : outcome.status === "stale" ? offlineWords() : outcome.status === "changed" ? (outcome.burst ? burstWords() : outcome.unloaded ? unloadedWords() : changedWords()) : permanentNotice(tActive, outcome.reason);
}

/** A Delete now is a moment: the dialog showed the person the end of the session, and a send made much later would delete something
 *  nobody looked at. The Convex client does not fail a write when the connection drops, it sends it again on reconnect (hours later,
 *  while the tab lives), so the age is judged where it cannot be fooled: the server refuses a press older than PRESS_MAX_AGE_MS by its
 *  own clock (convex lib/temporaryPress), which also covers a send made after a reload. The press names when it was made in the
 *  server's time: what the dialog's read said the server's clock was, plus what passed in this window since (the larger of the two
 *  clocks it has, so a sleeping laptop counts as time passed). Only differences are used, so a wrong clock on the machine changes nothing. */
export type ReadStamp = { serverNow: number; wall: number; mono: number };

const monotonic = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

/** The window's reading at the moment the server's answer to the read arrived. */
export const stampOf = (serverNow: number): ReadStamp => ({ serverNow, wall: Date.now(), mono: monotonic() });

/** The server's clock now, as far as this window can tell: never later than the truth unless this clock jumped (which the server refuses), so a press looks no younger than it is. */
export const serverTimeNow = (stamp: ReadStamp): number => stamp.serverNow + Math.max(0, Date.now() - stamp.wall, monotonic() - stamp.mono);

/** How long the person's press waits for the server: the server's limit and a margin, after which it cannot apply any more. */
export const DELETE_NOW_GIVE_UP_MS = 35_000;
/** After this long without an answer the person is told what is true: it waits for the connection. */
export const DELETE_NOW_SLOW_MS = 4_000;

/** What a failed send of Delete now becomes: a send that did not reach the server and left nothing for a retry to act on. A refusal
 *  the server gave (a final error already) is left as it is. */
export function deleteNowNotSent(action: string, error: unknown, refused: boolean): unknown {
  if (action !== "deleteTemporaryNow" || refused) return error;
  return new CommandReceiptRejectedError({ code: "DELETE_NOW_NOT_SENT", message: offlineWords() });
}

// The sessions a press is waiting on right now (a count, since a second press can overlap the first). Its answer is told by that press.
// Surfaces read it through useDeletingNow, so the web pill, the phone chip and the message box all say "deleting" from this one place.
const awaited = new Map<string, number>();
// The presses this window stopped waiting for (DELETE_NOW_GIVE_UP_MS): the press told its person, so the answer that comes later says nothing.
const gaveUp = new Set<string>();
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
  // A press this window stopped waiting for told its person already (settledDeleteNow), so its late refusal is not told twice.
  if (gaveUp.delete(id) && outcome.status === "stale") return;
  if (outcome.status !== "expired" && !outcome.replay && !awaited.has(id)) reportRefusal(outcome, id, store.sessions?.[id]?.title ?? undefined);
}

/** What the person is told once a press has waited a few seconds with no answer and the connection is down: true, and the one thing
 *  they can do about it. The press goes through only if the connection returns while the server still takes it (PRESS_MAX_AGE_MS). */
const waitingWords = () => tActive("Waiting for a connection. Delete now goes through only if it returns within a few seconds");

/** Delete now, as a press: the write's answer decides what the press gets. A session whose agent still runs (busy) goes back on its
 *  clock and the call rejects with the reason, so a caller's catch says so. A session something points at (permanent) shows its
 *  notice instead of a countdown. Otherwise the paint stands. A transport failure rejects as it always did.
 *
 *  Nothing is sent while the connection is down: the Convex client would hold the write and send it when the connection returns, which
 *  is a Delete now nobody is looking at (the server refuses one older than a few seconds, but the person is told here and now). A send
 *  that finds no answer for a few seconds says what it waits for, and one that gets none for as long as the server could still take it
 *  ends: the paint comes back and the line says why. */
export async function settledDeleteNow(
  store: { deleteTemporaryNow: (id: string) => Promise<DeleteNowOutcome>; settleDeleteNow: (id: string, outcome: DeleteNowOutcome) => void },
  id: string,
  connected: () => boolean = () => true,
): Promise<DeleteNowOutcome> {
  if (!connected()) throw new Error(offlineWords());
  const release = claim(id);
  let slow: ReturnType<typeof setTimeout> | undefined;
  let giveUp: ReturnType<typeof setTimeout> | undefined;
  try {
    slow = setTimeout(() => { if (!connected()) toast(waitingWords()); }, DELETE_NOW_SLOW_MS);
    const ended = new Promise<never>((_, reject) => {
      giveUp = setTimeout(() => { gaveUp.add(id); store.settleDeleteNow(id, { status: "stale" }); reject(new Error(offlineWords())); }, DELETE_NOW_GIVE_UP_MS);
    });
    const outcome = await Promise.race([store.deleteTemporaryNow(id), ended]);
    gaveUp.delete(id);
    // Told to the press that waits, so its caller's catch says so: busy, a new message or a change since the person looked, and a
    // session the person kept elsewhere (nothing on screen would say so: the feed takes its row away). A replay is silent.
    if (!outcome?.replay && (outcome?.status === "busy" || outcome?.status === "revived" || outcome?.status === "changed" || outcome?.status === "stale" || (outcome?.status === "permanent" && outcome.reason === "kept"))) throw new Error(refusalWords(outcome));
    if (!outcome || outcome.status === "expired") holdGoing(id);
    return outcome;
  } finally {
    clearTimeout(slow);
    clearTimeout(giveUp);
    release();
  }
}
