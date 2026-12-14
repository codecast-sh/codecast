"use client";

import { useState, type ReactNode } from "react";
import { StopConfirm, type StopRequest } from "../components/conversation/StopConfirm";
import { runningSubagents } from "../lib/runningSubagents";
import { stopNeedsConfirm } from "../lib/stopNeedsConfirm";
import { useInboxStore } from "../store/inboxStore";

/** Stop a turn, naming its running subagents first when there are any. Every
 *  stop control (the composer's, the header's) goes through this, so the
 *  question is asked the same way wherever the stop is pressed. */
export function useStopConfirm(conversationId: string | undefined, onClosed?: () => void): { confirmStop: (run: () => void, send?: boolean) => void; stopDialog: ReactNode } {
  const [request, setRequest] = useState<StopRequest | null>(null);
  const confirmStop = (run: () => void, send = false) => {
    const subagents = conversationId ? runningSubagents(useInboxStore.getState().messages[conversationId]) : [];
    if (stopNeedsConfirm(subagents)) setRequest({ subagents, run, send });
    else run();
  };
  const stopDialog = <StopConfirm request={request} onClose={() => { setRequest(null); onClosed?.(); }} />;
  return { confirmStop, stopDialog };
}
