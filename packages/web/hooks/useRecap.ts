import { useMemo, useRef, useState } from "react";
import { useMutation } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore, isConvexId } from "../store/inboxStore";
import { noteEvictedRows } from "../store/idbCollectionDiff";
import { useSyncCollection } from "./useSyncCollection";
import { useWatchEffect } from "./useWatchEffect";

export type RecapBulletView = { group: "did" | "changed"; text: string; message_id: string; at: number; line?: number };
/** `point` is the one the note was asked for. `stale`: enough messages came after what it read that the next open writes it again. */
export type RecapView = { status: "pending" | "ready" | "failed"; mode: "messages" | "summaries" | null; bullets: RecapBulletView[]; point: number; stale?: boolean };

/** A view counts after a few seconds: flicking through sessions asks for nothing. */
export const RECAP_DWELL_MS = 3000;

type RecapAnswer = RecapView | null;
type RecapAsk = { ok: true; empty?: true } | { error: string } | null | undefined;

/** The model's note on what happened after `point`, for one session. It lives
 *  in the store (the `sessionRecaps` collection, one row per session), fed by
 *  the person's own row on the server, so a session reopened or scrolled back
 *  into view paints the note it had at once. The server makes the row, once per
 *  person and starting message, so the hook asks for one only after the
 *  session has been open for RECAP_DWELL_MS, and only when the server has none,
 *  has a failed one, or says the note is out of date. `enabled` is the tile
 *  being due and open: off, nothing is fed and nothing is asked.
 *  When the server answers null the row it cached is dropped (the store and
 *  its disk copy), so a deleted or unshared session keeps no note.
 *  null: not asked yet; undefined: still loading. A refused or empty ask, a
 *  failed read, or a backend without the function answers a failed note
 *  (the tile keeps only what is waiting on the person).
 *  Relative imports only: the phone will use this too. */
export function useRecap(conversationId: string | undefined, point: number, enabled: boolean): RecapView | null | undefined {
  const feed = useMemo(() => ({ select: (answer: RecapAnswer) => (answer ? [{ ...answer, _id: conversationId, conversation_id: conversationId }] : null) }), [conversationId]);
  const args = enabled && conversationId && isConvexId(conversationId) ? { conversation_id: conversationId as any, point } : "skip";
  const { data, error } = useSyncCollection("sessionRecaps", (api as any).sessionRecaps.forVisit, args, feed);
  const row = useInboxStore((s) => (conversationId ? ((s as any).sessionRecaps?.[conversationId] as RecapView | undefined) : undefined));
  const request = useMutation((api as any).sessionRecapAsk.request);
  const answer = data as RecapAnswer | undefined;
  const key = conversationId ? `${conversationId}:${point}` : null;
  const reason = answer === null ? "none" : answer?.stale ? "stale" : answer?.status === "failed" ? "failed" : null;
  const askKey = key && reason ? `${key}:${reason}` : null;
  const asked = useRef<string | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  // The row is made by the server: a second ask for the same point is a no-op there, a failed row older than a few minutes is made again, and a note with enough new messages after it is written again.
  useWatchEffect(() => {
    if (!enabled || !askKey || asked.current === askKey) return;
    const timer = setTimeout(() => {
      asked.current = askKey;
      Promise.resolve(request({ conversation_id: conversationId as any, point }) as Promise<RecapAsk>)
        .then((result) => { if (result && ("error" in result || result.empty)) setRefused(key); })
        .catch(() => setRefused(key));
    }, RECAP_DWELL_MS);
    return () => clearTimeout(timer);
  }, [enabled, askKey]);
  // The server answered null: it holds no note for this person and visit (a deleted or unshared session, a row pruned). A cached row is not that note; drop it, from disk too.
  const gone = answer === null;
  useWatchEffect(() => {
    if (!gone || !conversationId) return;
    const st = useInboxStore.getState() as any;
    if (!st.sessionRecaps?.[conversationId]) return;
    if (st.syncRole === "host") noteEvictedRows("sessionRecaps", [conversationId]);
    st.dropRows("sessionRecaps", [conversationId]);
  }, [gone, conversationId]);
  const mine = !gone && row && row.point === point ? row : undefined;
  // A failed rewrite keeps the old bullets: that note is still the best the person has.
  if (mine && (mine.status !== "failed" || mine.bullets.length > 0)) return mine;
  if (error || (refused !== null && refused === key)) return { status: "failed", mode: null, bullets: [], point };
  return mine ?? (answer === null ? null : undefined);
}
