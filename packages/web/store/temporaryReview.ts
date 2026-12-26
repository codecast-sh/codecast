// What Delete now does before it asks, one function for the web pill and the phone's sheet. It reads the end of the session from the
// server once (sessionDelete.readForPress: the newest page, the rows from the oldest row the window shows up to that page, and from the
// same transaction the count, the revision and a signature the server computed over its own rows), and then:
//   - every row of the range and the page is on screen with the same content: the dialog opens, and its press names exactly those
//     three values;
//   - some row is not on screen or differs: the rows are put on screen, no dialog opens, and the person is told to look and press again.
//     The page is added to the window when the whole range matched (nothing can lie between them), and REPLACES it otherwise, with
//     the older rows behind "load older": rows added across a gap would say nothing is missing. The same when the range was not read
//     (the window reaches further back than the read's budget, or the server is older than the field);
//   - there is no answer (offline, an error, a few seconds of nothing): nothing opens, and the person is told it needs a connection.
// The window computes nothing and keeps no tally: what it names is what the server told it, and the delete compares that with the
// server's own rows in the same transaction (convex sessionDelete.deleteTemporaryNow). A row only the window has (the server no longer
// holds it, or the window wrote it and the server has not echoed it) is not a reason to refuse.
import { useSyncExternalStore } from "react";
import { unseenRows, written } from "@codecast/shared/contracts/temporaryReview";
import { tActive } from "@codecast/shared/i18n";
import type { Message } from "../hooks/useConversationMessages";
import { useInboxStore } from "./inboxStore";
import { holdDeleteWitness } from "./temporarySlice";
import { burstWords, stampOf, type ReadStamp } from "./temporaryDelete";

/** The server's answer to the read (sessionDelete.readForPress). */
export type ReviewRead = { page: Message[]; range?: { rows: Message[]; complete: boolean; older?: boolean; from: number }; has_more_above: boolean; message_count: number; transcript_revision: number; tail_signature: string | null; server_now?: number };
export type ReviewWitness = { messages: number; transcript: number; tail: string; stamp?: ReadStamp };

/** What the hook that feeds a session's messages offers the review while it is mounted: the read, the rows the screen shows (the
 *  window opened on a message link shows another window than the store's), and how to bring the newest page to the screen. */
export type ReviewWindow = { read: () => Promise<ReviewRead | null>; shown: () => readonly Message[]; put: (read: ReviewRead, add: boolean) => void; connected?: () => boolean;
  /** Whether the window says rows lie above its oldest (its "load older"). One that says nothing does is claiming to hold the whole session. */
  hasMoreAbove?: () => boolean };

// Every window mounted for a session (the same conversation can be on screen twice: a tab and a split, the phone's two screens). The
// last one mounted is asked, and a window that goes leaves the one before it.
const windows = new Map<string, ReviewWindow[]>();
const lastWindow = (id: string): ReviewWindow | undefined => windows.get(id)?.at(-1);
const inFlight = new Map<string, Promise<DeleteReview>>();
const watchers = new Set<() => void>();
const watch = (fn: () => void) => { watchers.add(fn); return () => { watchers.delete(fn); }; };
/** Whether the review of a session's end is out (up to REVIEW_TIMEOUT_MS): the control that started it is busy until it comes back. */
export const useReviewingDeleteNow = (id: string | null | undefined): boolean => useSyncExternalStore(watch, () => !!id && inFlight.has(id), () => false);

/** How long the read may take before the person is told there is no connection. */
export const REVIEW_TIMEOUT_MS = 6_000;

/** Whether the window's connection to the server is up right now. A session with no window mounted is not known to be down: the server's
 *  own age rule is what keeps a late press from acting. */
export function reviewConnected(id: string): boolean {
  return lastWindow(id)?.connected?.() ?? true;
}

export function registerReviewWindow(id: string, window: ReviewWindow): () => void {
  windows.set(id, [...(windows.get(id) ?? []), window]);
  return () => {
    const left = (windows.get(id) ?? []).filter((w) => w !== window);
    if (left.length) windows.set(id, left); else windows.delete(id);
  };
}

/** The newest page, brought to the screen of the store's window: added to it when `add` says nothing lies between them (the read compared
 *  every row from the window's oldest to the page), and in its place when it does not. Also in its place when the page still is not all
 *  on screen after it was added: a message the server wrote again under a new id carries the uuid of the row the window holds, and the
 *  merge drops it as one sent twice, so every press after it would load the same page and open nothing. */
export function putNewestPage(id: string, read: ReviewRead, add: boolean): void {
  const state = useInboxStore.getState();
  if (add) state.mergeMessages(id, read.page, "append");
  if (!add || unseenRows(useInboxStore.getState().messages[id] ?? [], read.page).length) state.setMessages(id, read.page, { hasMoreAbove: read.has_more_above || !!read.range?.older, initialized: true });
}

