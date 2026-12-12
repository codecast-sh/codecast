// One priority on /priorities: its rank, its title, and its ten days of
// typing, with its actions (Snooze, Defer, Stash, Close, ⋯) over the strip's
// end on hover (the ⋯ alone after the title on touch); then its open
// critical milestones, each with its state mark in the box column
// (components/priorities/parts), then its polish and done ones when the
// Filter menu's Show turns them on (lib/priorityNav listedMilestones). A milestone
// opens in place to everything it is connected to (Connected); its ⋯ holds
// Done/Undone and the rest of the owner's controls (controls), and a
// double-click on its title renames it. The owner's rank is a drag handle
// (arrow keys step it). A sleeping one says when it wakes.
import { memo, useLayoutEffect, useRef, useState, type DragEvent } from "react";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { pastBadge, priorityHref, rankProvenance, wakesLabel, type PriorityRow } from "../../lib/priorities";
import { isSleeping } from "../../lib/priorityFilters";
import type { ListLayout, MilestoneModel, PriorityModel } from "../../lib/priorityList";
import type { MilestoneFacet } from "../../lib/priorityFilters";
import { TOUCH_AREA, milestonesByState } from "../../lib/priorityList";
import { cn } from "../../lib/utils";
import { useMountEffect } from "../../hooks/useMountEffect";
import { usePriorityWrites } from "../../hooks/usePriorities";
import { DayStrip, MilestoneStateMark } from "./parts";
import { Connected } from "./Connected";
import { LooksDone, MilestoneMenu, MilestoneTitleInput, PriorityMenu, PriorityRowActions } from "./controls";
import { KB_FOCUS } from "./glance";
import { OwnerFace } from "./PrioritySections";
import { listedMilestones, milestoneFocusKey, rowFocusKey } from "../../lib/priorityNav";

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

const C_RANK = "text-center text-ui tabular-nums text-sol-text-dim";

/** A title on one line on a mouse; under a coarse pointer it wraps onto a second, since nothing there hovers for the rest. */
const COARSE_WRAP = "[@media(pointer:coarse)]:line-clamp-2 [@media(pointer:coarse)]:whitespace-normal";

/*
 * On a mouse the head's actions show on hover, right-justified over the day strip's end (the session card's
 * CardHoverToolbar): a ground that fades in from transparent hides the strip and any title under them, so nothing
 * readable sits beneath a button. A touch screen shows the ⋯ alone, always, in its own room after the title.
 */
// Whole class names, so Tailwind finds each one in the source.
const HEAD_ACTIONS = [
  "flex shrink-0 items-center gap-0.5",
  "[@media(hover:hover)_and_(pointer:fine)]:absolute",
  "[@media(hover:hover)_and_(pointer:fine)]:inset-y-0",
  "[@media(hover:hover)_and_(pointer:fine)]:right-0",
  // Over the strip, which is positioned too and comes after it.
  "[@media(hover:hover)_and_(pointer:fine)]:z-10",
  "[@media(hover:hover)_and_(pointer:fine)]:pl-10",
  "[@media(hover:hover)_and_(pointer:fine)]:pointer-events-none",
  "[@media(hover:hover)_and_(pointer:fine)]:[&_button]:pointer-events-auto",
  "[@media(hover:hover)_and_(pointer:fine)]:bg-[linear-gradient(to_right,transparent,var(--sol-bg)_2.5rem)]",
  "[@media(hover:hover)_and_(pointer:fine)]:opacity-0",
  "[@media(hover:hover)_and_(pointer:fine)]:group-hover/head:opacity-100",
  "[@media(hover:hover)_and_(pointer:fine)]:focus-within:opacity-100",
  "[@media(hover:hover)_and_(pointer:fine)]:has-[[data-state=open]]:opacity-100",
].join(" ");
const LINE_TAIL_FLOAT = "[@media(hover:hover)_and_(pointer:fine)]:absolute [@media(hover:hover)_and_(pointer:fine)]:inset-y-0 [@media(hover:hover)_and_(pointer:fine)]:right-1.5";
/** Fades the title under the line's tail: the ⋯ and chevron (42px) on the owner's line, the chevron alone on a teammate's. */
const LINE_FADE = "[@media(hover:hover)_and_(pointer:fine)]:group-hover/line:[mask-image:linear-gradient(to_left,transparent_2.75rem,black_4.5rem)] [@media(hover:hover)_and_(pointer:fine)]:group-has-[[data-milestone-menu][data-state=open]]/line:[mask-image:linear-gradient(to_left,transparent_2.75rem,black_4.5rem)] [@media(hover:hover)_and_(pointer:fine)]:group-has-[[data-milestone-menu]:focus-visible]/line:[mask-image:linear-gradient(to_left,transparent_2.75rem,black_4.5rem)]";
const LINE_FADE_CHEVRON = "[@media(hover:hover)_and_(pointer:fine)]:group-hover/line:[mask-image:linear-gradient(to_left,transparent_1.25rem,black_2.5rem)]";

