"use client";

import Link from "next/link";
import { ChevronLeft, ChevronRight, List } from "lucide-react";

// Each control fills the frame's full height and is at least 24px tall, so
// a click anywhere inside the pill lands on one of them (ct-112173). The
// frame is an inset outline, not a border: an outline takes no clicks and
// paints over the controls, so they reach the pill's very edge. The end
// controls round themselves to the pill's ends rather than the frame clipping
// them, so a keyboard focus ring, drawn outside its control, stays whole.
const STEP = "flex items-center min-h-6 first:rounded-l-full last:rounded-r-full hover:text-sol-text hover:bg-sol-card transition-colors";
const ARROW = `w-6 justify-center ${STEP}`;

// Where the sheet's ask sits, in its header. Walking the queue, the count
// opens the whole list and the arrows step it; among a thread's own asks the
// arrows step those without answering this one; with no way to step it is
// only the count.
export function DecisionPlace({ position, total, queue, onPrev, onNext }: {
  position: number;
  total: number;
  /** The queue is being walked: the count links to every decision waiting. */
  queue?: boolean;
  onPrev?: () => void;
  onNext?: () => void;
}) {
  const count = (
    <>
      <span className="decision-head-wide">{queue ? "" : "decision "}{position} of {total}</span>
      <span className="decision-head-short">{position}/{total}</span>
    </>
  );
  if (!queue && !onPrev && !onNext) return <span className="shrink-0 text-meta text-sol-text-dim tabular-nums" data-decision-place>{count}</span>;
  const where = queue ? "" : " in this thread";
  return (
    <span className="shrink-0 flex items-stretch rounded-full outline outline-1 -outline-offset-1 outline-sol-border text-meta text-sol-text-muted tabular-nums" data-decision-place>
      {onPrev && (
        <button onClick={onPrev} className={ARROW} title={`Previous decision${where}`} aria-label={`Previous decision${where}`}>
          <ChevronLeft className="w-3.5 h-3.5" />
        </button>
      )}
      {queue ? (
        <Link href="/decisions" className={`gap-1 px-1.5 no-underline ${STEP}`} title="All decisions waiting on you">
          <List className="w-3 h-3" />
          {count}
        </Link>
      ) : <span className="flex items-center px-1.5">{count}</span>}
      {onNext && (
        <button onClick={onNext} className={ARROW} title={`Next decision${where}`} aria-label={`Next decision${where}`}>
          <ChevronRight className="w-3.5 h-3.5" />
        </button>
      )}
    </span>
  );
}
