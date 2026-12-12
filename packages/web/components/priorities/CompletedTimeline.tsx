// The Completed timeline at the bottom of /priorities (lib/priorityTimeline
// completedTimeline): one header with this week's and this month's counts and
// a bar per day for the last seven, then a green spine down the rank column
// with a check node per completed priority (an ✕ for one the person closed
// unfinished), newest first under its local day. Each entry is its title (to
// its page) and ⋯ (Restore and Hide on hover for the owner), and a meta line
// whose "N critical tasks" opens those tasks in place (lib/priorityList
// criticalModel; a list reads full items for the newest completed ones,
// convex priorityRead OWN_DONE_LINKED, and links to the page for the rest), in
// the list's own lines (components/priorities/Items), so reopening a critical
// task from its line moves the priority back up into its ranked list on the
// same paint. Nothing
// here animates in a loop (the typing budget); a chevron turns once when
// pressed.
import { memo, type CSSProperties } from "react";
import Link from "next/link";
import { Check, ChevronRight, X } from "lucide-react";
import { priorityHref } from "../../lib/priorities";
import type { ListLayout, PriorityModel } from "../../lib/priorityList";
import { RANK_COLUMN, criticalModel } from "../../lib/priorityList";
import { itemFocusKey, rowFocusKey, type TimelineFolds } from "../../lib/priorityNav";
import { criticalLabel, durationLabel, type CompletedTimeline as Timeline } from "../../lib/priorityTimeline";
import { workspaceLabel } from "../../lib/prioritySections";
import { cn } from "../../lib/utils";
import { PriorityMenu, TimelineEntryActions } from "./controls";
import { KB_FOCUS } from "./glance";
import { ItemList } from "./Items";
import { OwnerFace } from "./PrioritySections";
import { WorkspaceMark } from "./PrioritiesToolbar";

const LABEL = "text-mark font-semibold uppercase tracking-wide tabular-nums text-sol-text-dim";
const GREEN = "var(--sol-green)";
/** A small control: 24px on a mouse, 44px under a coarse pointer. */
const SMALL_CONTROL = "-ml-1 inline-flex min-h-6 items-center gap-1 rounded px-1 hover:bg-sol-bg-alt hover:text-sol-text [@media(pointer:coarse)]:min-h-11";

export function CompletedTimeline({ timeline, models, layout, faces, workspaces, workspaceNames, folds, onToggle, focused, compact }: {
  timeline: Timeline;
  models: ReadonlyMap<string, PriorityModel>;
  layout: ListLayout;
  /** A teammate's priority is on the page: each entry shows its owner's face. */
  faces: boolean;
  /** More than one workspace is shown: each entry names its workspace. */
  workspaces: boolean;
  workspaceNames: Readonly<Record<string, string>>;
  /** The entries whose items are open. */
  folds: TimelineFolds;
  onToggle: (shortId: string) => void;
  /** The keyboard focus's key (usePriorityFocus). */
  focused: string | null;
  /** One line per priority: the head alone. */
  compact: boolean;
}) {
  if (timeline.count === 0) return null;
  const newest = timeline.days[0].entries[0].row.short_id;
  return (
    <section data-completed-timeline aria-label="Completed" className="mt-8">
      <Header timeline={timeline} layout={layout} />
      <div className="relative pt-3">
        {/* The spine, centred in the rank column: it hangs from the header's rule and fades out below the oldest entry, so neither end reads as cut off. */}
        <span
          aria-hidden
          data-timeline-spine
          className={cn("pointer-events-none absolute bottom-0 top-0 w-0.5", layout === "wide" ? "left-[9px]" : "left-[7px]")}
          style={{ background: `linear-gradient(${GREEN}, color-mix(in srgb, ${GREEN} 35%, transparent) 70%, transparent)` }}
        />
        {timeline.days.map((day) => (
          <div key={day.key} data-timeline-day={day.key}>
            <div className={cn(RANK_COLUMN[layout], "pb-1.5 pt-1")}>
              <span aria-hidden />
              <h3 data-timeline-day-label className={LABEL}>{day.label}</h3>
            </div>
            <ol>
              {day.entries.map((e) => {
                const m = models.get(e.row.short_id);
                const id = e.row.short_id;
                return m && (
                  <Entry
                    key={id}
                    model={m}
                    critical={e.critical}
                    days={e.days}
                    layout={layout}
                    newest={id === newest}
                    face={faces}
                    workspace={workspaces ? workspaceLabel(e.row.workspace, workspaceNames) : undefined}
                    open={folds.has(id)}
                    onToggle={onToggle}
                    focus={focused && (focused === rowFocusKey(id) || focused.startsWith(itemFocusKey(id, ""))) ? focused : undefined}
                    compact={compact}
                  />
                );
              })}
            </ol>
          </div>
        ))}
      </div>
    </section>
  );
}

