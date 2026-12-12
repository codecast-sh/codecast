// The Completed timeline at the bottom of /priorities (lib/priorityTimeline
// completedTimeline): one header with this week's and this month's counts and
// a bar per day for the last seven, then a green spine down the rank column
// with a check node per completed priority (an ✕ for one the person closed
// unfinished), newest first under its local day. Each entry is its title (to
// its page) and ⋯ (Restore and Hide on hover for the owner), a meta line
// whose "N critical milestones" opens its critical list, and its polish milestones
// open beneath a POLISH x/y head that folds. Milestone lines are the list's
// own (PriorityBlock MilestoneRow), so a completed priority stays fully
// actionable: unchecking a critical milestone moves it back up into its
// ranked list on the same paint. Nothing here animates in a loop (the typing
// budget); a chevron turns once when pressed.
import { memo, useState, type CSSProperties } from "react";
import Link from "next/link";
import { ArrowUpLeft, Check, ChevronRight, EyeOff, X } from "lucide-react";
import { priorityHref } from "../../lib/priorities";
import type { ListLayout, PriorityModel } from "../../lib/priorityList";
import { RANK_COLUMN } from "../../lib/priorityList";
import { milestoneFocusKey, polishInOrder, rowFocusKey, type TimelineFolds } from "../../lib/priorityNav";
import { criticalLabel, durationLabel, type CompletedTimeline as Timeline } from "../../lib/priorityTimeline";
import { workspaceLabel } from "../../lib/prioritySections";
import { cn } from "../../lib/utils";
import { PriorityMenu, RowAct, hideFromTimeline } from "./controls";
import { usePriorityWrites } from "../../hooks/usePriorities";
import { KB_FOCUS } from "./glance";
import { MilestoneRow } from "./PriorityBlock";
import { OwnerFace } from "./PrioritySections";
import { WorkspaceMark } from "./PrioritiesToolbar";

const LABEL = "text-mark font-semibold uppercase tracking-wide tabular-nums text-sol-text-dim";
const GREEN = "var(--sol-green)";
/** A done milestone in the timeline reads finished: dimmed (MilestoneRow) and struck through. */
const STRIKE_DONE = "[&_li[data-done]_[data-milestone-title]]:line-through";
/** A small control: 24px on a mouse, 44px under a coarse pointer. */
const SMALL_CONTROL = "-ml-1 inline-flex min-h-6 items-center gap-1 rounded px-1 hover:bg-sol-bg-alt hover:text-sol-text [@media(pointer:coarse)]:min-h-11";

