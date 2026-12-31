/**
 * What a transcript paints from the session row while its messages are not in
 * this window yet.
 *
 * A window only holds the bubble for a send it made itself. A session started
 * from another window (the desktop compose popup, the phone, a CLI `cast send`)
 * or one whose cache was evicted arrives here as a row that already counts
 * messages, with no transcript loaded. The row carries the person's latest
 * message, so the view draws that at once instead of a loader, and the real
 * transcript replaces it the moment the first page lands.
 */
export type ProvisionalRowFacts = {
  last_user_message?: string | null;
  message_count?: number | null;
  started_at?: number | null;
  updated_at?: number | null;
  has_pending?: boolean | null;
  fork_status?: string | null;
};

export type ProvisionalUserRow = {
  _id: string;
  role: "user";
  content: string;
  timestamp: number;
  _isProvisional: true;
};

export const PROVISIONAL_ROW_PREFIX = "provisional-last-user:";

/** Whether a session has begun although no message of it counts yet: its first
 *  one is on the server's rail, waiting for the agent to take it. Such a row
 *  is not a blank session, whichever window or device started it. */
export function firstMessageOnItsWay(row: Pick<ProvisionalRowFacts, "message_count" | "has_pending"> | undefined | null): boolean {
  return !!row && !(row.message_count ?? 0) && !!row.has_pending;
}

export function provisionalLastUserRow(
  convId: string,
  row: ProvisionalRowFacts | undefined | null,
  loadedCount: number,
): ProvisionalUserRow | null {
  if (!convId || !row || loadedCount > 0) return null;
  if (row.fork_status === "copying") return null;
  const content = row.last_user_message?.trim();
  if (!content || !((row.message_count ?? 0) || firstMessageOnItsWay(row))) return null;
  return {
    _id: `${PROVISIONAL_ROW_PREFIX}${convId}`,
    role: "user",
    content,
    timestamp: row.started_at ?? row.updated_at ?? 0,
    _isProvisional: true,
  };
}
