// The Completed timeline's drawing, shared by /priorities' timeline of
// completed priorities (CompletedTimeline) and a priority page's completed
// items (Items ItemList, on its page): the header with this week's and this
// month's counts and a bar per day for the last seven, the green spine down
// the rank column, a day's heading and an entry's check node (an ✕ for one
// closed unfinished).
import type { CSSProperties } from "react";
import { Check, X } from "lucide-react";
import type { ListLayout } from "../../lib/priorityList";
import { RANK_COLUMN } from "../../lib/priorityList";
import type { TimelineCounts } from "../../lib/priorityTimeline";
import { cn } from "../../lib/utils";

const LABEL = "text-mark font-semibold uppercase tracking-wide tabular-nums text-sol-text-dim";
const GREEN = "var(--sol-green)";

/** "Completed", this week's and this month's counts, and a bar per day for the last seven (today last). */
export function TimelineHeader({ timeline, layout }: { timeline: TimelineCounts; layout: ListLayout }) {
  const peak = Math.max(1, ...timeline.last7);
  return (
    <div role="heading" aria-level={2} data-timeline-header className={cn(RANK_COLUMN[layout], "items-center border-b border-sol-border/60 pb-2 pt-1")}>
      <span className="flex justify-center"><Check aria-hidden className="size-3.5 text-sol-green" strokeWidth={3} /></span>
      <span className="flex min-w-0 items-center gap-2">
        <span className="text-ui font-semibold text-sol-text">Completed</span>
        <span data-timeline-counts className="min-w-0 truncate text-meta tabular-nums text-sol-text-dim">
          {timeline.thisWeek} this week · {timeline.thisMonth} in {timeline.month}
        </span>
        <span
          data-timeline-bars
          role="img"
          aria-label={`Completed per day, the last seven days: ${timeline.last7.join(", ")}`}
          className="ml-auto flex h-[18px] shrink-0 items-end gap-[3px]"
        >
          {timeline.last7.map((n, i) => (
            <span
              key={i}
              data-count={n}
              className="w-1.5 rounded-[1px]"
              style={barStyle(n, peak)}
            />
          ))}
        </span>
      </span>
    </div>
  );
}

/** A day's bar: its height and its green's strength by its count against the busiest day. */
function barStyle(n: number, peak: number): CSSProperties {
  if (n === 0) return { height: 2, background: "color-mix(in srgb, var(--sol-border) 70%, transparent)" };
  const share = n / peak;
  return { height: Math.max(4, Math.round(18 * share)), background: `color-mix(in srgb, ${GREEN} ${Math.round(35 + 65 * share)}%, transparent)` };
}

/** The spine, centred in the rank column: it hangs from the header's rule and fades out below the oldest entry, so neither end reads as cut off. */
export function TimelineSpine({ layout }: { layout: ListLayout }) {
  return (
    <span
      aria-hidden
      data-timeline-spine
      className={cn("pointer-events-none absolute bottom-0 top-0 w-0.5", layout === "wide" ? "left-[9px]" : "left-[7px]")}
      style={{ background: `linear-gradient(${GREEN}, color-mix(in srgb, ${GREEN} 35%, transparent) 70%, transparent)` }}
    />
  );
}

/** A week's heading ("W50: Dec 6 – 12"), in the text column. */
export function TimelineDayLabel({ label, layout, face }: { label: string; layout: ListLayout; face?: boolean }) {
  return (
    <div className={cn(RANK_COLUMN[layout], "pb-1.5 pt-1")}>
      <span aria-hidden />
      {/* At the titles' text edge: past the owner's face when the entries draw one. */}
      <h3 data-timeline-day-label className={cn(LABEL, face && "pl-[22px]")}>{label}</h3>
    </div>
  );
}

/** An entry's node on the spine: a green check, or a grey ✕ for one closed unfinished; the newest wears a halo. */
export function TimelineNode({ closed, newest, layout }: { closed: boolean; newest: boolean; layout: ListLayout }) {
  const wide = layout === "wide";
  return (
    <span
      aria-hidden
      data-timeline-node={closed ? "closed" : "done"}
      data-newest={newest || undefined}
      className={cn("flex items-center justify-center rounded-full text-sol-bg", closed ? "bg-sol-text-dim" : "bg-sol-green", wide ? "size-[18px]" : "size-4")}
      style={newest && !closed ? { boxShadow: `0 0 0 4px color-mix(in srgb, ${GREEN} 18%, transparent)` } : undefined}
    >
      {closed ? <X className={wide ? "size-3" : "size-2.5"} strokeWidth={3.5} /> : <Check className={wide ? "size-3" : "size-2.5"} strokeWidth={3.5} />}
    </span>
  );
}
