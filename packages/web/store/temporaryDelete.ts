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
import { isParkedDispatchError } from "./mutativeMiddleware";

/** What the server answered to Delete now (convex sessionDelete.deleteTemporaryNow, handed back whole by the dispatch side effect): it
 *  never throws for these, so its transaction keeps what it did (the stop of a hosted runner, the make-permanent). */
export type DeleteNowOutcome = { status: "expired" | "busy" | "permanent" | "revived" | "changed" | "stale"; delete_at?: number; reason?: string; replay?: true; rev?: number; unloaded?: true; burst?: true } | null | undefined;

const stillRunning = () => tActive("This session's agent is still running, so it cannot be deleted yet");
const revivedWords = () => tActive("A new message came in, so this session was not deleted");
const changedWords = () => tActive("This session changed since you looked, so it was not deleted");
const unloadedWords = () => tActive("The latest messages haven't loaded");
const offlineWords = () => tActive("Delete now needs a connection");
const noAnswerWords = () => tActive("No answer yet. The session is deleted only if the request got through");
const couldNotWords = () => tActive("The server could not delete this session. Try again");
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
 *  the server gave (a final error already) is left as it is. The line says the connection only when it is down. */
export function deleteNowNotSent(action: string, error: unknown, refused: boolean, connected: boolean = true): unknown {
  if (action !== "deleteTemporaryNow" || refused) return error;
  return new CommandReceiptRejectedError({ code: "DELETE_NOW_NOT_SENT", message: connected ? couldNotWords() : offlineWords() });
}

const toastFailure = (title: string | undefined, words: string) => { toast.error(refusedTitle(title), { description: words }); };
let reportFailure = toastFailure;
/** Where the failure of a Delete now nobody waits for is told, with the session's name: a toast, and on the phone an alert. */
export function setDeleteNowFailureReporter(report: ((title: string | undefined, words: string) => void) | null): void {
  reportFailure = report ?? toastFailure;
}
export const tellDeleteNowFailure = (title: string | undefined, words: string): void => reportFailure(title, words);

/** The press stopped waiting: the server has not answered, and the session is deleted only if the request got through. */
export class NoAnswerError extends Error {
  constructor() { super(noAnswerWords()); this.name = "NoAnswerError"; }
}

// The sessions a press is waiting on right now (a count, since a second press can overlap the first). Its answer is told by that press.
// Surfaces read it through useDeletingNow, so the web pill, the phone chip and the message box all say "deleting" from this one place.
const awaited = new Map<string, number>();
// Every press of Delete now this window made that the server has not answered, by its key, with the session it is for. An answer
// settles its own press only: a refusal of the first leaves alone the paint of a second one in flight. An answer nobody waits for (the
// press gave up, or a page reload sent it again) is told on its own.
// A press the person has since overtaken (a Keep, a message sent, a Make temporary) is `over`: its answer settles its locks and takes back
// what paint is left (after a message the row is still painted expired), and says nothing.
const pressed = new Map<string, { id: string; over?: true }>();
const inFlight = (id: string) => [...pressed.values()].some((p) => p.id === id && !p.over);
const unanswered = (id: string) => [...pressed.values()].some((p) => p.id === id);
/** The press key of an action's result ({press}), the one thing the answer and the press have in common. */
export const pressKeyOf = (result: unknown): string | null => {
  const p = (result as { press?: { window?: unknown; seq?: unknown } } | null | undefined)?.press;
  return p && typeof p.window === "string" && typeof p.seq === "number" ? `${p.window}:${p.seq}` : null;
};
/** A test that sends Delete now through a dispatch of its own (not the binding, which answers every press) starts with none in flight. */
export function forgetPresses(): void { pressed.clear(); changed(); }
/** A press was made (temporarySlice deleteTemporaryNow). */
export function notePress(id: string, key: string): void { pressed.set(key, { id }); changed(); }
/** The person did something newer to the session (Keep, Make temporary, a message): the unanswered presses of it are no longer theirs to tell. */
export function supersedePresses(id: string): void {
  let any = false;
  for (const p of pressed.values()) if (p.id === id && !p.over) { p.over = true; any = true; }
  if (any) changed();
}
/** A press ended for good without an answer (the send failed, or the server's error was final): whether a person still waits for it,
 *  whether it was overtaken, and whether another press of the session is in flight (whose paint it is, so this one does not take it back). */
export function endPress(result: unknown, id: string): { told: boolean; others: boolean } {
  const key = pressKeyOf(result);
  const mine = key ? pressed.get(key) : undefined;
  if (key) { pressed.delete(key); changed(); }
  return { told: awaited.has(id) || !!mine?.over, others: inFlight(id) };
}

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
// Each held session with the timer that ends its hold. A hold takes its timer with it when it is replaced or released: one left running
// would end the session's next hold early (deleted, undone and deleted again within the three seconds).
const going = new Map<string, ReturnType<typeof setTimeout>>();
const holdGoing = (id: string) => {
  clearTimeout(going.get(id));
  going.set(id, setTimeout(() => { going.delete(id); changed(); }, GONE_HOLD_MS));
  changed();
};
/** Ends every hold now: the session came back (a Keep) or a test starts clean. */
export function releaseGoingAway(): void {
  if (!going.size) return;
  for (const timer of going.values()) clearTimeout(timer);
  going.clear();
  changed();
}

/** Whether a Delete now on this session waits for the server, or has just been accepted and the view is still leaving. */
export const isGoingAway = (id: string) => awaited.has(id) || unanswered(id) || going.has(id);

/** The message box's read of the same record: a Delete now waits for the server, or has just been accepted and the view is still leaving.
 *  Either way the session is going, so the box does not say sending brings it back. */
