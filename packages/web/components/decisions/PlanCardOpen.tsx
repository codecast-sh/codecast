"use client";

import Link from "next/link";
import { Button } from "../ui/button";
import { useT } from "../../hooks/useI18n";
import { planReviewHref } from "../../lib/planReview";
import type { SessionDecisionItem } from "../../store/inboxStore";

/**
 * What a plan review's card offers where a decision is answered (its page, the compact card, a line's Awaiting station): Open,
 * which goes to the plan's page, where the text and the notes are and Approve or Request changes is pressed. The options are
 * not answers here: an Approve from here would tell the agent "approved" with no round and no notes (convex answerPlanReview).
 * Dismiss stays: it takes the card out of the queue and tells the agent nothing.
 */
export function PlanCardOpen({ decision, onDismiss, size = "full" }: { decision: SessionDecisionItem; onDismiss?: () => void; size?: "full" | "compact" | "line" }) {
  const t = useT();
  const planId = decision.plan_review?.plan_id;
  if (!planId) return null;
  return (
    <div className="flex items-center gap-3 flex-wrap" data-plan-card-open>
      <Button asChild variant="green" size={size === "full" ? "default" : "xs"}>
        <Link href={planReviewHref(String(planId))}>{t("Open")}</Link>
      </Button>
      {onDismiss && decision.status === "pending" && (
        <button onClick={onDismiss} className="flex items-center gap-1.5 text-meta text-sol-text-dim hover:text-sol-red transition-colors" title={t("Dismiss without answering. The agent is not told")}>
          <span>{t("Dismiss")}</span>
        </button>
      )}
    </div>
  );
}
