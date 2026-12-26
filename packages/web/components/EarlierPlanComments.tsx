// The comments on the whole plan that were written on an earlier round and never sent. They are shown with their round, and go
// with the next press as that round's (lib/planReviewNotes earlierOverviews): a new round does not take them from the person.

import { useMemo } from "react";
import { X } from "lucide-react";
import { useInboxStore } from "../store/inboxStore";
import { useT } from "../hooks/useI18n";
import { earlierOverviews } from "../lib/planReviewNotes";

export function EarlierPlanComments({ reviewKey, round }: { reviewKey: string; round: number }) {
  const t = useT();
  // Watched through a short mark of each note, never its text (a subscription that compares a body runs on every store write).
  const mark = useInboxStore((s) => earlierOverviews(s.reviewComments[reviewKey], round).map((c) => `${c.id}:${c.updatedAt ?? 0}:${c.body.length}`).join("|"));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const items = useMemo(() => earlierOverviews(useInboxStore.getState().reviewComments[reviewKey], round), [mark, reviewKey, round]);
  if (!items.length) return null;
  return (
    <ul className="mb-2 flex flex-col gap-1" data-plan-earlier-comments="">
      {items.map((c) => (
        <li key={c.id} className="flex items-start gap-2 rounded-md border border-sol-border px-2.5 py-1.5 text-meta text-sol-text-muted">
          <span className="whitespace-nowrap font-semibold text-sol-yellow">{t("Round {round}", { round: c.round ?? 0 })}</span>
          <span className="flex-1 whitespace-pre-wrap break-words">{c.body}</span>
          <button type="button" aria-label={t("Delete this comment")} title={t("Delete this comment")} onClick={() => useInboxStore.getState().removeReviewComment(reviewKey, c.id)} className="shrink-0 text-sol-text-dim hover:text-sol-text"><X className="w-3.5 h-3.5" /></button>
        </li>
      ))}
    </ul>
  );
}
