import { useCallback, useState } from "react";
import { fetchOlderPage, WARM_DEEP_ROWS } from "./inboxWarm";
import { useOneShotReader } from "./useOneShotReader";

/**
 * Raw history above what a conversation's store row holds, a page at a time.
 * Pages are one-shot fetches keyed by the oldest local timestamp, with no live
 * subscription each: subscribed pages re-ran on every write to the thread.
 * `failed` holds until a page lands, so a view that fills itself knows to stop.
 */
export function useOlderPage(conversationId: string): { loading: boolean; failed: boolean; load: () => void } {
  const reader = useOneShotReader();
  const [loading, setLoading] = useState(false);
  const [failedFor, setFailedFor] = useState<string | null>(null);
  const load = useCallback(() => {
    setLoading(true);
    fetchOlderPage(reader, conversationId, WARM_DEEP_ROWS)
      .catch((err: unknown) => {
        console.warn("[useOlderPage] read failed", { conversationId, err });
        return false;
      })
      .then((ok) => {
        setFailedFor(ok ? null : conversationId);
        setLoading(false);
      });
  }, [reader, conversationId]);
  return { loading, failed: failedFor === conversationId, load };
}
