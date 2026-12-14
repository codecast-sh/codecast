// The Completed timeline's drawing, shared by /priorities' timeline of
// completed priorities (CompletedTimeline) and a priority page's completed
// items (Items ItemList, on its page): the header with a bar per day for the
// last seven, the green spine down the rank column, a day's heading and an
// entry's check node (an ✕ for one closed unfinished). All of it is drawn
// quiet (a muted heading, a hairline spine, hollow nodes): what is done
// recedes, so the eye stays on the open priorities above it.
import type { CSSProperties } from "react";
import { Check, X } from "lucide-react";
import type { ListLayout } from "../../lib/priorityList";
import { RANK_COLUMN } from "../../lib/priorityList";
import type { TimelineCounts } from "../../lib/priorityTimeline";
import { cn } from "../../lib/utils";

const LABEL = "text-mark font-semibold uppercase tracking-wide tabular-nums text-sol-text-dim";
const GREEN = "var(--sol-green)";

/**
 * "Completed" and a bar per day for the last seven (today last). The bars
 * show where the rows' day strips do (PriorityBlock): only in the wide
 * layout, and gone at the width where a row's strip goes.
 */
export function TimelineHeader({ timeline, layout }: { timeline: TimelineCounts; layout: ListLayout }) {
  const peak = Math.max(1, ...timeline.last7);
  return (
    <div role="heading" aria-level={2} data-timeline-header className={cn(RANK_COLUMN[layout], "items-center border-b border-sol-border/60 pb-2 pt-1")}>
      <span className="flex justify-center"><Check aria-hidden className="size-3.5 text-sol-green/70" strokeWidth={2.5} /></span>
      <span className="flex min-w-0 items-center gap-2">
        <span className="text-ui font-medium text-sol-text-muted">Completed</span>
        {layout === "wide" && (
          <span
            data-timeline-bars
            role="img"
            aria-label={`Completed per day, the last seven days: ${timeline.last7.join(", ")}`}
            className="ml-auto flex h-[18px] shrink-0 items-end gap-[3px] [@container(max-width:16rem)]:hidden"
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
        )}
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

/** The spine, a hairline centred in the rank column: it hangs from the header's rule and fades out below the oldest entry, so neither end reads as cut off. */
export function TimelineSpine({ layout }: { layout: ListLayout }) {
  return (
    <span
      aria-hidden
      data-timeline-spine
      className={cn("pointer-events-none absolute bottom-0 top-0 w-px", layout === "wide" ? "left-[9.5px]" : "left-[7.5px]")}
      style={{ background: `linear-gradient(color-mix(in srgb, ${GREEN} 45%, transparent), color-mix(in srgb, ${GREEN} 15%, transparent) 70%, transparent)` }}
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

/** An entry's node on the spine, hollow (the page's ground hides the spine behind it): a green check in a faint green ring, or a grey ✕ for one closed unfinished; the newest wears a faint halo. */
export function TimelineNode({ closed, newest, layout }: { closed: boolean; newest: boolean; layout: ListLayout }) {
  const wide = layout === "wide";
  return (
    <span
      aria-hidden
      data-timeline-node={closed ? "closed" : "done"}
      data-newest={newest || undefined}
      className={cn("flex items-center justify-center rounded-full border bg-sol-bg", closed ? "border-sol-text-dim/40 text-sol-text-dim" : "text-sol-green", wide ? "size-4" : "size-3.5")}
      style={closed ? undefined : { borderColor: `color-mix(in srgb, ${GREEN} 45%, transparent)`, ...(newest && { boxShadow: `0 0 0 3px color-mix(in srgb, ${GREEN} 12%, transparent)` }) }}
    >
      {closed ? <X className={wide ? "size-2.5" : "size-2"} strokeWidth={3} /> : <Check className={wide ? "size-2.5" : "size-2"} strokeWidth={3} />}
    </span>
  );
}
