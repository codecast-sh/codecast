"use client";
// What a task's page puts behind a toggle: the description under a blocking card, and a problem's or a carrier's own record.
import { useState } from "react";
import { CornerDownRight } from "lucide-react";
import { CollapsibleBody } from "../../../components/CollapsibleBody";

// Folds its child behind a toggle only while `folded` is true, and renders it
// plainly otherwise. The child mounts once either way: a description holds an
// editor with its own document state, and remounting it on every fold would
// drop the caret and the undo history with it.
export function MaybeFolded({
  folded,
  expandLabel,
  collapseLabel,
  children,
}: {
  folded: boolean;
  expandLabel: string;
  collapseLabel: string;
  children: React.ReactNode;
}) {
  if (!folded) return <>{children}</>;
  return (
    <CollapsibleBody
      collapsedHeight={116}
      toggleClassName="mt-1"
      expandLabel={expandLabel}
      collapseLabel={collapseLabel}
      openOnFocus
    >
      {children}
    </CollapsibleBody>
  );
}

// A problem's page leads with its summary (ProblemSummary) and a task that only carried a run with its change; the
// task's own record (properties, description, sessions, activity) waits behind one toggle. Any other task renders it
// plainly. The record keeps its place in the tree either way, and only a press closes what is open: a comment that
// arrives, or one being written, never takes the page from under the reader.
export function RecordFold({ on, open: startOpen = false, needed = false, label, count, children }: { on: boolean; /** Read once, as the page opens. */ open?: boolean; /** Something in it was asked for (its name, to edit). */ needed?: boolean; label: React.ReactNode; count?: number; children: React.ReactNode }) {
  const [open, setOpen] = useState(startOpen || !on);
  if (needed && !open) setOpen(true);
  return (
    <div className={on ? "mb-6 border-t border-sol-border/30 pt-3" : undefined} data-problem-record={on ? "" : undefined}>
      {on ? (
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="inline-flex items-center gap-1.5 text-[12px] text-sol-text-dim hover:text-sol-text">
          <CornerDownRight className={`w-3 h-3 transition-transform ${open ? "rotate-90" : ""}`} aria-hidden />
          {label}{count ? <span className="tabular-nums opacity-70">{count}</span> : null}
        </button>
      ) : null}
      {!on || open ? <div className={on ? "mt-4" : undefined}>{children}</div> : null}
    </div>
  );
}
