"use client";

// Done, pressed from inside a conversation (which the inbox may not hold):
// also the way out when Stop (an Escape the daemon may judge has nothing to
// interrupt) does not end the turn. It is every Done surface's gesture: a
// role's own session asks to retire instead (askRetireInstead), the review is
// the one rule (killReviewOf), and the kill carries the close advice and its
// undo (killWithCloseAdvice). `working` is
// the header's own view of a running turn, laid on the row, whose liveness
// fields can lag the transcript (killReviewOf reads is_idle false as a turn).

import { useState, type ReactNode } from "react";
import { useInboxStore, type InboxSession } from "../store/inboxStore";
import { SwitchReview, type SwitchLedger } from "../components/consequential/ConsequentialSwitch";
import { killReviewOf } from "../components/consequential/killReview";
import type { TaskRow } from "../components/triggerTasks";
import { askRetireInstead } from "../lib/seatKill";
import { killWithCloseAdvice } from "../store/undoActions";

export function useDoneFromHeader(conversationId: string | undefined, working: boolean): { requestDone: () => void; doneDialog: ReactNode } {
  const [ledger, setLedger] = useState<SwitchLedger | null>(null);
  const requestDone = () => {
    if (!conversationId || askRetireInstead(conversationId)) return;
    const st = useInboxStore.getState();
    const row = (st.sessions[conversationId] ?? st.conversations?.[conversationId]) as InboxSession | undefined;
    const review = row ? killReviewOf([working ? { ...row, is_idle: false } : row], Object.values(st.agentTasks ?? {}) as TaskRow[], Date.now(), st.sessions) : null;
    if (review) setLedger(review);
    else killWithCloseAdvice(conversationId);
  };
  const doneDialog = ledger && conversationId ? (
    <SwitchReview
      ledger={ledger}
      onClose={() => setLedger(null)}
      onConfirm={() => { setLedger(null); killWithCloseAdvice(conversationId); }}
    />
  ) : null;
  return { requestDone, doneDialog };
}
