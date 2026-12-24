// The bottom bar of a plan page under review (a plan an agent asked for review with `cast plan review`, or a
// plan-mode plan): the round, the notes written on it, and the two answers. The look follows where the review stands
// (lib/planReview planReviewOf): waiting for the person, changes sent and the agent editing, approved, or nothing
// waiting. A newer round than the screen's answer is opened in place, never answered over.

import { useState } from "react";
import { Check, MessageSquareQuote } from "lucide-react";
import { useInboxStore } from "../store/inboxStore";
import { useT } from "../hooks/useI18n";
import { useOpenLinkedSession } from "../hooks/useOpenLinkedSession";
import { PLAN_APPROVE, PLAN_CHANGES, planAnswerRefusal, type PlanReviewView } from "../lib/planReview";

type Notice = { kind: "superseded"; round?: number } | { kind: "gone" } | { kind: "stale" } | null;

const BAR = "flex items-center gap-2 rounded-lg border px-3 py-2 shadow-lg shadow-black/20 backdrop-blur";
const BAR_BG = { background: "color-mix(in srgb, var(--sol-bg) 92%, transparent)" };
const BTN = "inline-flex items-center gap-1.5 text-meta font-medium px-2.5 py-1 rounded-md border transition-colors disabled:opacity-40 disabled:cursor-not-allowed enabled:cursor-pointer";

export function PlanReviewBar({ review, reviewKey }: { review: PlanReviewView; reviewKey: string }) {
  const t = useT();
  const count = useInboxStore((s) => (s.reviewComments[reviewKey] ?? []).length);
  const answer = useInboxStore((s) => s.answerPlanReview);
  const unpaint = useInboxStore((s) => s.unpaintPlanAnswer);
  const open = useOpenLinkedSession();
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState(false);
  const conversationId = review.row.conversation_id;

  const press = async (verdict: "approve" | "changes") => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const refusal = planAnswerRefusal(await answer(review.row._id, verdict, review.hash));
      if (refusal) {
        unpaint(review.row._id);
        setNotice(refusal.refused === "superseded" ? { kind: "superseded", round: refusal.round } : refusal.refused === "gone" ? { kind: "gone" } : { kind: "stale" });
      }
    } finally {
      setBusy(false);
    }
  };

  const session = conversationId ? (
    <button type="button" onClick={() => open({ _id: conversationId })} className={`${BTN} border-sol-border text-sol-text-muted hover:text-sol-text`}>{t("Open session")}</button>
  ) : null;

  if (notice?.kind === "superseded" || notice?.kind === "stale") {
    return (
      <Bar tone="yellow" state="superseded">
        <span className="text-meta font-semibold text-sol-yellow whitespace-nowrap">{notice.kind === "superseded" && notice.round ? t("Round {round} is out", { round: notice.round }) : t("The plan changed")}</span>
        <span className="flex-1" />
        <button type="button" onClick={() => setNotice(null)} className={`${BTN} border-sol-yellow/40 bg-sol-yellow/10 text-sol-yellow hover:bg-sol-yellow/20`}>{t("Review it")}</button>
      </Bar>
    );
  }
  if (review.standing === "approved") {
    return (
      <Bar tone="green" state="approved">
        <Check className="w-3.5 h-3.5 text-sol-green" />
        <span className="text-meta font-semibold text-sol-green whitespace-nowrap">{t("Round {round} approved", { round: review.round })}</span>
        <span className="flex-1" />
        {session}
      </Bar>
    );
  }
  if (review.standing === "changes") {
    return (
      <Bar tone="yellow" state="changes">
        <MessageSquareQuote className="w-3.5 h-3.5 text-sol-yellow" />
        <span className="text-meta font-semibold text-sol-yellow whitespace-nowrap">{t("Round {round}: changes sent", { round: review.round })}</span>
        <span className="flex-1" />
        {session}
      </Bar>
    );
  }
  if (review.standing === "gone" || notice?.kind === "gone") {
    return (
      <Bar tone="dim" state="gone">
        <span className="text-meta font-semibold text-sol-text-dim whitespace-nowrap">{t("Session ended")}</span>
        <span className="flex-1" />
        {session}
      </Bar>
    );
  }
  return (
    <Bar tone="yellow" state="waiting">
      <span className="text-meta font-semibold text-sol-yellow whitespace-nowrap">{t("Round {round}", { round: review.round })}</span>
      <span className="text-meta text-sol-text-muted whitespace-nowrap">{count > 0 ? t("{count, plural, one {# note} other {# notes}}", { count }) : t("Hover the plan to quote a section")}</span>
      <span className="flex-1" />
      <button type="button" disabled={count === 0 || busy} onClick={() => void press("changes")} data-option={PLAN_CHANGES} className={`${BTN} border-sol-yellow/40 bg-sol-yellow/10 text-sol-yellow enabled:hover:bg-sol-yellow/20`}>{t("Request changes")}</button>
      <button type="button" disabled={busy} onClick={() => void press("approve")} data-option={PLAN_APPROVE} className={`${BTN} border-sol-green/40 bg-sol-green/10 text-sol-green enabled:hover:bg-sol-green/20`}>{t("Approve")}</button>
    </Bar>
  );
}

function Bar({ tone, state, children }: { tone: "yellow" | "green" | "dim"; state: string; children: React.ReactNode }) {
  const border = tone === "green" ? "border-sol-green/30" : tone === "yellow" ? "border-sol-yellow/30" : "border-sol-border";
  return (
    <div className="sticky bottom-0 z-20 mx-auto max-w-5xl w-full px-4 sm:px-10 pb-4 pt-2" data-plan-review={state}>
      <div className={`${BAR} ${border}`} style={BAR_BG}>{children}</div>
    </div>
  );
}
