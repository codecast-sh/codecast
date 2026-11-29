// Folding /priorities' headings: the chevron each workspace and person
// heading draws (a folded heading keeps one line: its count and summary), and
// Collapse all / Expand all, the last icon in the toolbar row, drawn as its
// Compact button is.
import { ChevronRight, ChevronsDownUp, ChevronsUpDown } from "lucide-react";
import { TOUCH_AREA, type ListLayout } from "../../lib/priorityList";
import { cn } from "../../lib/utils";
import { COARSE_TARGET } from "./glance";

/** A heading's fold: pointing right when folded, down when open (PastFold's chevron). `label` names the heading. Under a coarse pointer it is a real 44px box, not a TOUCH_AREA overhang, so it never overlaps the state counts beside it. */
export function FoldChevron({ folded, onToggle, label }: { folded: boolean; onToggle: () => void; label: string }) {
  return (
    <button
      type="button"
      data-fold-toggle
      aria-expanded={!folded}
      aria-label={folded ? `Expand ${label}` : `Collapse ${label}`}
      onClick={onToggle}
      className={cn("inline-flex size-4 shrink-0 items-center justify-center rounded text-sol-text-dim outline-none hover:bg-sol-bg-alt hover:text-sol-text focus-visible:ring-2 focus-visible:ring-sol-text-dim/60", COARSE_TARGET)}
    >
      <ChevronRight className={cn("size-3 transition-transform", !folded && "rotate-90")} aria-hidden />
    </button>
  );
}

/** Collapse all when anything drawn is open, Expand all once every heading is folded: its word beside the icon, as Compact's, but only the icon on a phone. */
export function CollapseAllButton({ allFolded, onToggle, layout }: { allFolded: boolean; onToggle: () => void; layout: ListLayout }) {
  const label = allFolded ? "Expand all" : "Collapse all";
  const Icon = allFolded ? ChevronsUpDown : ChevronsDownUp;
  const phone = layout === "phone";
  return (
    <button
      type="button"
      data-collapse-all
      aria-pressed={allFolded}
      aria-label={label}
      title={phone ? label : undefined}
      onClick={onToggle}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-control text-meta font-medium transition-colors",
        phone ? "size-11 justify-center" : cn("h-7 px-2", TOUCH_AREA),
        allFolded ? "bg-sol-text/[0.08] text-sol-text" : "text-sol-text-muted hover:bg-sol-text/[0.06] hover:text-sol-text",
      )}
    >
      <Icon className="size-3.5 shrink-0" aria-hidden />
      {!phone && label}
    </button>
  );
}
