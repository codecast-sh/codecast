// The Completed timeline at the bottom of /priorities (lib/priorityTimeline
// completedTimeline): one header with a bar per day for the last seven
// (where the rows draw their day strips), then a green spine down the rank column
// with a check node per completed priority (an ✕ for one the person closed
// unfinished), newest first under its local week ("W50: Dec 6 – 12"). Each
// entry is one line: its title (to its page), its hover actions (a chevron
// that expands it, Restore and Hide for the owner, ⋯), then at the right edge
// its workspace's mark (when several are shown) and how many days it took,
// flush right. Expanded, whatever it left open (lib/priorityList
// leftoverModel: open items off the critical path) follows, drawn quiet in
// the list's own lines (components/priorities/Items); the last week's entries
// start open unless closed unfinished, the rest folded (lib/priorityTimeline startsOpen). The titles are muted and regular weight, as everything here is
// quiet (timelineParts): it must not pull the eye from the open priorities.
// Nothing here animates in a loop (the typing budget).
import { memo } from "react";
import { ChevronRight } from "lucide-react";
import Link from "next/link";
import { priorityHref } from "../../lib/priorities";
import type { ListLayout, PriorityModel } from "../../lib/priorityList";
import { RANK_COLUMN, leftoverModel, sessionHeldBy } from "../../lib/priorityList";
import { itemFocusKey, rowFocusKey } from "../../lib/priorityNav";
import { completedAt, durationLabel, type CompletedTimeline as Timeline } from "../../lib/priorityTimeline";
import { workspaceLabel } from "../../lib/prioritySections";
import { cn } from "../../lib/utils";
import { PriorityMenu, RowAct, TimelineEntryActions } from "./controls";
import { ClearFinished } from "./ItemActions";
import { HEAD_ACTIONS, ICON, TOUCH_CHEVRON } from "./hoverActions";
import { KB_FOCUS } from "./glance";
import { ItemList } from "./Items";
import { OwnerFace } from "./PrioritySections";
import { WorkspaceMark } from "./PrioritiesToolbar";
import { TimelineDayLabel, TimelineHeader, TimelineNode, TimelineSpine } from "./timelineParts";