/** "Completed", this week's and this month's counts, and a bar per day for the last seven (today last). */
function Header({ timeline, layout }: { timeline: Timeline; layout: ListLayout }) {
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

/**
 * One completed priority. Memoized: every prop is stable while its row has
 * nothing new to draw (the page keeps each row's model, and the toggles take
 * the short id), so a render of the page re-renders only the entries that
 * changed.
 */
const Entry = memo(function Entry({ model, critical, days, layout, newest, face, workspace, open, onToggle, focus, compact }: {
  model: PriorityModel;
  critical: number;
  days: number;
  layout: ListLayout;
  newest: boolean;
  face: boolean;
  workspace?: string;
  open: boolean;
  onToggle: (shortId: string) => void;
  /** The keyboard focus's key when this entry holds it (its own or one of its items'). */
  focus?: string;
  compact: boolean;
}) {
  const { row } = model;
  const wide = layout === "wide";
  const closed = row.status === "done" && !!row.abandoned;
  const headFocus = focus === rowFocusKey(row.short_id) ? focus : undefined;
  return (
    <li
      data-timeline-entry={row.short_id}
      data-status={row.status}
      // Off screen it skips style, layout and paint (as a list row does); the margin keeps the halo and focus ring.
      className={cn(RANK_COLUMN[layout], "pb-4 [content-visibility:auto] [contain-intrinsic-size:auto_96px] [overflow-clip-margin:12px]")}
    >
      <span className="flex justify-center pt-[3px]">
        <span
          aria-hidden
          data-timeline-node={closed ? "closed" : "done"}
          data-newest={newest || undefined}
          className={cn("flex items-center justify-center rounded-full text-sol-bg", closed ? "bg-sol-text-dim" : "bg-sol-green", wide ? "size-[18px]" : "size-4")}
          style={newest && !closed ? { boxShadow: `0 0 0 4px color-mix(in srgb, ${GREEN} 18%, transparent)` } : undefined}
        >
          {closed ? <X className={wide ? "size-3" : "size-2.5"} strokeWidth={3.5} /> : <Check className={wide ? "size-3" : "size-2.5"} strokeWidth={3.5} />}
        </span>
      </span>
      <div className="min-w-0">
        <div data-timeline-head data-kb-focus={headFocus} className={cn("group/head flex min-w-0 items-center gap-1.5", headFocus && KB_FOCUS)}>
          {face && <OwnerFace row={row} />}
          <Link
            href={priorityHref(row.short_id)}
            data-priority-title
            title={row.title}
            className={cn("min-w-0 font-semibold text-sol-text decoration-sol-text-dim/50 hover:underline [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:py-[13px]", wide ? "truncate text-body" : "line-clamp-2 text-ui")}
          >
            {row.title}
          </Link>
          {row.status === "done" && (closed
            ? <span data-closed-pill className="shrink-0 rounded-full border border-sol-border px-1.5 text-mark font-medium leading-4 text-sol-text-dim">Closed</span>
            : <span data-done-pill className="shrink-0 rounded-full border border-sol-green/40 px-1.5 text-mark font-medium leading-4 text-sol-green">Done</span>)}
          <PriorityMenu row={row} reveal="group-hover/head:opacity-100" />
          {row.mine && row.status === "done" && <TimelineEntryActions row={row} />}
        </div>
        <div data-timeline-meta className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-meta tabular-nums text-sol-text-dim">
          {critical > 0 && (
            <>
              <button
                type="button"
                data-timeline-critical
                aria-expanded={open}
                onClick={() => onToggle(row.short_id)}
                className={cn(SMALL_CONTROL, "pr-0")}
              >
                {criticalLabel(critical)}
                <ChevronRight aria-hidden className={cn("size-3 transition-transform", open && "rotate-90")} />
              </button>
              <span aria-hidden>·</span>
            </>
          )}
          <span>{durationLabel(days)}</span>
          {workspace && (
            <>
              <span aria-hidden>·</span>
              <span data-timeline-workspace className="inline-flex min-w-0 items-center gap-1">
                <WorkspaceMark workspace={row.workspace} className="size-3 shrink-0" />
                <span className="truncate">{workspace}</span>
              </span>
            </>
          )}
        </div>
        {open && !compact && (
          <div data-timeline-items className="mt-1">
            <ItemList model={criticalModel(model)} foldDone={false} kbFocus={focus && focus !== headFocus ? focus : undefined} />
          </div>
        )}
      </div>
    </li>
  );
});
