import React, { useSyncExternalStore } from "react";
import { ArrowRight } from "lucide-react";
import { useCoarseNow } from "../hooks/useCoarseNow";
import { useT } from "../hooks/useI18n";
import { agentStatusAt } from "../lib/liveness";
import { convHasPendingSend, placedInboxVersion, sidebarStatusOf, subscribePlacedInbox, useInboxStore } from "../store/inboxStore";

function canContinue(state: ReturnType<typeof useInboxStore.getState>, id: string, now: number) {
  const row = state.sessions[id];
  if (!row || row.has_pending || row.awaiting_input || row.pending_api_error || row.send_held ||
      row.inbox_killed_at || row.thread_state_status === "blocked" || (row.settle_ask && !row.settle_ask.stalled) ||
      convHasPendingSend(state.pendingMessages[id])) return false;
  // Stopped mid-turn, or read as stopped with its own work left: a process that slept since then reports no stop.
  return (agentStatusAt(row, now) === "stopped" || !!row.settle_ask?.stalled) && sidebarStatusOf(state, row, now) === "blocked";
}

/** The next step after the composer's resting words: "Session idle → Continue". */
export function ContinueSession({ id, send }: { id: string; send: (text: string) => void }) {
  const t = useT();
  const now = useCoarseNow(30_000);
  useSyncExternalStore(subscribePlacedInbox, placedInboxVersion, placedInboxVersion);
  const visible = useInboxStore(s => canContinue(s, id, now));
  if (!visible) return null;
  return (
    <button type="button" data-cc-status-action onClick={() => {
      // The inline send writes its pending message synchronously, before React repaints.
      if (canContinue(useInboxStore.getState(), id, Date.now())) send("continue");
    }} className="order-1 -my-1 flex shrink-0 items-center gap-1.5 rounded px-1.5 py-1 text-meta font-medium text-sol-text-secondary transition-colors hover:text-sol-cyan">
      <ArrowRight className="size-3" aria-hidden="true" />
      {t("Continue")}
    </button>
  );
}
