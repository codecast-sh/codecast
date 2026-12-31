// The bottom bar of a plan page under review (a plan an agent asked for review with `cast plan review`, or a
// plan-mode plan): the round, the notes written on it, and the two answers. The look follows where the review stands
// (lib/planReview planReviewOf): waiting for the person, changes sent and the agent editing, approved, or nothing
// waiting. A newer round than the screen's answer is opened in place, never answered over.

import { useRef, useState } from "react";
import { Check, MessageSquare, MessageSquareQuote } from "lucide-react";
import { useInboxStore } from "../store/inboxStore";
import { useT } from "../hooks/useI18n";
import { useOpenLinkedSession } from "../hooks/useOpenLinkedSession";
import { PLAN_APPROVE, PLAN_CHANGES, type PlanReviewView } from "../lib/planReview";
import { PLAN_NOTE_MAX_CHARS, PLAN_UNSENT_NOTES_MAX } from "@codecast/shared/contracts/planReview";
import { personMayResolve } from "@codecast/shared/contracts/decisionChecking";
import { earlierOverviews, overviewNoteId } from "../lib/planReviewNotes";
import { planSendableCount, planTooLongCount, pressPlanCard, type PlanPressNotice } from "../lib/planReviewPress";
import { EarlierPlanComments } from "./EarlierPlanComments";
import { PlanChangesToggle } from "./PlanChangesToggle";
import type { PlanChanges } from "../hooks/usePlanChanges";
import { PlanOverviewField } from "./PlanOverviewField";

type Notice = PlanPressNotice | null;

const BAR = "flex items-center gap-2 rounded-lg border px-3 py-2 shadow-lg shadow-black/20";
const BAR_BG = { background: "var(--sol-bg)" };
// The page ends at the bar: what scrolls by fades out above it and never shows through or under it.
const STRIP_BG = { background: "linear-gradient(to top, var(--sol-bg) calc(100% - 1.5rem), transparent)" };
const BTN = "inline-flex items-center gap-1.5 text-meta font-medium px-2.5 py-1 rounded-md border transition-colors disabled:opacity-40 disabled:cursor-not-allowed enabled:cursor-pointer";

