"use client";
// The decision a change waits on this reader for, whole and answerable, under the page's head (docs/architecture/
// changes.md CH12): its question once, what the card says of the change, the answers, and the session that asked. A
// decision with no change card is drawn as every other surface draws one.
import Link from "next/link";
import { useAnswerDecision } from "../../../hooks/useAnswerDecision";
import { useDecisionRow } from "../../../hooks/useDecisionRow";
import { decisionHref, ladderRecommendation } from "../../../lib/decisionLinks";
import type { SessionDecisionItem } from "../../../store/inboxStore";
import { ChangeCardView } from "../../decisions/ChangeCardView";
import { DecisionAnswerControls } from "../../decisions/DecisionAnswerControls";
import { DecisionDiscussion } from "../../decisions/DecisionDiscussion";
import { RunGate } from "../../WorkflowContextPanel";

export function ChangeWaiting({ id }: { id: string }) {
  const decision = useDecisionRow(id);
  return (
    <section className="cho-waits" data-change-waits={id}>
      {decision?.card ? <WaitingCard decision={decision} card={decision.card} /> : <RunGate run={{ gate_decision_id: id }} embedded />}
    </section>
  );
}

function WaitingCard({ decision, card }: { decision: SessionDecisionItem; card: NonNullable<SessionDecisionItem["card"]> }) {
  const onAnswer = useAnswerDecision(decision);
  return (
    <>
      <h2 className="cho-question"><Link href={decisionHref(decision)}>{decision.question}</Link></h2>
      <ChangeCardView card={card} density="inline" change={false} recommend={false} />
      <DecisionAnswerControls decision={decision} onAnswer={onAnswer} onDismiss={() => onAnswer({ dismiss: true })} size="compact" recommendation={ladderRecommendation(decision)} />
      <DecisionDiscussion decisionId={decision._id} conversationId={decision.conversation_id} />
    </>
  );
}
