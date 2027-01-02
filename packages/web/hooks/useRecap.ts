import { useInboxStore } from "../store/inboxStore";
import { recapVisitKey, useRecapAsk } from "../lib/recapAsk";

export type RecapBulletView = { group: "did" | "changed"; text: string; message_id: string; at: number; line?: number };
/** `point` is the one the note was asked for. `stale`: enough messages came after what it read that the next open writes it again. */
export type RecapView = { status: "pending" | "ready" | "failed"; mode: "messages" | "summaries" | null; bullets: RecapBulletView[]; point: number; stale?: boolean; denied?: true };

/** A view counts after a few seconds: flicking through sessions asks for nothing. */
export const RECAP_DWELL_MS = 3000;

/** The model's note on what happened after `point`, for one session, as the
 *  tile reads it: from the store (the `sessionRecaps` collection, one row per
 *  session), so a tile mounted again paints the note at once. It subscribes to
 *  nothing and asks for nothing: the session does both (useRecapSession), so a
 *  tile that scrolls out of view and back costs nothing and loses nothing.
 *  undefined: no note yet (not asked, loading, being written). A refused or
 *  empty ask, a failed read, or an accepted ask the server then holds no note for, reads as a failed note. A failed rewrite keeps
 *  the old bullets: that note is still the best the person has.
 *  Relative imports only: the phone uses this too. */
export function useRecap(conversationId: string | undefined, point: number): RecapView | undefined {
  const row = useInboxStore((s) => (conversationId ? ((s as any).sessionRecaps?.[conversationId] as RecapView | undefined) : undefined));
  const ask = useRecapAsk(conversationId ? recapVisitKey(conversationId, point) : null);
  // The reader lost access: no note, whatever the store still holds for the moment.
  if (ask.gone) return undefined;
  const failed = ask.failed || ask.readFailed || ask.missing;
  const mine = row && row.point === point ? row : undefined;
  if (mine && (mine.status !== "failed" || mine.bullets.length > 0)) return mine;
  if (failed) return { status: "failed", mode: null, bullets: [], point };
  return mine;
}

/** The server answered that the reader may not read this session (see RecapAskState.gone): the tile must draw nothing of the note, folded or open. */
export function useRecapLost(conversationId: string | undefined, point: number): boolean {
  return useRecapAsk(conversationId ? recapVisitKey(conversationId, point) : null).gone;
}
