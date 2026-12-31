import { useCallback, useState } from "react";
import { useConvex } from "convex/react";
import { fetchOlderPage, WARM_DEEP_ROWS } from "./inboxWarm";

/**
 * Raw history above what a conversation's store row holds, a page at a time.
 * Pages are one-shot fetches keyed by the oldest local timestamp, with no live
 * subscription each: subscribed pages re-ran on every write to the thread.
 * `failed` holds until a page lands, so a view that fills itself knows to stop.
 */
export function useOlderPage(conversationId: string): { loading: boolean; failed: boolean; load: () => void } {
  const convex = useConvex();
  const [loading, setLoading] = useState(false);
  const [failedFor, setFailedFor] = useState<string | null>(null);
  const load = useCallback(() => {
    setLoading(true);
    fetchOlderPage(convex, conversationId, WARM_DEEP_ROWS)
      .catch((err: unknown) => {
        console.warn("[useOlderPage] read failed", { conversationId, err });
        return false;
      })
      .then((ok) => {
        setFailedFor(ok ? null : conversationId);
        setLoading(false);
      });
  }, [convex, conversationId]);
  return { loading, failed: failedFor === conversationId, load };
}