/** The row a window names as its oldest: the rows it shows that the server sent (not its own writes) from the oldest time, and of those
 *  the one the server reads first, the lowest `_creationTime` (rows of one time are in that order there). A window's own order among rows
 *  of one time is the order they arrived in (a page added later lands below the rows already there), so its first row is not always the
 *  server's first: naming it would leave the rows before it, which the window holds, out of the comparison. */
export function oldestHeldRow(shown: readonly Message[]): Message | undefined {
  const created = (m: Message) => (m as { _creationTime?: number })._creationTime ?? Infinity;
  let oldest: Message | undefined;
  for (const m of shown) {
    if (written(m)) continue;
    if (!oldest || m.timestamp < oldest.timestamp || (m.timestamp === oldest.timestamp && created(m) < created(oldest))) oldest = m;
  }
  return oldest;
}

/** What the window does with the read: nothing ("same": the dialog may open), the page is added ("add") or the page takes the window's
 *  place ("replace"). The read compared the window from the time it was asked from (`range.from`, when the range was read whole) and
 *  from the page on: a row the window shows older than that was not compared (an older server sent no range, the read's budget ended
 *  before the window's oldest row, or rows were loaded behind the window's oldest row while the read was out), so the window is
 *  replaced. So is a window that says nothing lies above its oldest row while the server holds one (`range.older`: a message dated
 *  before every row it loaded landed after it did): it was never compared with that row, and its "load older" is not there to reach it.
 *  Rows only the window has are not looked at (unseenRows). */
export function judgeRead(shown: readonly Message[], read: ReviewRead, hasMoreAbove = true): "same" | "add" | "replace" {
  if (!read.page.length) return "same";
  const covered = Math.min(read.range?.complete ? read.range.from : Infinity, read.page[0].timestamp);
  if (shown.some((m) => !written(m) && m.timestamp < covered)) return "replace";
  if (read.range?.older && !hasMoreAbove) return "replace";
  if (read.range && unseenRows(shown, read.range.rows).length) return "replace";
  return unseenRows(shown, read.page).length ? "add" : "same";
}

export type DeleteReview =
  | { status: "ready"; witness: ReviewWitness }
  | { status: "loaded" }
  | { status: "offline" }
  | { status: "burst" };

/** The review, run once however many presses ask while it is out. */
export function reviewDeleteNow(id: string): Promise<DeleteReview> {
  const running = inFlight.get(id);
  if (running) return running;
  const run = review(id).finally(() => { inFlight.delete(id); watchers.forEach((w) => w()); });
  inFlight.set(id, run);
  watchers.forEach((w) => w());
  return run;
}

async function review(id: string): Promise<DeleteReview> {
  const window = lastWindow(id);
  if (!window) return { status: "offline" };
  let read: ReviewRead | null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    read = await Promise.race([window.read(), new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), REVIEW_TIMEOUT_MS); })]);
  } catch {
    return { status: "offline" };
  } finally {
    clearTimeout(timer);
  }
  if (!read || !Array.isArray(read.page) || typeof read.message_count !== "number" || typeof read.transcript_revision !== "number") return { status: "offline" };
  // Rows the screen does not show, or shows differently: put on screen, and the person looks before pressing again.
  const verdict = judgeRead(window.shown(), read, window.hasMoreAbove?.() ?? true);
  if (verdict !== "same") { window.put(read, verdict === "add"); return { status: "loaded" }; }
  if (read.tail_signature === null) return { status: "burst" };
  // The reading of the server's clock the answer carries, taken the moment it arrived: the press names its own time as this plus what
  // passes in the window until it is made (store/temporaryDelete ReadStamp). An answer without one (an older server) leaves the press
  // with no age, which the server refuses.
  const stamp = typeof read.server_now === "number" ? stampOf(read.server_now) : undefined;
  return { status: "ready", witness: { messages: read.message_count, transcript: read.transcript_revision, tail: read.tail_signature, ...(stamp ? { stamp } : {}) } };
}

/** What both Delete now menus call first: the review, and when it is ready the dialog's three values are held for its press. Resolves to
 *  null when the dialog may open, and otherwise to the one short line that says why it did not. */
export async function startDeleteNow(id: string): Promise<string | null> {
  const r = await reviewDeleteNow(id);
  if (r.status !== "ready") return reviewWords(r);
  const { stamp, ...witness } = r.witness;
  holdDeleteWitness(useInboxStore.getState(), id, witness, stamp);
  return null;
}

/** The one short line that says why no dialog opened. */
export function reviewWords(r: Exclude<DeleteReview, { status: "ready" }>): string {
  if (r.status === "loaded") return tActive("New messages just loaded. Look at them, then press Delete now again");
  if (r.status === "burst") return burstWords();
  return tActive("Delete now needs a connection");
}

/** The sim's window seam for the registry of mounted windows (store/__tests__/sim/windowSlots.ts). */
export function __reviewSimSlots() {
  type Slots = { windows: Map<string, ReviewWindow[]> };
  return {
    fresh: (): Slots => ({ windows: new Map() }),
    get: (): Slots => ({ windows: new Map(windows) }),
    set: (s: object) => { windows.clear(); for (const [k, v] of (s as Slots).windows) windows.set(k, v); },
  };
}
