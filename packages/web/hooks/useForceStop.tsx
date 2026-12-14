"use client";

// Force stop: end a session's agent process from inside its conversation, for
// when Stop (an Escape the daemon may judge has nothing to interrupt) does not
// end the turn. It is the inbox's Kill (store killSession: the agent is torn
// down, its triggers canceled, the conversation kept under Killed), reviewed
// through the consequential flow first because the turn in flight is lost.

import { useState, type ReactNode } from "react";
import { runningSubagents } from "../lib/runningSubagents";
import { useInboxStore } from "../store/inboxStore";
import { SwitchReview } from "../components/consequential/ConsequentialSwitch";
import { forceStopLedger } from "../components/consequential/forceStopLedger";

export function useForceStop(conversationId: string | undefined, o: { title: string; working: boolean }): { requestForceStop: () => void; forceStopDialog: ReactNode } {
  const [reviewing, setReviewing] = useState(false);
  const requestForceStop = () => { if (conversationId) setReviewing(true); };
  const subagents = reviewing && conversationId ? runningSubagents(useInboxStore.getState().messages[conversationId]).length : 0;
  const forceStopDialog = reviewing && conversationId ? (
    <SwitchReview
      ledger={forceStopLedger({ title: o.title, working: o.working, subagents })}
      onClose={() => setReviewing(false)}
      onConfirm={() => { setReviewing(false); useInboxStore.getState().killSession(conversationId); }}
    />
  ) : null;
  return { requestForceStop, forceStopDialog };
}
