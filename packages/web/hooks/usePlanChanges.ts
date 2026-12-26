// The Changes view of a plan under review: which earlier round the page compares with, whether its text is held, the
// comparison, and the person's sent notes of that round. Everything paints from the store (planRounds, planSentNotes).
import { useMemo, useState } from "react";
import { useInboxStore } from "../store/inboxStore";
import { useCollectionRows } from "./useCollectionRows";
import { usePlanRoundText } from "./usePlanRoundText";
import { changesView, comparison, earlierRounds, type ChangesView, type SentNoteRow } from "../lib/planChanges";
import type { PlanReviewView } from "../lib/planReview";

export type PlanChanges = {
  /** Earlier rounds the plan has cards for, newest first. */
  earlier: number[];
  against: number;
  pick: (round: number) => void;
  open: boolean;
  toggle: () => void;
  /** "loading": the earlier round's text is on its way; "unreadable": the server will not give it; "same": the two rounds say the same; "ready": there is something to show. */
  state: "loading" | "unreadable" | "same" | "ready";
  counts?: { added: number; changed: number; removed: number };
  /** The drawn view: only while it is open and ready. */
  view: ChangesView | null;
};

const same = (md: string) => md;
const sentOf = (row: { sent_at?: number } | undefined) => (row?.sent_at ? "1" : "");

/**
 * `shownText` is the text the page draws for the round on screen. `prepare` turns a round's text into what the page draws of
 * it (a page that draws the title apart takes the heading off both). Null when the plan has no earlier round to compare with,
 * so the page offers nothing.
 */
export function usePlanChanges(planId: string | undefined, review: PlanReviewView | null, shownText: string | undefined, prepare: (md: string) => string = same): PlanChanges | null {
  // This plan's earlier rounds, as a signature of their numbers: a change to any other decision wakes nothing.
  const sig = useInboxStore((s) => (planId && review ? earlierRounds(Object.values(s.sessionDecisions) as any[], planId, review.round).join(",") : ""));
  const earlier = useMemo(() => (sig ? sig.split(",").map(Number) : []), [sig]);
  const [picked, setPicked] = useState<number | null>(null);
  const [open, setOpen] = useState(false);
  const against = picked !== null && earlier.includes(picked) ? picked : earlier[0];
  const text = usePlanRoundText(planId, earlier.length ? against : undefined);
  const wasText = useMemo(() => (text.row ? prepare(text.row.text) : undefined), [text.row, prepare]);
  const currentText = useMemo(() => (shownText === undefined ? undefined : prepare(shownText)), [shownText, prepare]);
  const sentWhere = useMemo(() => (row: SentNoteRow) => String(row.plan_id) === planId && row.round === against, [planId, against]);
  const sent = useCollectionRows<SentNoteRow>("planSentNotes", { where: sentWhere, sig: sentOf as any });
  const compared = useMemo(() => (wasText !== undefined && currentText !== undefined ? comparison(wasText, currentText) : null), [wasText, currentText]);
  const view = useMemo(() => (open && compared && wasText !== undefined && currentText !== undefined ? changesView(wasText, currentText, against, sent) : null), [open, compared, wasText, currentText, against, sent]);
  if (!earlier.length) return null;
  const state = text.state === "unreadable" ? "unreadable" : !compared ? "loading" : compared.diff.same ? "same" : "ready";
  return { earlier, against, pick: setPicked, open: open && state === "ready", toggle: () => setOpen((v) => !v), state, counts: compared?.diff.counts, view: state === "ready" ? view : null };
}
