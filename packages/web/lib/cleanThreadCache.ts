// The part of a role's transcript its clean view draws, as the store keeps it
// (`cleanThreads`, one row per conversation), and how it joins the live tail.
//
// The server walks the transcript and sends the rows a clean thread is built
// from (convex listCleanMessages, shared cleanRowReducer). Pages end where an
// exchange opens, so they join each other and the raw tail with no turn split.
//
// A leaf module: relative and shared imports only, because the phone's bundle
// reaches it through the shared message hook.
import { opensExchange } from "@codecast/shared/contracts/cleanThreadRows";
import { cachedAt } from "./detailRows";

type Row = { _id: string; role: string; timestamp: number; content?: string; tool_results?: any[]; images?: any[] };

export type CleanPage<M extends Row = Row> = {
  rows: M[];
  /** Where the older page starts; null at the transcript's beginning. */
  next_before: number | null;
  /** The newest row the page accounts for, drawn or not. */
  until: number | null;
  drawable: number;
};

export type CleanThreadRow<M extends Row = Row> = {
  _id: string;
  rows: M[];
  before: number | null;
  until: number | null;
  _cachedAt: number;
};

/** The most rows a thread keeps between visits; older ones load again on scroll. */
export const CLEAN_ROWS_KEPT = 300;

/** The newest page over what is held: older rows stay while the page reaches back to them. */
export function withNewestPage<M extends Row>(id: string, held: CleanThreadRow<M> | undefined, page: CleanPage<M>, now: number): CleanThreadRow<M> {
  const start = page.next_before;
  const joins = !!held && start !== null && held.until !== null && start <= held.until;
  let rows = joins ? [...held.rows.filter((r) => r.timestamp < start), ...page.rows] : page.rows;
  let before = joins ? held.before : start;
  if (rows.length > CLEAN_ROWS_KEPT && rows.length > page.rows.length) {
    const cut = rows.findIndex((r, i) => i >= rows.length - CLEAN_ROWS_KEPT && opensExchange(r));
    if (cut > 0) {
      before = rows[cut].timestamp;
      rows = rows.slice(cut);
    }
  }
  return { _id: id, rows, before, until: page.until, _cachedAt: cachedAt(held, now) };
}

/** An older page in front of what is held, or null when the thread moved on while it loaded. */
export function withOlderPage<M extends Row>(held: CleanThreadRow<M> | undefined, before: number, page: CleanPage<M>): CleanThreadRow<M> | null {
  if (!held || held.before !== before) return null;
  return { ...held, rows: [...page.rows, ...held.rows], before: page.next_before };
}

/** Whether rows between the held thread and the live tail are in neither. */
export function cleanThreadBehind(held: CleanThreadRow | undefined, tail: readonly Row[]): boolean {
  return !!held && tail.length > 0 && (held.until ?? 0) < tail[0].timestamp;
}

/**
 * The messages a clean view reads: the held thread, then the live tail from
 * the first exchange that opens inside it. A tail that is all one exchange is
 * laid on from its first row: that exchange's opener is always held.
 */
export function joinCleanTail<M extends Row>(held: CleanThreadRow<M>, tail: M[]): M[] {
  if (!tail.length) return held.rows;
  const opens = tail.findIndex(opensExchange);
  const live = opens > 0 ? tail.slice(opens) : tail;
  return [...held.rows.filter((r) => r.timestamp < live[0].timestamp), ...live];
}

/** Whether a standing agent's thread reads as a clean chat: its seat's switch (anchors.clean_chat). */
export function cleanChatOf(anchors: Record<string, { conversation_id?: string | null; clean_chat?: boolean }> | undefined, conversationId: string | undefined): boolean {
  if (!anchors || !conversationId) return false;
  for (const a of Object.values(anchors)) if (a?.conversation_id === conversationId) return !!a.clean_chat;
  return false;
}
