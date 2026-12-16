// One priority on /priorities: its rank, its title, and its ten days of
// typing, with its actions (New session, Mark done, Close, ⋯) over the strip's
// end on hover (the ⋯ alone after the title on touch); then every open item
// and its done ones folded (Items). On a desktop list the owner's
// rank is a drag handle (arrow keys step it); the owner double-clicks the
// title to rename it. A sleeping one says when it wakes. On its owner's row
// of a priority a session runs, the title opens that session, which shows
// among the work only while it needs you (workModel); its goal sits under the
// title (PriorityGoalLine).
import { memo, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import Link from "next/link";
import { isOpenPriority } from "@codecast/shared/contracts/priorities";
import { pastBadge, priorityHref, rankProvenance, wakesLabel, type PriorityRow } from "../../lib/priorities";
import { isSleeping } from "../../lib/priorityFilters";
import type { ListLayout, PriorityModel } from "../../lib/priorityList";
import { TOUCH_AREA, workModel } from "../../lib/priorityList";
import { durationLabel, ongoingDays } from "../../lib/priorityTimeline";
import { cn } from "../../lib/utils";
import { useMountEffect } from "../../hooks/useMountEffect";
import { usePriorityWrites } from "../../hooks/usePriorities";
import { usePriorityHandicap } from "../../hooks/usePriorityHandicaps";
import { handicapText } from "../../store/priorityOrder";
import { DayStrip } from "./parts";
import { WorkspaceMark } from "./PrioritiesToolbar";
import { ItemList } from "./Items";
import { PriorityGoalLine } from "./PriorityGoalLine";
import { RANK_FILL, RANK_INK } from "../../lib/priorities";
import { Mark } from "../Mark";
import { PriorityMenu, PriorityRowActions, TitleInput } from "./controls";
import { ClearFinished } from "./ItemActions";
import { HEAD_ACTIONS } from "./hoverActions";
import { KB_FOCUS, ON_STAGE } from "./glance";
import { useSidebarFocusIn } from "../../hooks/useSidebarFocusId";
import { OwnerFace } from "./PrioritySections";
import { rowFocusKey } from "../../lib/priorityNav";

/**
 * A desktop drag of the owner's rank (PrioritiesView): this row's part in it.
 * It names no row (the callbacks take the row), so rows in the same part
 * share one object and a drag re-renders only the rows whose part moved.
 */
export type RankDrag = {
  /** This row is the one being dragged. */
  dragging: boolean;
  /** A drag of one of this owner's other priorities is under way: this row takes a drop. */
  accepts: boolean;
  /** Where the dragged one would land against this row. */
  over: "before" | "after" | null;
  start: (row: PriorityRow) => void;
  end: () => void;
  hover: (row: PriorityRow, after: boolean) => void;
  drop: (row: PriorityRow, after: boolean) => void;
};

const lowerHalf = (e: DragEvent<HTMLElement>) => {
  const r = e.currentTarget.getBoundingClientRect();
  return e.clientY > r.top + r.height / 2;
};

/** The rank in a filled cyan disc, the size of a Completed entry's node (timelineParts TimelineNode). Its fill is every rank badge's (lib/priorities RANK_FILL). */
const RANK_BADGE = cn("inline-grid shrink-0 place-items-center rounded-full px-[2px] text-mark font-semibold leading-none tabular-nums", RANK_FILL);
const RANK_SIZE = { wide: "h-4 min-w-4", phone: "h-3.5 min-w-3.5" } as const;



/**
 * Memoized: every prop is stable while its row has nothing new to draw
 * (PrioritiesView keeps each row's model, the days, the lookups and the drag
 * parts), so a render of the page re-renders only the rows that changed.
 */
export const PriorityBlock = memo(function PriorityBlock({ model, layout, days, todayIndex, peak, typingPending, drag, compact, face, focus, mark }: {
  /** Rows from several workspaces share the list with no workspace heading: its workspace's mark ends the head, the last thing a narrow row keeps. */
  mark?: boolean;
  model: PriorityModel;
  layout: ListLayout;
  days: readonly string[];
  todayIndex: number;
  /** The busiest day across every row: all strips share it. */
  peak: number;
  /** The typing per day has not arrived: the strip draws its baseline (DayStrip pending). */
  typingPending?: boolean;
  /** Set on the owner's own active rows of a desktop list. */
  drag?: RankDrag;
  /** One line: the head alone, no items. */
  compact?: boolean;
  /** The owner's face after the rank (Workspace grouping). */
  face?: boolean;
  /** The keyboard focus's key when this row holds it: the row's own (`row:<id>`) or one of its items' (`it:<id>/<item>`). */
  focus?: string;
}) {
  const { row } = model;
  const headFocus = focus === rowFocusKey(row.short_id) ? focus : undefined;
  // The priority's own session open on the stage: its head is lit as the sidebar lights that session's row.
  const lit = !!useSidebarFocusIn((id) => id === model.session?.id);
  const wide = layout === "wide";
  // Past: off the open list (an evaluating one is still open work, drawn as an active one with no rank).
  const past = !isOpenPriority(row);
  const sleeping = isSleeping(row);
  const pending = !!row.correction_pending;
  const [renaming, setRenaming] = useState(false);
  // Items stay mounted once drawn and are hidden while compact: Compact off then shows them without building every
  // row again (ItemList is memoized, so the press re-renders none of them). A display:none subtree adds nothing to the
  // row's height, so the size content-visibility remembers for a compact row is its head's.
  const [drawn, setDrawn] = useState(!compact);
  if (!compact && !drawn) setDrawn(true);
  // The row's own style never changes with Compact: in Chrome any change to a drawn row's style (even its outline
  // colour) restyles much of its subtree, ~55 elements a row, 30-45 ms over a screen of rows. So the extra spacing a
  // full row has lives in a spacer and the items' wrap, and the size an undrawn row reserves is the one it mounted
  // with (a drawn row remembers its own height anyway).
  const [mountedCompact] = useState(compact);
  // The ranks its workspace moves down this hour, which a mod publishes: "+3" beside the rank, as the inbox's chip shows it.
  const handicap = usePriorityHandicap(row.workspace);
  // Inside the title's own text, so it sits on the first line and a wrapped title runs on beneath it; inline-block keeps
  // the link's hover underline and weight off it. Its 4px only inside the link: beside the rename input it is a flex item,
  // spaced by the row's gap, so the title does not move when renaming starts.
  const handicapMark = row.rank != null && !!handicap
    ? <span data-priority-handicap={handicap} title={`${handicapText(handicap)} for the hour`} className="inline-block text-meta [a>&]:mr-1 font-normal tabular-nums text-sol-text-dim">{handicapText(handicap)}</span>
    : null;
  return (
    <li
      data-priority={row.short_id}
      data-status={row.status}
      data-dragging={drag?.dragging || undefined}
      onDragOver={drag?.accepts ? (e) => { e.preventDefault(); e.dataTransfer.dropEffect = "move"; drag.hover(row, lowerHalf(e)); } : undefined}
      onDrop={drag?.accepts ? (e) => { e.preventDefault(); drag.drop(row, lowerHalf(e)); } : undefined}
      // A row off screen skips its style, layout and paint (content-visibility), sized by its last drawn height, else a
      // typical row's; its containment clips paint at the row's edge, so a touch area or focus ring past the edge keeps 12px.
      className={cn(
        "relative list-none pb-1 [content-visibility:auto] [overflow-clip-margin:12px]",
        mountedCompact ? "[contain-intrinsic-size:auto_44px]" : wide ? "[contain-intrinsic-size:auto_136px]" : "[contain-intrinsic-size:auto_160px]",
        drag?.dragging && "opacity-40",
      )}
    >
      {/* Inside the row's box: its containment clips anything drawn past its edge, and the next row paints over it. */}
      {drag?.over && <span aria-hidden data-drop-at={drag.over} className={cn("pointer-events-none absolute inset-x-0 z-10 h-0.5 rounded-full bg-sol-blue", drag.over === "before" ? "top-0" : "bottom-0")} />}
      {/* 12px over every head: a full row's 8px bottom is the row's 4 and the wrap's 4, a compact row's the row's 4, so
          compact rows sit 16px apart as Completed entries do. Its top border is the rule between full rows, over a row that
          follows another (PrioritySections draws one flat list); a compact list has none, as the Completed timeline. The
          rule toggles on this leaf, never on the row (above). */}
      <div aria-hidden data-row-spacer data-ruled={!compact || undefined} className="h-3 border-sol-border/50 [[data-priority]+[data-priority]>&[data-ruled]]:border-t" />
      {/* A phone-width list draws no day strip: its title takes the room, wrapping when it does not fit. */}
      <div data-priority-head data-kb-focus={headFocus} data-active={lit || undefined} className={cn("group/head relative grid items-center gap-x-2", headFocus && KB_FOCUS, lit && cn("-mx-1.5 -my-1 rounded-control px-1.5 py-1", ON_STAGE), face
        ? (wide ? "grid-cols-[20px_24px_minmax(0,1fr)_auto]" : mark ? "grid-cols-[16px_24px_minmax(0,1fr)_auto]" : "grid-cols-[16px_24px_minmax(0,1fr)]")
        : (wide ? "grid-cols-[20px_minmax(0,1fr)_auto]" : mark ? "grid-cols-[16px_minmax(0,1fr)_auto]" : "grid-cols-[16px_minmax(0,1fr)]"))}>
        <Rank row={row} drag={drag} layout={layout} />
        {face && <span data-priority-face className="flex justify-center"><OwnerFace row={row} /></span>}
        <span className="flex min-w-0 items-center gap-1">
          <span data-head-title className="flex min-w-0 flex-1 items-center gap-1">
            {renaming ? (
              <>
                {handicapMark}
                <PriorityTitleInput row={row} onDone={() => setRenaming(false)} className={wide ? "font-semibold sm:text-body" : "font-semibold"} />
              </>
            ) : (
              <PriorityTitleLink
                row={row}
                lead={handicapMark}
                href={model.session?.href}
                onRename={() => setRenaming(true)}
                // Under a coarse pointer 13px above and below an 18px line make it a 44px target, and never less. A title is whole, wrapping when it does not fit; Compact keeps every title to one line.
                className={cn("min-w-0 font-semibold text-sol-text decoration-sol-text-dim/50 hover:underline [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:py-[13px]", compact ? "truncate" : "whitespace-normal break-words", wide ? "text-body" : "text-ui", past && "text-sol-text-muted")}
              />
            )}
            {past && <span data-past className="shrink-0 whitespace-nowrap text-meta text-sol-text-dim">{pastBadge(row)}</span>}
            {sleeping && row.snoozed_until != null && <span data-wakes className="shrink-0 whitespace-nowrap text-meta text-sol-text-dim">{wakesLabel(row.snoozed_until, Date.now())}</span>}
            {pending && <PendingMark />}
          </span>
          {/* Compact, how long an active one has run, at the head's end as a Completed entry's days (hover actions cover it). */}
          {compact && !past && (
            <span data-priority-days className="shrink-0 whitespace-nowrap pl-3 text-meta tabular-nums text-sol-text-dim">{durationLabel(ongoingDays(row, Date.now()))}</span>
          )}
          {!renaming && (
            <span data-head-actions className={HEAD_ACTIONS}>
              {row.mine && !past && <ClearFinished model={model} />}
              <PriorityRowActions row={row} />
              <PriorityMenu row={row} openPage={!!model.session} onRename={() => setRenaming(true)} />
            </span>
          )}
        </span>
        {mark ? (
          // The workspace's mark last, right of the strip: the last thing a narrow row keeps.
          <span data-head-end className="flex items-center gap-1">
            {wide && <DayStrip counts={model.counts} days={days} todayIndex={todayIndex} peak={peak} pending={typingPending} className="[@container(max-width:16rem)]:hidden" />}
            <span data-head-mark className="flex w-6 shrink-0 justify-end"><WorkspaceMark workspace={row.workspace} className="size-3.5" /></span>
          </span>
        ) : wide && <DayStrip counts={model.counts} days={days} todayIndex={todayIndex} peak={peak} pending={typingPending} className="[@container(max-width:16rem)]:hidden" />}
      </div>
      {drawn && (
        <div data-items-wrap hidden={compact || undefined} className={cn(wide ? "ml-[28px] mt-1 pb-1" : "ml-[24px] mt-1 pb-1", "empty:hidden")}>
          <PriorityGoalLine row={row} session={model.session?.href} />
          <ItemList model={workModel(model)} kbFocus={headFocus ? undefined : focus} />
        </div>
      )}
    </li>
  );
});

/**
 * The rank, with who placed it on hover ("ranked by AI" or "you placed it";
 * the row's ⋯ says it too, for a finger). On the owner's desktop list it is a
 * drag handle, and the arrow keys step it.
 */
function Rank({ row, drag, layout }: { row: PriorityRow; drag?: RankDrag; layout: ListLayout }) {
  const writes = usePriorityWrites();
  // A step down moves this row's <li> in the DOM, and Chrome drops the focus of an element moved that way: put it back once the move paints.
  const stepped = useRef(false);
  useLayoutEffect(() => {
    if (!stepped.current) return;
    stepped.current = false;
    document.querySelector<HTMLElement>(`[data-rank-handle="${row.short_id}"]`)?.focus();
  }, [row.rank, row.short_id]);
  const why = rankProvenance(row);
  const said = row.rank == null ? undefined : `#${row.rank}${why ? ` · ${why}` : ""}`;
  // The rank element is the badge itself (no node inside it), centred in its column.
  const badge = cn(RANK_BADGE, RANK_SIZE[layout], "justify-self-center");
  // An evaluating one left the ranking: the rank's disc as an empty ring, so its row keeps the column's mark without claiming a place.
  if (row.status === "evaluating") {
    return <Mark id="priority.evaluating" className="justify-self-center"><span data-evaluating-ring className={cn("block rounded-full border-[1.5px] border-current opacity-80", RANK_SIZE[layout], RANK_INK)} /></Mark>;
  }
  if (!drag || row.rank == null) return <span className={row.rank == null ? undefined : badge} title={said} data-rank={row.rank ?? undefined} data-rank-source={row.rank == null ? undefined : row.rank_source}>{row.rank ?? ""}</span>;
  return (
    <button
      type="button"
      draggable
      data-rank-handle={row.short_id}
      data-rank={row.rank}
      data-rank-source={row.rank_source}
      title={`${said}. Drag to move, or use the arrow keys.`}
      aria-label={`Rank ${row.rank}, ${why}: drag to move, or use the arrow keys`}
      onDragStart={(e) => { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", row.short_id); drag.start(row); }}
      onDragEnd={drag.end}
      onKeyDown={(e) => {
        if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
        e.preventDefault();
        stepped.current = true;
        writes.move(row.short_id, e.key === "ArrowUp" ? "up" : "down");
        // At either end nothing moves: the flag must not linger for some later change of rank.
        requestAnimationFrame(() => { stepped.current = false; });
      }}
      className={cn(badge, TOUCH_AREA, "cursor-grab hover:brightness-110 active:cursor-grabbing")}
    >
      {row.rank}
    </button>
  );
}

/** A second click inside this long cancels the first's navigation: the pair is a double-click (a slow one too; macOS allows ~500ms). */
const DOUBLE_CLICK_MS = 400;

/**
 * The priority's title on the list: a real link to its page (or `href`, its
 * own session, on its owner's row of a priority a session runs), which the owner
 * also double-clicks to rename. So the owner's plain click waits
 * DOUBLE_CLICK_MS before it navigates, and a second click inside that cancels
 * it. A modified or middle click, a keyboard Enter (a click with no
 * pointer count) and a tap (touch renames through the ⋯) navigate at once,
 * as any link does. The deferred navigation re-clicks the link, so it routes
 * as every link click does.
 */
function PriorityTitleLink({ row, href, lead, onRename, className }: { row: PriorityRow; href?: string; lead?: ReactNode; onRename: () => void; className: string }) {
  const pendingNav = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The deferred click, let through to the link's own navigation.
  const passing = useRef(false);
  // The pointer that pressed it: a click event does not say so everywhere.
  const pointer = useRef<string | null>(null);
  const cancel = () => {
    if (pendingNav.current) clearTimeout(pendingNav.current);
    pendingNav.current = null;
  };
  useMountEffect(() => cancel);
  return (
    <Link
      href={href ?? priorityHref(row.short_id)}
      data-priority-title
      data-opens={href ? "session" : "page"}
      data-rename-return
      title={row.title}
      onClick={row.mine ? (e) => {
        if (passing.current) { passing.current = false; return; }
        const touch = ((e.nativeEvent as PointerEvent).pointerType || pointer.current) === "touch";
        if (touch || e.detail === 0 || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        cancel();
        if (e.detail > 1) return;
        const link = e.currentTarget;
        pendingNav.current = setTimeout(() => {
          pendingNav.current = null;
          passing.current = true;
          link.click();
          passing.current = false;
        }, DOUBLE_CLICK_MS);
      } : undefined}
      onPointerDown={row.mine ? (e) => { pointer.current = e.pointerType; } : undefined}
      onDoubleClick={row.mine ? (e) => { e.preventDefault(); cancel(); onRename(); } : undefined}
      className={className}
    >
      {lead}
      {row.title}
    </Link>
  );
}

/** The priority's title being renamed in place, on the list and on its page: Enter or leaving saves, Escape takes it back. */
export function PriorityTitleInput({ row, onDone, className }: { row: Pick<PriorityRow, "short_id" | "title">; onDone: () => void; className?: string }) {
  const writes = usePriorityWrites();
  return (
    <TitleInput
      title={row.title}
      label="Priority title"
      className={className}
      onDone={(next) => { onDone(); if (next) writes.renamePriority(row.short_id, next); }}
    />
  );
}

/** "correction pending": the person's correction waits for the next pass. */
function PendingMark() {
  return <span data-correction-pending title="Your correction waits for the next pass" className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-mark text-sol-text-dim"><i aria-hidden className="block size-[5px] rounded-full border border-sol-text-dim" />correction pending</span>;
}