export function CompletedTimeline({ timeline, models, layout, faces, workspaces, workspaceNames, folds, onToggleCritical, onTogglePolish, focused, compact }: {
  timeline: Timeline;
  models: ReadonlyMap<string, PriorityModel>;
  layout: ListLayout;
  /** A teammate's priority is on the page: each entry shows its owner's face. */
  faces: boolean;
  /** More than one workspace is shown: each entry names its workspace. */
  workspaces: boolean;
  workspaceNames: Readonly<Record<string, string>>;
  folds: TimelineFolds;
  onToggleCritical: (shortId: string) => void;
  onTogglePolish: (shortId: string) => void;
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
      <div className={cn("relative pt-3", STRIKE_DONE)}>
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
                    criticalOpen={folds.criticalOpen.has(id)}
                    polishOpen={!folds.polishClosed.has(id)}
                    onToggleCritical={onToggleCritical}
                    onTogglePolish={onTogglePolish}
                    focus={focused && (focused === rowFocusKey(id) || focused.startsWith(milestoneFocusKey(id, ""))) ? focused : undefined}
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
const Entry = memo(function Entry({ model, critical, days, layout, newest, face, workspace, criticalOpen, polishOpen, onToggleCritical, onTogglePolish, focus, compact }: {
  model: PriorityModel;
  critical: number;
  days: number;
  layout: ListLayout;
  newest: boolean;
  face: boolean;
  workspace?: string;
  criticalOpen: boolean;
  polishOpen: boolean;
  onToggleCritical: (shortId: string) => void;
  onTogglePolish: (shortId: string) => void;
  /** The keyboard focus's key when this entry holds it (its own or one of its milestones'). */
  focus?: string;
  compact: boolean;
}) {
  const { row } = model;
  const wide = layout === "wide";
  const closed = row.status === "done" && !!row.abandoned;
  const headFocus = focus === rowFocusKey(row.short_id) ? focus : undefined;
  // Its milestone lists stay mounted once drawn and are hidden while Compact, as a list row's are (PriorityBlock).
  const [drawn, setDrawn] = useState(!compact);
  if (!compact && !drawn) setDrawn(true);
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
          {row.mine && row.status === "done" && <EntryActions row={row} />}
        </div>
        <div data-timeline-meta className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-meta tabular-nums text-sol-text-dim">
          {critical > 0 && (
            <>
              <button
                type="button"
                data-timeline-critical
                aria-expanded={criticalOpen}
                onClick={() => onToggleCritical(row.short_id)}
                className={cn(SMALL_CONTROL, "pr-0")}
              >
                {criticalLabel(critical)}
                <ChevronRight aria-hidden className={cn("size-3 transition-transform", criticalOpen && "rotate-90")} />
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
        {drawn && (
          <div data-timeline-milestones hidden={compact || undefined}>
            <EntryMilestones
              model={model}
              layout={layout}
              criticalOpen={criticalOpen}
              polishOpen={polishOpen}
              onTogglePolish={onTogglePolish}
              kbFocus={focus && focus !== headFocus ? focus : undefined}
            />
          </div>
        )}
      </div>
    </li>
  );
});

/** An owner's done or closed entry on hover (mouse only; the ⋯ holds both on touch): back into the ranked list, or off the timeline. */
function EntryActions({ row }: { row: PriorityModel["row"] }) {
  const writes = usePriorityWrites();
  return (
    <span data-timeline-actions className="ml-auto flex shrink-0 items-center opacity-0 focus-within:opacity-100 group-hover/head:opacity-100 [@media(hover:none)]:hidden">
      <RowAct label="Restore" act="restore" icon={<ArrowUpLeft className="size-3.5 shrink-0" />} onClick={() => writes.restore(row.short_id)} />
      <RowAct label="Hide from timeline" act="hide" icon={<EyeOff className="size-3.5 shrink-0" />} onClick={() => hideFromTimeline(writes, row)} />
    </span>
  );
}

/**
 * An entry's critical list (when opened) and its polish under its POLISH x/y
 * head. Memoized apart from the entry's head, so a change there (the newest
 * halo moving to another entry, the focus on the head) re-renders no line.
 */
const EntryMilestones = memo(function EntryMilestones({ model, layout, criticalOpen, polishOpen, onTogglePolish, kbFocus }: {
  model: PriorityModel;
  layout: ListLayout;
  criticalOpen: boolean;
  polishOpen: boolean;
  onTogglePolish: (shortId: string) => void;
  /** The keyboard focus's key when it is on one of these milestones. */
  kbFocus?: string;
}) {
  const id = model.row.short_id;
  const critical = model.milestones.filter((m) => m.tier === "critical");
  // Open ones first, live with their marks and Start; the done ones after, struck through.
  const polish = polishInOrder(model.milestones);
  const line = (m: (typeof model.milestones)[number]) => (
    <MilestoneRow key={m.key} model={model} m={m} layout={layout} kbFocus={kbFocus === milestoneFocusKey(id, m.key) ? kbFocus : undefined} />
  );
  return (
    <>
      {criticalOpen && critical.length > 0 && <ul data-timeline-critical-list className="mt-1">{critical.map(line)}</ul>}
      {polish.length > 0 && (
        <div data-timeline-polish className="mt-1.5 border-l-2 border-sol-border pl-2.5">
          <button
            type="button"
            data-section="polish"
            aria-expanded={polishOpen}
            onClick={() => onTogglePolish(id)}
            className={cn(SMALL_CONTROL, LABEL)}
          >
            Polish <span className="font-normal">{polish.filter((m) => m.done).length}/{polish.length}</span>
            <ChevronRight aria-hidden className={cn("size-3 transition-transform", polishOpen && "rotate-90")} />
          </button>
          {polishOpen && <ul data-section-open="polish">{polish.map(line)}</ul>}
        </div>
      )}
    </>
  );
});
