import { useMemo } from "react";
import { useMutation } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { NarrativeRow } from "../lib/overviewView";
import { isConvexId, useInboxStore } from "../store/inboxStore";
import { noteEvictedRows } from "../store/idbCollectionDiff";
import { useSyncCollection } from "./useSyncCollection";
import { useWatchEffect } from "./useWatchEffect";

/** A look counts once someone has stayed: passing through a session asks for nothing. Half of all visits end within 40 seconds. */
export const OVERVIEW_DWELL_MS = 20_000;
/** With nothing written there is nothing to read meanwhile, so it is asked for almost at once. */
const OVERVIEW_FIRST_DWELL_MS = 2_000;
/** While it stays open and on screen the server is told again. It writes only for looks this recent (VIEWED_MS in convex/lib/sessionNarrativeTrigger.ts). */
export const OVERVIEW_LOOK_MS = 5 * 60_000;

/** The session's overview from the store, fed by the server's row. While the
 *  panel shows, the server is told someone is reading it; the server decides
 *  whether anything new needs writing (convex/sessionNarratives.ts). `asked`:
 *  they opened it by hand, which counts at once. */
export function useSessionNarrative(conversationId: string, enabled: boolean, asked = false): { row?: NarrativeRow; asking: boolean } {
  const real = isConvexId(conversationId);
  const feed = useMemo(() => ({ select: (answer: NarrativeRow | null) => (answer ? [{ ...answer, _id: conversationId, conversation_id: conversationId }] : null) }), [conversationId]);
  const { data, error } = useSyncCollection("sessionNarratives", (api as any).sessionNarratives.forConversation, enabled && real ? { conversation_id: conversationId as any } : "skip", feed);
  const row = useInboxStore((s) => (s as any).sessionNarratives?.[conversationId] as NarrativeRow | undefined);
  const none = data !== undefined && !(data as NarrativeRow | null)?.narrative;
  const touch = useMutation((api as any).sessionNarrativeAsk.touch);
  useWatchEffect(() => {
    if (!enabled || !real) return;
    const look = () => { if (document.visibilityState === "visible") Promise.resolve(touch({ conversation_id: conversationId as any })).catch(() => {}); };
    const first = setTimeout(look, asked ? 0 : none ? OVERVIEW_FIRST_DWELL_MS : OVERVIEW_DWELL_MS);
    const again = setInterval(look, OVERVIEW_LOOK_MS);
    return () => { clearTimeout(first); clearInterval(again); };
  }, [enabled, real, conversationId, asked, none]);
  // The server holds none the caller may read (unshared, or gone): the cached copy goes too.
  const gone = data === null;
  useWatchEffect(() => {
    const st = useInboxStore.getState() as any;
    if (!gone || !st.sessionNarratives?.[conversationId]) return;
    if (st.syncRole === "host") noteEvictedRows("sessionNarratives", [conversationId]);
    st.dropRows("sessionNarratives", [conversationId]);
  }, [gone, conversationId]);
  return { row: gone ? undefined : row, asking: enabled && real && data === undefined && !error };
}
