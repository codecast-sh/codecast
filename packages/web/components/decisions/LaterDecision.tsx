"use client";

import { Clock } from "lucide-react";
import { LATER_MS, putOffDecision, useDecisionsLater } from "../../hooks/useDecisionsLater";

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

// Later, beside Pass and Dismiss: one press puts the decision off for a few
// hours, for this person only. It drops to the end of their queue and out of
// Next until then; while it is put off the control says until when and undoes
// in one press.
export function LaterDecision({ decisionId }: { decisionId: string }) {
  const until = useDecisionsLater().get(decisionId);
  if (until) {
    return (
      <span className="flex items-center gap-1.5 text-meta text-sol-text-dim" data-decision-later={until}>
        <Clock className="w-3 h-3" />Put off until {clock(until)}
        <button type="button" onClick={() => putOffDecision(decisionId, null)} className="text-sol-blue hover:text-sol-text transition-colors" data-decision-later-undo>Undo</button>
      </span>
    );
  }
  const back = Date.now() + LATER_MS;
  return (
    <button type="button" onClick={() => putOffDecision(decisionId, Date.now() + LATER_MS)} className="flex items-center gap-1.5 text-meta text-sol-text-dim hover:text-sol-text transition-colors" title={`Put off until ${clock(back)}: it leaves your Next and waits at the end of your queue`} data-decision-later-button>
      <Clock className="w-3 h-3" /><span>Later</span>
    </button>
  );
}
