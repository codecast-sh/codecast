import { useMemo } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore, syncLogScopeMetaKey } from "../store/inboxStore";
import { deliveryReceiptRequests, settleDeliveryReceipts } from "../lib/syncDeliveryReceipts";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useWatchEffect } from "./useWatchEffect";

const receiptsJsonCache = new WeakMap<object, string>();
function receiptsJsonOf(pending: Record<string, any>): string {
  let cached = receiptsJsonCache.get(pending);
  if (cached !== undefined) return cached;
  cached = JSON.stringify(deliveryReceiptRequests(pending));
  receiptsJsonCache.set(pending, cached);
  return cached;
}

const syncCursorSigCache = new WeakMap<object, string>();
function syncCursorSigOf(syncMeta: Record<string, any>): string {
  let cached = syncCursorSigCache.get(syncMeta);
  if (cached !== undefined) return cached;
  const parts: string[] = [];
  for (const key in syncMeta) {
    if (key.startsWith("synclog:v1:")) {
      parts.push(`${key}:${syncMeta[key]?.cursor ?? 0}`);
    }
  }
  parts.sort();
  cached = parts.join("|");
  syncCursorSigCache.set(syncMeta, cached);
  return cached;
}

export function useSyncDeliveryReceipts() {
  const idsJson = useInboxStore((s) => receiptsJsonOf(s.pending));
  const cursorSig = useInboxStore((s) => syncCursorSigOf(s.syncMeta));
  const ids = useMemo(() => JSON.parse(idsJson), [idsJson]);
  const { data } = useQueryNoThrow((api as any).syncOutbox.getReceipts, ids.length ? { receipts: ids } : "skip");
  useWatchEffect(() => {
    if (Array.isArray(data)) settleDeliveryReceipts(useInboxStore.getState(), data, syncLogScopeMetaKey);
  }, [data, cursorSig, idsJson]);
}