/** `shownHash` is the hash of the round's text the page draws (webGet doc_round_hash): a press names it, so what was read is what is approved. Without it both buttons wait: there is nothing on screen to name. */
export function PlanReviewBar({ review, reviewKey, shownHash, changes }: { review: PlanReviewView; reviewKey: string; shownHash?: string; changes?: PlanChanges | null }) {
  const t = useT();
  const planId = String(review.row.plan_review?.plan_id ?? "");
  // How many notes the server would take: a picture or a blank note is none, and Request changes needs one.
  const count = useInboxStore((s) => planSendableCount(s.reviewComments[reviewKey]));
  // Notes past what the server holds: the press would be refused, so it waits and the bar says which are the trouble.
  const tooLong = useInboxStore((s) => planTooLongCount(s.reviewComments[reviewKey]));
  const hasOverview = useInboxStore((s) => (s.reviewComments[reviewKey] ?? []).some((c) => c.id === overviewNoteId(planId, review.round)));
  // Comments on the whole plan from rounds before this one that were never sent: still the person's, and sent with the next press.
  const earlier = useInboxStore((s) => earlierOverviews(s.reviewComments[reviewKey], review.round).length);
  // Notes the server does not hold while it holds all it keeps for this person: written, but not saved, and the person is told so.
  const unsaved = useInboxStore((s) => { const list = s.reviewComments[reviewKey] ?? []; return list.filter((c) => c.serverNote).length >= PLAN_UNSENT_NOTES_MAX ? list.filter((c) => !c.serverNote && !c.image && !c.page && !c.proposal).length : 0; });
  // Whom the card asks: the buttons are the server's own rule (shared personMayResolve), so none is offered that it would turn away.
  const mayAnswer = useInboxStore((s) => personMayResolve(review.row, String(s.currentUser?._id ?? "")));
  const [commenting, setCommenting] = useState(false);
  const flush = useRef<(() => void) | null>(null);
  const open = useOpenLinkedSession();
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState(false);
  const conversationId = review.row.conversation_id;
  // Beside the round number, in every look the bar has: what changed since an earlier round (only when there is one).
  const toggle = changes ? <PlanChangesToggle changes={changes} /> : null;

  const press = async (verdict: "approve" | "changes") => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    flush.current?.();
    try {
      setNotice(await pressPlanCard({ decisionId: review.row._id, verdict, hash: shownHash!, key: reviewKey, round: review.round }));
    } finally {
      setBusy(false);
    }
  };

  // Where an answer on record was pressed, as the decision's page says it (DecisionAnswering): in a tab an agent drives.
  const viaAgentTab = review.row.answered_by?.agent_tab ? <span className="text-meta text-sol-text-dim whitespace-nowrap" data-plan-agent-tab>{t("in an agent's tab")}</span> : null;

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
        {viaAgentTab}
        {toggle}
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
        {viaAgentTab}
        {toggle}
        <span className="flex-1" />
        {session}
      </Bar>
    );
  }
  if (review.standing === "dismissed" || review.standing === "withdrawn" || review.standing === "ended" || notice?.kind === "gone") {
    // What happened, in its own words: the person's dismissal, the agent's reason, or the session's end.
    const says = review.standing === "dismissed" ? t("You dismissed this review") : review.standing === "withdrawn" ? (review.row.withdrawn_reason || t("The agent took this review back")) : t("Session ended");
    return (
      <Bar tone="dim" state={review.standing === "dismissed" || review.standing === "withdrawn" ? review.standing : "gone"}>
        <span className="text-meta font-semibold text-sol-text-dim truncate" title={says}>{says}</span>
        {toggle}
        <span className="flex-1" />
        {session}
      </Bar>
    );
  }
  if (!mayAnswer) {
    return (
      <Bar tone="dim" state="not-asked">
        <span className="text-meta font-semibold text-sol-text-dim whitespace-nowrap">{t("Round {round}", { round: review.round })}</span>
        {toggle}
        <span className="text-meta text-sol-text-dim truncate">{t("Asked of someone else")}</span>
        <span className="flex-1" />
        {session}
      </Bar>
    );
  }
  return (
    <Bar tone="yellow" state="waiting" above={commenting || hasOverview || earlier > 0 ? <><EarlierPlanComments reviewKey={reviewKey} round={review.round} />{commenting || hasOverview ? <PlanOverviewField planId={planId} round={review.round} reviewKey={reviewKey} flush={flush} /> : null}</> : null}>
      <span className="text-meta font-semibold text-sol-yellow whitespace-nowrap">{t("Round {round}", { round: review.round })}</span>
      {toggle}
      <span className={`text-meta ${tooLong > 0 ? "text-sol-red" : "text-sol-text-muted"}`} {...(tooLong > 0 ? { "data-plan-too-long": tooLong, role: "status" } : {})}>{tooLong > 0 ? t("{count, plural, one {# note is} other {# notes are}} too long: a note and its quote hold at most {max} characters each", { count: tooLong, max: PLAN_NOTE_MAX_CHARS.toLocaleString() }) : notice?.kind === "full" || (!notice && unsaved > 0) ? t("{count, plural, one {# note was} other {# notes were}} not saved: a plan keeps at most {max} unsent notes of one person. Delete {count, plural, one {a note} other {# notes}}, then try again", { count: notice?.kind === "full" ? notice.count : unsaved, max: PLAN_UNSENT_NOTES_MAX }) : notice?.kind === "not_taken" ? t("{count, plural, one {# note} other {# notes}} could not be saved. Reload the page, then try again", { count: notice.count }) : notice?.kind === "failed" ? t("Didn't go through") : notice?.kind === "none" && count === 0 ? t("Write a note first") : !shownHash ? t("Loading the round") : count > 0 ? t("{count, plural, one {# note} other {# notes}}", { count }) : t("Hover the plan to quote a section")}</span>
      <span className="flex-1" />
      <button type="button" onClick={() => setCommenting((v) => !v)} aria-pressed={commenting || hasOverview} title={t("Comment on the plan")} data-plan-comment="" className={`${BTN} border-sol-border text-sol-text-muted hover:text-sol-text`}><MessageSquare className="w-3.5 h-3.5" />{t("Comment on the plan")}</button>
      <button type="button" disabled={count === 0 || busy || !shownHash || tooLong > 0} onClick={() => void press("changes")} data-option={PLAN_CHANGES} className={`${BTN} border-sol-yellow/40 bg-sol-yellow/10 text-sol-yellow enabled:hover:bg-sol-yellow/20`}>{t("Request changes")}</button>
      <button type="button" disabled={busy || !shownHash || tooLong > 0} onClick={() => void press("approve")} data-option={PLAN_APPROVE} className={`${BTN} border-sol-green/40 bg-sol-green/10 text-sol-green enabled:hover:bg-sol-green/20`}>{t("Approve")}</button>
    </Bar>
  );
}

function Bar({ tone, state, above, children }: { tone: "yellow" | "green" | "dim"; state: string; above?: React.ReactNode; children: React.ReactNode }) {
  const border = tone === "green" ? "border-sol-green/30" : tone === "yellow" ? "border-sol-yellow/30" : "border-sol-border";
  return (
    <div className="sticky bottom-0 z-20 mx-auto max-w-5xl w-full px-4 sm:px-10 pb-4 pt-6" style={STRIP_BG} data-plan-review={state}>
      <div className={`${BAR} ${border} flex-wrap`} style={BAR_BG}>
        {above ? <div className="basis-full">{above}</div> : null}
        {children}
      </div>
    </div>
  );
}
