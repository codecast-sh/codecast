import React, { useSyncExternalStore } from "react";
import { Play } from "lucide-react";
import { useCoarseNow } from "../hooks/useCoarseNow";
import { agentStatusAt } from "../lib/liveness";
import { convHasPendingSend, placedInboxVersion, sidebarStatusOf, subscribePlacedInbox, useInboxStore } from "../store/inboxStore";

function canContinue(state: ReturnType<typeof useInboxStore.getState>, id: string, now: number) {
  const row = state.sessions[id];
  if (!row || row.has_pending || row.awaiting_input || row.pending_api_error || row.send_held ||
      row.inbox_killed_at || row.thread_state_status === "blocked" || row.settle_ask?.need ||
      convHasPendingSend(state.pendingMessages[id])) return false;
  return agentStatusAt(row, now) === "stopped" && sidebarStatusOf(state, row, now) === "blocked";
}

export function ContinueSession({ id, send }: { id: string; send: (text: string) => void }) {
  const now = useCoarseNow(30_000);
  useSyncExternalStore(subscribePlacedInbox, placedInboxVersion, placedInboxVersion);
  const visible = useInboxStore(s => canContinue(s, id, now));
  if (!visible) return null;
  return (
    <div className="relative z-20 mx-auto conv-col px-2 sm:px-4 py-2 bg-sol-bg">
      <button type="button" onClick={() => {
        // The inline send writes its pending message synchronously, before React repaints.
        if (canContinue(useInboxStore.getState(), id, Date.now())) send("continue");
      }} className="flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-sol-blue px-4 text-base font-semibold text-sol-bg hover:brightness-110 focus-visible:ring-2 focus-visible:ring-sol-blue">
        <Play className="size-4" fill="currentColor" aria-hidden="true" />
        Continue
      </button>
    </div>
  );
}