/**
 * Memoized: every prop is stable while its row has nothing new to draw
 * (PrioritiesView keeps each row's model, the days, the lookups and the drag
 * parts), so a render of the page re-renders only the rows that changed.
 */
export const PriorityBlock = memo(function PriorityBlock({ model, layout, days, todayIndex, peak, typingPending, drag, compact, face, dim, focus, showDone, showPolish }: {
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
  /** One line: the head alone, no milestones. */
  compact?: boolean;
  /** The owner's face after the rank (Workspace grouping), in the column the milestones' state marks use. */
  face?: boolean;
  /** A milestone-state filter is on: milestones in none of these states are dimmed, still listed. */
  dim?: readonly MilestoneFacet[];
  /** The keyboard focus's key when this row holds it: the row's own (`row:<id>`) or one of its milestones' (`ms:<id>/<step>`). */
  focus?: string;
  /** Done and Polish milestones show (the Filter menu's Show rows); off, they are not drawn. */
  showDone?: boolean;
  showPolish?: boolean;
}) {
  const { row } = model;
  const headFocus = focus === rowFocusKey(row.short_id) ? focus : undefined;
  const wide = layout === "wide";
  const past = row.status !== "active";
  const sleeping = isSleeping(row);
  // The row's own correction, when no milestone line carries it.
  const pending = row.correction_pending && !model.milestones.some((m) => m.correctionPending);
  const [renaming, setRenaming] = useState(false);
  // Milestones stay mounted once drawn and are hidden while compact: Compact off then shows them without building every
  // row again (Milestones is memoized, so the press re-renders none of them). A display:none subtree adds nothing to the
  // row's height, so the size content-visibility remembers for a compact row is its head's.
  const [drawn, setDrawn] = useState(!compact);
  if (!compact && !drawn) setDrawn(true);
  // The row's own style never changes with Compact: in Chrome any change to a drawn row's style (even its outline
  // colour) restyles much of its subtree, ~55 elements a row, 30-45 ms over a screen of rows. So the extra spacing a
  // full row has lives in a spacer and the milestones' wrap, and the size an undrawn row reserves is the one it mounted
  // with (a drawn row remembers its own height anyway).
  const [mountedCompact] = useState(compact);
  return (
    <li
      data-priority={row.short_id}
      data-status={row.status}
      data-dragging={drag?.dragging || undefined}
      onDragOver={drag?.accepts ? (e) => { e.preventDefault(); e.dataTransfer.dropEffect = "move"; drag.hover(row, lowerHalf(e)); } : undefined}
      onDrop={drag?.accepts ? (e) => { e.preventDefault(); drag.drop(row, lowerHalf(e)); } : undefined}
      // The rule between rows is the top border of a row that follows another (PrioritySections draws one flat list).
      // A row off screen skips its style, layout and paint (content-visibility), sized by its last drawn height, else a
      // typical row's; its containment clips paint at the row's edge, so a touch area or focus ring past the edge keeps 12px.
      className={cn(
        "relative list-none border-sol-border/50 py-1 [[data-priority]+&]:border-t [content-visibility:auto] [overflow-clip-margin:12px]",
        mountedCompact ? "[contain-intrinsic-size:auto_36px]" : wide ? "[contain-intrinsic-size:auto_136px]" : "[contain-intrinsic-size:auto_160px]",
        drag?.dragging && "opacity-40",
      )}
    >
      {/* Inside the row's box: its containment clips anything drawn past its edge, and the next row paints over it. */}
      {drag?.over && <span aria-hidden data-drop-at={drag.over} className={cn("pointer-events-none absolute inset-x-0 z-10 h-0.5 rounded-full bg-sol-blue", drag.over === "before" ? "top-0" : "bottom-0")} />}
      {/* A full row's 12px top (4 of the row's own, 8 here); its 8px bottom is the row's 4 and the wrap's 4. */}
      <div aria-hidden data-row-spacer hidden={compact || undefined} className="h-2" />
      {/* Where the list is too narrow for any day (rowDayHide), the strip's column and its gap go too, and the title takes the room. */}
      <div data-priority-head data-kb-focus={headFocus} className={cn("group/head relative grid items-center gap-x-2", headFocus && KB_FOCUS, face
        ? (wide ? "grid-cols-[20px_24px_minmax(0,1fr)_auto]" : "grid-cols-[16px_24px_minmax(0,1fr)_auto] [@container(max-width:16rem)]:grid-cols-[16px_24px_minmax(0,1fr)]")
        : (wide ? "grid-cols-[20px_minmax(0,1fr)_auto]" : "grid-cols-[16px_minmax(0,1fr)_auto] [@container(max-width:16rem)]:grid-cols-[16px_minmax(0,1fr)]"))}>
        <Rank row={row} drag={drag} />
        {face && <span data-priority-face className="flex justify-center"><OwnerFace row={row} /></span>}
        <span className="flex min-w-0 items-center gap-1">
          <span data-head-title className="flex min-w-0 flex-1 items-center gap-1">
            {renaming ? (
              <PriorityTitleInput row={row} onDone={() => setRenaming(false)} className={wide ? "font-semibold sm:text-body" : "font-semibold"} />
            ) : (
              <PriorityTitleLink
                row={row}
                onRename={() => setRenaming(true)}
                // Under a coarse pointer 13px above and below an 18px line make it a 44px target, and never less. Compact keeps every title to one line.
                className={cn("min-w-0 font-semibold text-sol-text decoration-sol-text-dim/50 hover:underline [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:py-[13px]", wide ? cn("truncate text-body", !compact && COARSE_WRAP) : cn(compact ? "truncate" : "line-clamp-2", "text-ui"), past && "text-sol-text-muted")}
              />
            )}
            {past && <span data-past className="shrink-0 whitespace-nowrap text-meta text-sol-text-dim">{pastBadge(row)}</span>}
            {sleeping && row.snoozed_until != null && <span data-wakes className="shrink-0 whitespace-nowrap text-meta text-sol-text-dim">{wakesLabel(row.snoozed_until, Date.now())}</span>}
            {pending && <PendingMark />}
          </span>
          {!renaming && (
            <span data-head-actions className={HEAD_ACTIONS}>
              <PriorityRowActions row={row} />
              <PriorityMenu row={row} onRename={() => setRenaming(true)} />
            </span>
          )}
        </span>
        <DayStrip counts={model.counts} days={days} todayIndex={todayIndex} peak={peak} pending={typingPending} className="[@container(max-width:16rem)]:hidden" />
      </div>
      {drawn && (
        <div data-milestones-wrap hidden={compact || undefined} className={cn(wide ? "ml-[28px] mt-1 pb-1" : "ml-[24px] mt-1 pb-1", "empty:hidden")}>
          <Milestones model={model} layout={layout} dim={dim} kbFocus={headFocus ? undefined : focus} showDone={showDone} showPolish={showPolish} />
          {/* The list judged only part of this teammate's milestones (it reads only so many); the priority's page has them all. */}
          {row.milestones_cut && (
            <Link data-milestones-cut href={priorityHref(row.short_id)} className="inline-flex min-h-6 items-center text-meta text-sol-text-dim hover:text-sol-text hover:underline [@media(pointer:coarse)]:min-h-11">
              More milestones on its page
            </Link>
          )}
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
function Rank({ row, drag }: { row: PriorityRow; drag?: RankDrag }) {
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
  if (!drag || row.rank == null) return <span className={C_RANK} title={said} data-rank={row.rank ?? undefined} data-rank-source={row.rank == null ? undefined : row.rank_source}>{row.rank ?? ""}</span>;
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
      className={cn(C_RANK, TOUCH_AREA, "-mx-1 cursor-grab rounded px-1 hover:bg-sol-bg-alt hover:text-sol-text active:cursor-grabbing")}
    >
      {row.rank}
    </button>
  );
}

/** A second click inside this long cancels the first's navigation: the pair is a double-click (a slow one too; macOS allows ~500ms). */
const DOUBLE_CLICK_MS = 400;

/**
 * The priority's title on the list: a real link to its page, which the owner
 * also double-clicks to rename. So the owner's plain click waits
 * DOUBLE_CLICK_MS before it navigates, and a second click inside that cancels
 * it. A modified or middle click, a keyboard Enter (a click with no
 * pointer count) and a tap (touch renames through the ⋯) navigate at once,
 * as any link does. The deferred navigation re-clicks the link, so it routes
 * as every link click does.
 */
function PriorityTitleLink({ row, onRename, className }: { row: PriorityRow; onRename: () => void; className: string }) {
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
      href={priorityHref(row.short_id)}
      data-priority-title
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
      {row.title}
    </Link>
  );
}

/** The priority's title being renamed in place, on the list and on its page: Enter or leaving saves, Escape takes it back. */
export function PriorityTitleInput({ row, onDone, className }: { row: Pick<PriorityRow, "short_id" | "title">; onDone: () => void; className?: string }) {
  const writes = usePriorityWrites();
  return (
    <MilestoneTitleInput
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

/**
 * A priority's milestones. On the list: the ones lib/priorityNav
 * listedMilestones gives (the open ones, then Polish and Done while the
 * Filter menu shows them). On the priority's page (`expand`): every milestone in one list
 * by state (lib/priorityList milestonesByState), each open. Memoized: a block
 * that re-renders for its head alone (its rank becoming a drag handle or not)
 * leaves its milestones be.
 */
export const Milestones = memo(function Milestones({ model, layout, expand, focus, focusSession, focusSessionStep, dim, kbFocus, showDone = false, showPolish = false }: {
  model: PriorityModel;
  layout: ListLayout;
  expand?: boolean;
  focus?: string | null;
  /** On the priority's page (`expand`): the session a link named, highlighted in `focusSessionStep` when given, else wherever it is listed. */
  focusSession?: string | null;
  focusSessionStep?: string | null;
  dim?: readonly MilestoneFacet[];
  /** The keyboard focus's key when it is on one of these milestones (`ms:<id>/<step>`). */
  kbFocus?: string;
  showDone?: boolean;
  showPolish?: boolean;
}) {
  if (expand) return <ul data-milestone-list>{milestonesByState(model.milestones).map((m) => <MilestoneRow key={m.key} model={model} m={m} layout={layout} defaultOpen page focusSession={!focusSessionStep || m.key === focusSessionStep ? focusSession : null} />)}</ul>;
  const rows = listedMilestones(model, { done: showDone, polish: showPolish }, focus);
  if (!rows.length) return null;
  return (
    <ul>
      {rows.map((m) => <MilestoneRow key={m.key} model={model} m={m} layout={layout} defaultOpen={m.key === focus} dimmed={!!dim && !(dim as readonly string[]).includes(m.state.kind)} kbFocus={kbFocus === milestoneFocusKey(model.row.short_id, m.key) ? kbFocus : undefined} />)}
    </ul>
  );
});

/** One milestone line: its state mark, title and ⋯, opening in place to what it is connected to (also the Completed timeline's). */
export function MilestoneRow({ model, m, layout, defaultOpen = false, page = false, dimmed = false, kbFocus, focusSession }: {
  model: PriorityModel;
  m: MilestoneModel;
  layout: ListLayout;
  defaultOpen?: boolean;
  focusSession?: string | null;
  /** Outside the milestone-state filter: drawn faint. */
  dimmed?: boolean;
  /** On the priority's own page: room above it, a polish one says so beside its title, and its sessions are not folded. */
  page?: boolean;
  /** The keyboard focus is on this line: its key. */
  kbFocus?: string;
}) {
  const { row } = model;
  const { step } = m;
  const wide = layout === "wide";
  const writes = usePriorityWrites();
  const [open, setOpen] = useState(defaultOpen);
  const [renaming, setRenaming] = useState(false);
  const marked = m.looksDone || m.correctionPending || (page && m.tier === "polish");
  // The ⋯ and chevron float over the title's end only while the title ends the line: open, renaming or marked, they keep their room.
  const floats = !open && !renaming && !marked;
  const toggle = () => setOpen((o) => !o);
  // Whether the row was open before a double-click's first click: the rename starts with the row exactly as it was.
  const openBeforeClick = useRef(open);
  return (
    <li data-milestone={m.key} data-state={m.state.kind} data-tier={m.tier} data-done={m.done || undefined} data-dimmed={dimmed || undefined} className={cn(page && "mt-3 first:mt-0", dimmed && "opacity-45")}>
      <div
        role="button"
        tabIndex={0}
        aria-expanded={open}
        data-kb-focus={kbFocus}
        onClick={toggle}
        // A button's keys: Enter and Space toggle it, Space without scrolling the page.
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
          e.preventDefault();
          toggle();
        }}
        className={cn(
          "group/line relative -mx-1.5 flex cursor-pointer items-center gap-2 rounded-control px-1.5 hover:bg-sol-bg-alt/60",
          // A narrow list keeps the desktop's line height on a mouse; only a finger gets 44px.
          "min-h-8 [@media(pointer:coarse)]:min-h-11",
          !wide && "py-0.5",
          open && "bg-sol-bg-alt/60",
          kbFocus && KB_FOCUS,
        )}
      >
        <MilestoneStateMark row={row} m={m} />
        {/* A phone keeps the title's width: its marks go on a line of their own under it. */}
        {/* The title runs to the line's edge: on a mouse the ⋯ and chevron float over its end on hover, and the end fades under them.
            Open, or with a mark after the title (Looks done?, a pending correction), they keep their room, so nothing covers a mark. */}
        <span className={cn("flex min-w-0 flex-1", wide ? "items-center gap-2" : "flex-col items-start", floats && (row.mine ? LINE_FADE : LINE_FADE_CHEVRON))}>
          <span className={cn("flex min-w-0 items-center gap-1", renaming && "w-full")}>
            {renaming ? (
              <MilestoneTitleInput title={step.title} onDone={(next) => { setRenaming(false); if (next) writes.renameStep(row.short_id, step.key, next); }} />
            ) : (
              <span
                data-milestone-title
                title={step.title}
                // A double-click never changes whether the row is open: its first click toggles (a single click must not wait),
                // its second is ignored, and the double-click puts the row back as it was before the first.
                onClick={(e) => { if (e.detail > 1) e.stopPropagation(); else openBeforeClick.current = open; }}
                onDoubleClick={row.mine ? (e) => { e.stopPropagation(); setOpen(openBeforeClick.current); setRenaming(true); } : undefined}
                className={cn(
                  "min-w-0 text-ui",
                  open ? "whitespace-normal break-words" : wide ? cn("truncate", COARSE_WRAP) : "line-clamp-2",
                  step.done ? "text-sol-text-dim" : m.tier === "polish" ? "text-sol-text-muted" : "text-sol-text",
                )}
              >
                {step.title}
              </span>
            )}
          </span>
          {marked && (
            <span data-milestone-marks className="flex shrink-0 items-center gap-2">
              {page && m.tier === "polish" && <span data-polish className="text-mark text-sol-text-dim">Polish</span>}
              {m.looksDone && <LooksDone row={row} step={step} />}
              {m.correctionPending && <PendingMark />}
            </span>
          )}
        </span>
        <span data-line-tail className={cn("flex shrink-0 items-center gap-1", floats && LINE_TAIL_FLOAT)}>
          {row.mine && !renaming && <MilestoneMenu row={row} step={step} onRename={() => setRenaming(true)} reveal="group-hover/line:opacity-100" />}
          <ChevronRight aria-hidden data-line-chevron className={cn("size-3.5 shrink-0 text-sol-text-dim opacity-0 transition group-hover/line:opacity-100", open && "rotate-90 opacity-100")} />
        </span>
      </div>
      {open && <Connected model={model} m={m} flat={page} focusSession={focusSession} />}
    </li>
  );
}
