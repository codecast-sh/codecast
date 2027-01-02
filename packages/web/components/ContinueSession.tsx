import React, { useSyncExternalStore } from "react";
import { Button } from "./ui/button";
import { Play } from "lucide-react";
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

export function ContinueSession({ id, send }: { id: string; send: (text: string) => void }) {
  const t = useT();
  const now = useCoarseNow(30_000);
  useSyncExternalStore(subscribePlacedInbox, placedInboxVersion, placedInboxVersion);
  const visible = useInboxStore(s => canContinue(s, id, now));
  if (!visible) return null;
  return (
    <div className="relative z-20 mx-auto conv-col px-2 sm:px-4 py-2 bg-sol-bg">
      <Button size="lg" type="button" onClick={() => {
        // The inline send writes its pending message synchronously, before React repaints.
        if (canContinue(useInboxStore.getState(), id, Date.now())) send("continue");
      }} className="min-h-11 w-full text-base">
        <Play className="size-4" fill="currentColor" aria-hidden="true" />
        {t("Continue")}
      </Button>
    </div>
  );
}