export function useGoingAway(id: string | null | undefined): boolean {
  return useSyncExternalStore(subscribe, () => !!id && isGoingAway(id), () => false);
}

/** Whether a press of Delete now on this session has no answer yet, waited for or not (one that gave up is still unanswered). The session
 *  stays on screen until it answers, so its marker says "Deleting…" with no countdown, and its message box does not offer to bring it
 *  back. The answer ends it, and the normal state takes over. */
export function useDeletingNow(id: string | null | undefined): boolean {
  return useSyncExternalStore(subscribe, () => !!id && (awaited.has(id) || unanswered(id)), () => false);
}

/** The sessions with a press of Delete now unanswered, as one string (a stable snapshot): Recently expired leaves them out. */
export function useDeletingIds(): string {
  return useSyncExternalStore(subscribe, () => [...new Set([...awaited.keys(), ...[...pressed.values()].map((p) => p.id)])].sort().join(","), () => "");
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
  keepTemporary?: (id: string) => Promise<unknown>;
  leaveDeletedSession?: (id: string) => void;
};

let reportDeleted: (title: string | undefined, undo: () => unknown) => void = toastDeleted;
/** Where a delete nobody waits for is told (a press that gave up, or one a reload sent again): a toast with Undo on the web, and the
 *  phone, which mounts no toaster, registers an alert. Null puts the toast back. */
export function setDeletedReporter(report: ((title: string | undefined, undo: () => unknown) => void) | null): void {
  reportDeleted = report ?? toastDeleted;
}

/** The server answered Delete now (makeDispatchBinding, for a first send and a replay alike), for the press whose key is `key`. Every
 *  answer settles the write's locks (they retire on the first push after the answer, in every window: store ackSettledLocks), and a
 *  refusal also takes the paint back: busy puts the session back on its clock, permanent turns its row into the notice of what kept it.
 *  The paint stays when another press of the session is in flight, since it is that press's. An answer nobody waits for is told here,
 *  once: a refusal with the session's name, a delete with Undo, and the view leaves a session that went when the person is on it. */
export function settleDeleteNowAnswer(store: Settling, id: string, outcome: DeleteNowOutcome, lockIds?: ReadonlySet<string>, key?: string | null): void {
  if (lockIds?.size) store.settleAckedLocks([...lockIds]);
  const mine = key ? pressed.get(key) : undefined;
  if (key) { pressed.delete(key); changed(); }
  if (!outcome) return;
  if (!inFlight(id)) store.settleDeleteNow(id, outcome);
  // A replay the server recognised by id is silent: the person read its answer, or the state it left, when the first send was made.
  // A press that waits tells its own answer.
  if (mine?.over || outcome.replay || awaited.has(id)) return;
  if (outcome.status !== "expired") { reportRefusal(outcome, id, store.sessions?.[id]?.title ?? undefined); return; }
  store.leaveDeletedSession?.(id);
  if (store.keepTemporary) reportDeleted(store.sessions?.[id]?.title ?? undefined, () => store.keepTemporary!(id));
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
 *  that finds no answer for a few seconds says what it waits for. One that gets none for as long as the server could still take it stops
 *  waiting and says there is no answer (NoAnswerError): the session is deleted only if the request got through, and the answer, when it
 *  comes, is told like any answer nobody waits for. The paint stays until then. */
export async function settledDeleteNow(
  store: { deleteTemporaryNow: (id: string) => Promise<DeleteNowOutcome> },
  id: string,
  connected: () => boolean = () => true,
): Promise<DeleteNowOutcome> {
  if (!connected()) throw new Error(offlineWords());
  const release = claim(id);
  let slow: ReturnType<typeof setTimeout> | undefined;
  let giveUp: ReturnType<typeof setTimeout> | undefined;
  let key: string | undefined;
  try {
    const before = new Set(pressed.keys());
    const asked = store.deleteTemporaryNow(id);
    // The press the action just made: the one key that was not there.
    key = [...pressed.keys()].find((k) => !before.has(k));
    const mine = key ? pressed.get(key) : undefined;
    slow = setTimeout(() => { if (!connected()) toast(waitingWords()); }, DELETE_NOW_SLOW_MS);
    const ended = new Promise<never>((_, reject) => {
      giveUp = setTimeout(() => reject(new NoAnswerError()), DELETE_NOW_GIVE_UP_MS);
    });
    const outcome = await Promise.race([asked, ended]);
    // Overtaken while it waited (a Keep, a message): the answer is settled but not told, and the caller has nothing to do for it.
    if (mine?.over && (!outcome || outcome.status === "expired")) return { status: "changed" };
    // Told to the press that waits, so its caller's catch says so: busy, a new message or a change since the person looked, and a
    // session the person kept elsewhere (nothing on screen would say so: the feed takes its row away). A replay is silent.
    if (!outcome?.replay && (outcome?.status === "busy" || outcome?.status === "revived" || outcome?.status === "changed" || outcome?.status === "stale" || (outcome?.status === "permanent" && outcome.reason === "kept"))) throw new Error(refusalWords(outcome));
    if (!outcome || outcome.status === "expired") holdGoing(id);
    return outcome;
  } catch (e) {
    // A write that never reached the binding (nothing wired, refused at the door) has no answer coming: its press ends here. A parked one
    // is held by the outbox and answers later, and one that gave up is still out there.
    if (key && !(e instanceof NoAnswerError) && !isParkedDispatchError(e) && pressed.delete(key)) changed();
    throw e;
  } finally {
    clearTimeout(slow);
    clearTimeout(giveUp);
    release();
  }
}
