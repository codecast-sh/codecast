// The Changes view of a plan under review: which earlier round the page compares with, whether its text is held, the
// comparison, and the person's sent notes of that round. Everything paints from the store (planRounds, planSentNotes).
//
// What the page costs: a plan of ordinary size is compared when the page opens, so the bar shows its counts at once. A plan past
// OPEN_COMPARE_CHARS is compared when the person presses Changes, after the press has painted (a 4,000 row table takes half a second
// to read), and one past MAX_COMPARE_CHARS is not compared at all and says so. Two rounds with the same text never run the
// comparison. A round is "same" only once it was compared, or when its text is the very same text.
import { useMemo, useState } from "react";
import { useWatchEffect } from "./useWatchEffect";
import { useInboxStore } from "../store/inboxStore";
import { useCollectionRows } from "./useCollectionRows";
import { usePlanRoundText } from "./usePlanRoundText";
import { OPEN_COMPARE_CHARS, MAX_COMPARE_CHARS, changesView, comparison, earlierRounds, type ChangesView, type SentNoteRow, type TitleChange } from "../lib/planChanges";
import type { PlanReviewView } from "../lib/planReview";

export type PlanChangesState =
  /** The earlier round's text is on its way. */
  | "loading"
  /** The server will not give the earlier round's text. */
  | "unreadable"
  /** The two rounds say the same (compared, or the very same text). */
  | "same"
  /** There is something to show, or the plan is big and was not compared yet. */
  | "ready"
  /** The person pressed Changes on a big plan and the comparison is about to run. */
  | "working"
  /** Too long to compare. */
  | "large";

export type PlanChanges = {
  /** Earlier rounds the plan has cards for, newest first. */
  earlier: number[];
  against: number;
  pick: (round: number) => void;
  open: boolean;
  toggle: () => void;
  state: PlanChangesState;
  /** What changed, once compared: new, changed and removed blocks, the title counting as one change. */
  counts?: { added: number; changed: number; removed: number };
  /** The drawn view: only while it is open and ready. */
  view: ChangesView | null;
};

/** How a page reads a round's text: `prepare` takes off what the page draws apart from the blocks (the docs page draws the title apart), and `titleOf` reads it, so a changed title is a change. */
export type PlanChangesReading = { prepare?: (md: string) => string; titleOf?: (md: string) => string | null };

const sentOf = (row: { sent_at?: number } | undefined) => (row?.sent_at ? "1" : "");
/** A line end is no part of what the page draws: a plan saved with CRLF is read as the same plan saved with LF. */
const lineEnds = (s: string | undefined) => (s && s.includes("\r") ? s.replace(/\r\n?/g, "\n") : s);
const squash = (s: string | null) => (s ?? "").replace(/\s+/g, " ").trim();

/**
 * `shownText` is the text the page draws for the round on screen. `reading` says what the page leaves out of the blocks it draws.
 * Null when the plan has no earlier round to compare with, so the page offers nothing.
 */
export function usePlanChanges(planId: string | undefined, review: PlanReviewView | null, shownText: string | undefined, reading?: PlanChangesReading): PlanChanges | null {
  const prepare = reading?.prepare;
  const titleOf = reading?.titleOf;
  // This plan's earlier rounds, as a signature of their numbers: a change to any other decision wakes nothing.
  const sig = useInboxStore((s) => (planId && review ? earlierRounds(Object.values(s.sessionDecisions) as any[], planId, review.round).join(",") : ""));
  const earlier = useMemo(() => (sig ? sig.split(",").map(Number) : []), [sig]);
  const [picked, setPicked] = useState<number | null>(null);
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState<string | null>(null);
  const against = picked !== null && earlier.includes(picked) ? picked : earlier[0];
  const text = usePlanRoundText(planId, earlier.length ? against : undefined);
  const roundText = useMemo(() => lineEnds(text.row?.text), [text.row?.text]);
  const shownLf = useMemo(() => lineEnds(shownText), [shownText]);
  const wasText = useMemo(() => (roundText === undefined ? undefined : prepare ? prepare(roundText) : roundText), [roundText, prepare]);
  const currentText = useMemo(() => (shownLf === undefined ? undefined : prepare ? prepare(shownLf) : shownLf), [shownLf, prepare]);
  const title = useMemo<TitleChange | null>(() => {
    if (!titleOf || roundText === undefined || shownLf === undefined) return null;
    const was = squash(titleOf(roundText));
    const now = squash(titleOf(shownLf));
    return was === now ? null : { was, now };
  }, [titleOf, roundText, shownLf]);
  const sentWhere = useMemo(() => (row: SentNoteRow) => String(row.plan_id) === planId && row.round === against, [planId, against]);
  const sent = useCollectionRows<SentNoteRow>("planSentNotes", { where: sentWhere, sig: sentOf as any });

  const have = wasText !== undefined && currentText !== undefined;
  const sameText = have && roundText === shownLf;
  const size = have ? Math.max(wasText.length, currentText.length) : 0;
  const tooLarge = size > MAX_COMPARE_CHARS;
  const cheap = size <= OPEN_COMPARE_CHARS;
  const pair = `${against}:${wasText?.length ?? 0}:${currentText?.length ?? 0}`;
  // A big plan is compared after the press painted: the button shows work in hand first.
  useWatchEffect(() => {
    if (!open || cheap || asked === pair) return;
    const id = setTimeout(() => setAsked(pair), 30);
    return () => clearTimeout(id);
  }, [open, cheap, asked, pair]);
  const compared = useMemo(() => (have && !sameText && !tooLarge && (cheap || (open && asked === pair)) ? comparison(wasText, currentText, title) : null), [have, sameText, tooLarge, cheap, open, asked, pair, wasText, currentText, title]);
  const view = useMemo(() => (open && compared && !compared.same ? changesView(wasText!, currentText!, against, sent, title) : null), [open, compared, wasText, currentText, against, sent, title]);
  if (!earlier.length) return null;
  const state: PlanChangesState = text.state === "unreadable" ? "unreadable" : !have ? "loading" : sameText ? "same" : tooLarge ? "large" : compared ? (compared.same ? "same" : "ready") : open ? "working" : "ready";
  return { earlier, against, pick: setPicked, open: open && (state === "ready" || state === "working"), toggle: () => setOpen((v) => !v), state, counts: compared?.counts, view: state === "ready" ? view : null };
}
