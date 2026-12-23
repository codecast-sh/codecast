"use client";

// Force stop: the inbox's Kill, pressed from inside a conversation, for when
// Stop (an Escape the daemon may judge has nothing to interrupt) does not end
// the turn. It is every Kill surface's gesture: a role's own session asks to
// retire instead (askRetireInstead), the review is the one rule
// (killReviewOf), and the kill carries the close advice and its undo
// (killWithCloseAdvice). The menu item promises a dialog, so a kill that
// cuts nothing off still confirms, as a plain one-session Kill. `working` is
// the header's own view of a running turn, laid on the row, whose liveness
// fields can lag the transcript (killReviewOf reads is_idle false as a turn).

import { useState, type ReactNode } from "react";
import { useInboxStore, type InboxSession } from "../store/inboxStore";
import { SwitchReview, type SwitchLedger } from "../components/consequential/ConsequentialSwitch";
import { killReviewOf } from "../components/consequential/killReview";
import { killSessionsLedger } from "../components/consequential/ledgers";
import type { TaskRow } from "../components/triggerTasks";
import { askRetireInstead } from "../lib/seatKill";
import { killWithCloseAdvice } from "../store/undoActions";

export function useForceStop(conversationId: string | undefined, title: string, working: boolean): { requestForceStop: () => void; forceStopDialog: ReactNode } {
  const [ledger, setLedger] = useState<SwitchLedger | null>(null);
  const requestForceStop = () => {
    if (!conversationId || askRetireInstead(conversationId)) return;
    const st = useInboxStore.getState();
    const row = (st.sessions[conversationId] ?? st.conversations?.[conversationId]) as InboxSession | undefined;
    const review = row ? killReviewOf([working ? { ...row, is_idle: false } : row], Object.values(st.agentTasks ?? {}) as TaskRow[], Date.now(), st.sessions) : null;
    setLedger(review ?? killSessionsLedger({ total: 1, working: [], subject: title }));
  };
  const forceStopDialog = ledger && conversationId ? (
    <SwitchReview
      ledger={ledger}
      onClose={() => setLedger(null)}
      onConfirm={() => { setLedger(null); killWithCloseAdvice(conversationId); }}
    />
  ) : null;
  return { requestForceStop, forceStopDialog };
}
