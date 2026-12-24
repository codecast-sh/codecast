// "Comment on the plan": the one note of a round that is on the whole plan, not on a quote. It is a note of the review
// batch like the others (a blank quote, a fixed id), so it is saved as written, reaches the server and the person's other
// devices, and goes with the press (lib/planReviewNotes). The text is held here while it is typed and written to the
// batch after a pause, on leaving the field and when a press asks (`flush`).

import { useRef, useState } from "react";
import { useInboxStore } from "../store/inboxStore";
import { useT } from "../hooks/useI18n";
import { useMountEffect } from "../hooks/useMountEffect";
import { useWatchEffect } from "../hooks/useWatchEffect";
import { overviewItem, overviewNoteId } from "../lib/planReviewNotes";

const PAUSE_MS = 600;

export function PlanOverviewField({ planId, round, reviewKey, flush }: { planId: string; round: number; reviewKey: string; flush: { current: (() => void) | null } }) {
  const t = useT();
  const id = overviewNoteId(planId, round);
  const stored = useInboxStore((s) => (s.reviewComments[reviewKey] ?? []).find((c) => c.id === id)?.body ?? "");
  const [text, setText] = useState(stored);
  const typing = useRef(false);
  const latest = useRef(text);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Another device's newer text comes into the box while this one is not being typed in.
  useWatchEffect(() => { if (!typing.current) { latest.current = stored; setText(stored); } }, [stored]);

  const write = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const s = useInboxStore.getState();
    const have = (s.reviewComments[reviewKey] ?? []).find((c) => c.id === id);
    const body = latest.current;
    if (!body.trim()) { if (have) s.removeReviewComment(reviewKey, id); return; }
    if (!have) s.addReviewComment(reviewKey, overviewItem(planId, round, reviewKey, body, Date.now()));
    else if (have.body !== body) s.commitReviewComment(reviewKey, id, body);
  };
  flush.current = write;
  useMountEffect(() => () => { write(); flush.current = null; });

  return (
    <textarea
      value={text}
      rows={2}
      autoFocus={!stored}
      placeholder={t("Comment on the plan")}
      aria-label={t("Comment on the plan")}
      data-plan-overview=""
      onFocus={() => { typing.current = true; useInboxStore.getState().setReviewEditingId(id); }}
      onBlur={() => { typing.current = false; useInboxStore.getState().setReviewEditingId(null); write(); }}
      onChange={(e) => {
        latest.current = e.target.value;
        setText(e.target.value);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(write, PAUSE_MS);
      }}
      className="w-full resize-none rounded-md border border-sol-border bg-transparent px-2.5 py-1.5 text-meta text-sol-text outline-none focus:border-sol-yellow/50"
    />
  );
}
