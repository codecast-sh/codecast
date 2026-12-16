import type { ThreadInboxRow } from "../../../store/threadTypes";
import type { ThreadCardModel } from "../../../lib/threadCards";
import { DecisionDiscussion } from "../../decisions/DecisionDiscussion";

// The decision kind: a settled decision's team thread (convex
// decisionThread.ts) that holds people's words. An open decision, and a thread
// of only pass and escalate records, stay in the Decisions sidebar
// (serverCards). The row is the question; open, the thread with its composer.

const rowOf = (card: ThreadCardModel) => card.source as ThreadInboxRow;

export function DecisionThreadLabel({ card }: { card: ThreadCardModel }) {
  return <span className="truncate">{rowOf(card).title ?? "A decision"}</span>;
}

export function DecisionThreadExpanded({ card, seen, focusComposer }: { card: ThreadCardModel; present: boolean; seen: boolean; frozenReadAt: number; focusComposer: boolean }) {
  const decisionId = String(rowOf(card).decision_id ?? "");
  return (
    <div className="th-card-open" data-thread-decision={decisionId}>
      <DecisionDiscussion decisionId={decisionId} compact={!seen} open={focusComposer || undefined} className="mt-2" />
    </div>
  );
}