export function CompletedTimeline({ timeline, models, layout, faces, workspaces, workspaceNames, focused, lit, compact, open, onToggle }: {
  timeline: Timeline;
  models: ReadonlyMap<string, PriorityModel>;
  layout: ListLayout;
  /** A teammate's priority is on the page: each entry shows its owner's face. */
  faces: boolean;
  /** More than one workspace is shown: each entry names its workspace. */
  workspaces: boolean;
  workspaceNames: Readonly<Record<string, string>>;
  /** The keyboard focus's key (usePriorityFocus). */
  focused: string | null;
  /** The session the sidebar lights (useSidebarFocusId): an entry's leftover line lights when it is that session. */
  lit: string | null;
  /** One line per priority: the head alone. */
  compact: boolean;
  /** The entries expanded, by short id: each draws its leftovers. */
  open: ReadonlySet<string>;
  onToggle: (id: string) => void;
}) {
  if (timeline.count === 0) return null;
  const newest = timeline.weeks[0].entries[0].row.short_id;
  return (
    // The same ~35px from the text above as a Stashed or Sleeping fold keeps from the list (PrioritySections PastFold).
    <section data-completed-timeline aria-label="History" className="mt-5">
      <TimelineHeader timeline={timeline} layout={layout} />
      <div className="relative pt-3">
        <TimelineSpine layout={layout} />
        {timeline.weeks.map((week) => (
          <div key={week.key} data-timeline-week={week.key}>
            <TimelineDayLabel label={week.label} layout={layout} face={faces} />
            <ol>
              {week.entries.map((e) => {
                const m = models.get(e.row.short_id);
                const id = e.row.short_id;
                return m && (
                  <Entry
                    key={id}
                    model={m}
                    days={e.days}
                    layout={layout}
                    newest={id === newest}
                    face={faces}
                    workspace={workspaces ? workspaceLabel(e.row.workspace, workspaceNames) : undefined}
                    focus={focused && (focused === rowFocusKey(id) || focused.startsWith(itemFocusKey(id, ""))) ? focused : undefined}
                    lit={sessionHeldBy(m, lit)}
                    compact={compact}
                    open={open.has(id)}
                    onToggle={onToggle}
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

/** The day it completed, on hover of its days: "Wed, Dec 9". */
const COMPLETED_ON = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" });

/**
 * One completed priority. Memoized: every prop is stable while its row has
 * nothing new to draw (the page keeps each row's model), so a render of the
 * page re-renders only the entries that changed.
 */
const Entry = memo(function Entry({ model, days, layout, newest, face, workspace, focus, lit, compact, open, onToggle }: {
  model: PriorityModel;
  days: number;
  layout: ListLayout;
  newest: boolean;
  face: boolean;
  workspace?: string;
  /** The keyboard focus's key when this entry holds it (its own or one of its items'). */
  focus?: string;
  /** The session the sidebar lights, passed only when this entry holds it. */
  lit?: string;
  compact: boolean;
  /** Its leftovers are drawn. */
  open: boolean;
  onToggle: (id: string) => void;
}) {
  const { row } = model;
  const wide = layout === "wide";
  const closed = row.status === "done" && !!row.abandoned;
  const headFocus = focus === rowFocusKey(row.short_id) ? focus : undefined;
  const leftovers = leftoverModel(model);
  const hasLeftovers = leftovers.open.length > 0 || leftovers.low.length > 0;
  return (
    <li
      data-timeline-entry={row.short_id}
      data-status={row.status}
      // Off screen it skips style, layout and paint (as a list row does); the margin keeps the halo and focus ring.
      className={cn(RANK_COLUMN[layout], "pb-4 [content-visibility:auto] [contain-intrinsic-size:auto_96px] [overflow-clip-margin:12px]")}
    >
      <span className="flex justify-center pt-[3px]">
        <TimelineNode closed={closed} newest={newest} layout={layout} />
      </span>
      <div className="min-w-0">
        <div data-timeline-head data-kb-focus={headFocus} className={cn("group/head relative flex min-w-0 items-center gap-1.5", headFocus && KB_FOCUS)}>
          {face && <OwnerFace row={row} />}
          <Link
            href={priorityHref(row.short_id)}
            data-priority-title
            title={row.title}
            className={cn("min-w-0 text-sol-text-muted decoration-sol-text-dim/50 hover:text-sol-text hover:underline [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:py-[13px]", "break-words", wide ? "text-body" : "text-ui")}
          >
            {row.title}
          </Link>
          {/* On a mouse, over the days at the right edge (the list row's cluster over its strip); on a touch screen the chevron and ⋯ alone, after the title. */}
          <span data-head-actions className={HEAD_ACTIONS}>
            {hasLeftovers && !compact && (
              <RowAct
                label={open ? "Collapse" : "Expand"}
                act="expand"
                icon={<ChevronRight className={cn(ICON, "transition-transform", open && "rotate-90")} />}
                onClick={() => onToggle(row.short_id)}
                className={TOUCH_CHEVRON}
              />
            )}
            {row.mine && <ClearFinished model={leftovers} />}
            {row.mine && row.status === "done" && <TimelineEntryActions row={row} />}
            <PriorityMenu row={row} />
          </span>
          {/* At the right edge, as the items' lines end: the days, then the workspace's mark (several shown) last, as a list row's head. */}
          <span data-timeline-end className="ml-auto flex shrink-0 items-center gap-1 pl-3">
            <span data-timeline-days title={COMPLETED_ON.format(completedAt(row))} className="whitespace-nowrap text-meta tabular-nums text-sol-text-dim">{durationLabel(days)}</span>
            {workspace && <span data-timeline-workspace title={workspace} className="flex w-6 justify-end"><WorkspaceMark workspace={row.workspace} className="size-3.5" /></span>}
          </span>
        </div>
        {hasLeftovers && open && (
          // Compact hides them without unmounting, as a row's items (PriorityBlock data-items-wrap).
          <div data-timeline-leftovers hidden={compact || undefined} className="mt-0.5">
            <ItemList model={leftovers} page quiet lit={lit} kbFocus={focus && focus !== headFocus ? focus : undefined} />
          </div>
        )}
      </div>
    </li>
  );
});
