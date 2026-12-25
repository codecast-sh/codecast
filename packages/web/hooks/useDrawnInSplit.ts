import type { WorkState } from "@codecast/shared/contracts";
import { useTrackedStore, placeInboxRows, placedRailPlacement } from "../store/inboxStore";
import { rowSigExcluding } from "../store/wakeSig";
import { INBOX_CLOCK_MS, useCoarseNow } from "./useCoarseNow";

const LIVENESS_FIELDS = new Set(["updated_at", "last_heartbeat", "last_metrics_at", "last_active_at", "last_message_at"]);

/**
 * Where the rail places this conversation, off the panel's own placement (so
 * it lands on its memo). `drawnInSplit`: it is drawn in the sections the
 * Dormant split makes (Working by its own work, Shipping, Sleeping:
 * placeInboxRows' dormant list, the bucket plus a wait the viewer cannot
 * answer); there the header's activity chip (DormantWakeChip) says the state,
 * so nothing else in the header says one. `workState`: the state its
 * placement stamps, pinned rows included; null for a row the inbox does not hold.
 */
export function useHeaderPlacement(conversationId: string | undefined): { drawnInSplit: boolean; workState: WorkState | null } {
  const s = useTrackedStore([
    (st) => (conversationId ? rowSigExcluding(st.sessions[conversationId], LIVENESS_FIELDS) : null),
    (st) => st.currentUser?._id,
  ]);
  const now = useCoarseNow(INBOX_CLOCK_MS);
  if (!conversationId || !s.sessions[conversationId]) return { drawnInSplit: false, workState: null };
  // Place at the present (matching GlobalSessionPanel), never at the lagging
  // coarse tick, so this hits the rail's memo instead of rewinding it past a
  // deadline like AGENT_IDLE_GRACE_MS.
  const placed = placeInboxRows(s, { focusedId: s.currentSessionId ?? null, now: Math.max(now, Date.now()) });
  return {
    drawnInSplit: placed.dormant.some((r) => r._id === conversationId),
    workState: placedRailPlacement(placed, conversationId)?.state ?? null,
  };
}

/** Whether the rail draws this conversation in the Dormant split (useHeaderPlacement). */
export function useDrawnInSplit(conversationId: string | undefined): boolean {
  return useHeaderPlacement(conversationId).drawnInSplit;
}
