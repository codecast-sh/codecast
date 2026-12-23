// What Delete now does before it asks, one function for the web pill and the phone's sheet. It reads the end of the session from the
// server once (sessionDelete.readForPress: the newest page, and from the same transaction the count, the revision and a signature the
// server computed over its own rows), and then:
//   - every row of that page is on screen with the same content: the dialog opens, and its press names exactly those three values;
//   - some row is not on screen or differs: the rows are put on screen, no dialog opens, and the person is told to look and press again;
//   - there is no answer (offline, an error, a few seconds of nothing): nothing opens, and the person is told it needs a connection.
// The window computes nothing and keeps no tally: what it names is what the server told it, and the delete compares that with the
// server's own rows in the same transaction (convex sessionDelete.deleteTemporaryNow). A row only the window has (the server no longer
// holds it, or the window wrote it and the server has not echoed it) is not a reason to refuse.
import { unseenRows } from "@codecast/shared/contracts/temporaryReview";
import { tActive } from "@codecast/shared/i18n";
import type { Message } from "../hooks/useConversationMessages";
import { useInboxStore } from "./inboxStore";
import { holdDeleteWitness } from "./temporarySlice";
import { burstWords, stampOf, type ReadStamp } from "./temporaryDelete";

/** The server's answer to the read (sessionDelete.readForPress). */
export type ReviewRead = { page: Message[]; has_more_above: boolean; message_count: number; transcript_revision: number; tail_signature: string | null; server_now?: number };
export type ReviewWitness = { messages: number; transcript: number; tail: string; stamp?: ReadStamp };

/** What the hook that feeds a session's messages offers the review while it is mounted: the read, the rows the screen shows (the
 *  window opened on a message link shows another window than the store's), and how to bring the newest page to the screen. */
export type ReviewWindow = { read: () => Promise<ReviewRead | null>; shown: () => readonly Message[]; put: (read: ReviewRead) => void; connected?: () => boolean };

// Every window mounted for a session (the same conversation can be on screen twice: a tab and a split, the phone's two screens). The
// last one mounted is asked, and a window that goes leaves the one before it.
const windows = new Map<string, ReviewWindow[]>();
const lastWindow = (id: string): ReviewWindow | undefined => windows.get(id)?.at(-1);
const inFlight = new Map<string, Promise<DeleteReview>>();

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

/** The newest page, brought to the screen of the store's window: added to it when it reaches the page, and in its place when it does
 *  not (a window opened on a message link ends before the page begins, and rows added to it would leave a hole). */
export function putNewestPage(id: string, read: ReviewRead): void {
  const state = useInboxStore.getState();
  const held = state.messages[id] ?? [];
  const oldest = read.page[0]?.timestamp ?? Infinity;
  if (held.length && held[held.length - 1].timestamp >= oldest) state.mergeMessages(id, read.page, "append");
  else state.setMessages(id, read.page, { hasMoreAbove: read.has_more_above, initialized: true });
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
  const run = review(id).finally(() => { inFlight.delete(id); });
  inFlight.set(id, run);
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
  if (unseenRows(window.shown(), read.page).length) { window.put(read); return { status: "loaded" }; }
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
