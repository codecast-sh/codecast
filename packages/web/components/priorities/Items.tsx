// A priority's items as one flat list (lib/priorityList PriorityModel): its
// sessions, plans and critical tasks, best first (needs you, working, idle,
// not started), each one line in the app's own icon language (a session's
// inbox mark, a task's status icon, the plan glyph), the whole line a link to
// it and its hover card the one every reference shows. A line says only its
// title and an age (a session's last activity, a task's making), a plan its
// progress; the icon carries the state. A session whose change is shipping
// adds the Shipping folder's under-line beneath its title, the rail's own row
// (inbox/ActivityLine ShippingStatus). On /priorities a row draws every open
// item (the critical path is never cut), then one fold line, "4 done, 6 low
// priority", whose counts open those items in place, each open count marked
// on and its items drawn in the open items' column, told apart by their marks
// and dimmed titles.
// A priority's page (`page`) folds nothing: every open item, then its
// low-priority tasks as quiet lines, then its History, drawn as the
// Completed timeline: its completed items, the calls that changed it
// (CallHistoryEntry), its progress estimates and goal changes
// (PriorityProgress ProgressHistoryEntry) and its sessions' pushes to main
// with where they went live (ShipLines), by day. On a mouse, an open item's line shows its actions on
// hover (ItemActions), mounted the first time a pointer or the focus comes to
// it: a list draws hundreds of lines and most are never hovered.
import { memo, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { ChevronRight, Map as MapIcon } from "lucide-react";
import { SessionStatusMark } from "../inbox/SessionStatusMark";
import { SessionHoverCardContent } from "../identity/SessionHoverCard";
import { WorkItemHoverContent } from "../EntityIdPill";
import { Popover, PopoverAnchor, PopoverContent } from "../ui/popover";
import { useHoverCard } from "../../hooks/useHoverCard";
import { HoverCardClose } from "../../lib/hoverCardsOff";
import { Mark } from "../Mark";
import { taskVisual } from "../TaskStatusBadge";
import { taskStatusMarkId } from "../../lib/marks/work";
import { RANK_COLUMN, ageLabel, closedFinished, itemActionable, itemAgeAt, itemTitle, localDayKey, onCriticalPath, sessionRowStatus, type ItemLine, type PriorityModel } from "../../lib/priorityList";
import { pageTimeline, placeShips, type ShipGroup } from "../../lib/priorityTimeline";
import { progressEntries, type PriorityCallEntry, type PriorityProgressEvent, type PriorityShip, type ProgressEntry } from "@codecast/shared/contracts/priorities";
import { CallHistoryEntry } from "./CallHistoryEntry";
import { ShipHistoryEntry, ShipLines } from "./ShipLines";
import { useT } from "../../hooks/useI18n";
import { ProgressHistoryEntry } from "./PriorityProgress";

import { rowActivity } from "../../lib/railActivity";
import type { ShippingActivity } from "@codecast/shared/contracts/sessionActivity";
import { ShippingStatus } from "../inbox/ActivityLine";
import { TimelineDayLabel, TimelineHeader, TimelineNode, TimelineSpine } from "./timelineParts";
import { itemFocusKey } from "../../lib/priorityNav";
import { priorityHref } from "../../lib/priorities";
import { cn } from "../../lib/utils";
import { useNowWhen } from "../../hooks/useCoarseNow";
import { useInboxStore, type InboxSession } from "../../store/inboxStore";
import { useSidebarFocusIn } from "../../hooks/useSidebarFocusId";
import { KB_FOCUS, ON_STAGE } from "./glance";
import { ItemActions } from "./ItemActions";
import { ITEM_ACTIONS } from "./hoverActions";
import { useHandoffs } from "./useHandoffs";
import "./priorities-handoff.css";

const NO_CALLS: readonly PriorityCallEntry[] = [];
const NO_PROGRESS: readonly PriorityProgressEvent[] = [];
const NO_SHIPS: readonly PriorityShip[] = [];

const agesSig = (lists: ReadonlyArray<readonly ItemLine[]>, now: number) => {
  let sig = "";
  for (const list of lists) for (const it of list) { const at = itemAgeAt(it); if (at != null) sig += ageLabel(at, now) + "|"; }
  return sig;
};
/** A line: 28px, 44px under a coarse pointer, taller when its title wraps; its mark, age and ⋯ sit on the first line. */
const ROW = "group/item relative -mx-1.5 flex min-h-7 min-w-0 items-start gap-1 rounded-control px-1.5 hover:bg-sol-bg-alt/60 [@media(pointer:coarse)]:min-h-11";
/** An open fold count: drawn pressed, so which fold is open reads at a glance. */
const FOLD_ON = "bg-sol-bg-alt font-medium text-sol-text";
/** An opened fold's items: in the open items' column, so every mark lines up. */
const FOLDED_LIST = "mb-1";
const SMALL = "inline-flex min-h-6 items-center gap-1 rounded px-1 -ml-1 text-meta text-sol-text-dim hover:bg-sol-bg-alt hover:text-sol-text [@media(pointer:coarse)]:min-h-11";

/**
 * Memoized: its model is the same object while the row has nothing new to
 * draw (hooks/usePriorityModels useRowModels).
 */
export const ItemList = memo(function ItemList({ model, kbFocus, focusSession, page = false, quiet = false, calls = NO_CALLS, progress = NO_PROGRESS, ships = NO_SHIPS, shipsCut = false, focusCall = null }: {
  model: PriorityModel;
  /** The keyboard focus's key when it is on one of these items. */
  kbFocus?: string;
  /** The session a link opened the page at (`?session=`): its line is highlighted, and a fold holding it opens. */
  focusSession?: string | null;
  /** A page's calls that changed the priority (its view's calls): its History draws them among the done items. */
  calls?: readonly PriorityCallEntry[];
  /** A page's progress events, oldest first (its view's progress_history): its History draws each estimate and goal change. */
  progress?: readonly PriorityProgressEvent[];
  /** A page's pushes to main, newest first (hooks/usePriorityShips): its History draws each with where it went live. */
  ships?: readonly PriorityShip[];
  /** Older pushes were left out: History ends "Earlier changes not shown". */
  shipsCut?: boolean;
  /** The call a link opened the page at (`?call=`): its History entry is lit. */
  focusCall?: string | null;
  /** A priority's own page: nothing folds; low-priority tasks follow the open items quiet, and the completed ones draw as a timeline. */
  page?: boolean;
  /** Every line quiet (a completed priority's leftovers on the Completed timeline): its titles dimmed, its marks at full strength. */
  quiet?: boolean;
}) {
  const { row, open, low, done } = model;
  // Its own clock for the lines' ages, re-rendering only when one of them would read differently.
  const now = useNowWhen((t) => agesSig([open, low, done], t), 30_000);
  const holds = (list: readonly ItemLine[]) => !!focusSession && list.some((d) => d.id === focusSession || d.short_id === focusSession);
  const [doneOpen, setDoneOpen] = useState(() => holds(done));
  const [lowOpen, setLowOpen] = useState(() => holds(low));
  // The session open on the stage, lit as the sidebar lights it, when it is one of these lines.
  const lit = useSidebarFocusIn((id) => [open, low, done].some((list) => list.some((d) => d.kind === "session" && d.id === id)));
  // A task just started: its session's line takes the task's slot, then glides to its own (useHandoffs).
  const openList = useRef<HTMLUListElement>(null);
  const handoff = useHandoffs(open, low, openList);
  const line = (item: ItemLine, dim?: boolean, dated?: boolean) => (
    <ItemRow key={`${item.kind}:${item.id}`} item={item} from={item.kind === "session" ? handoff.from.get(item.id) : undefined} now={now} owner={row.mine} quiet={quiet || dim || (item.kind === "session" && !onCriticalPath(item))} dated={dated} lit={item.kind === "session" && item.id === lit} kbFocus={kbFocus === itemFocusKey(row.short_id, item.short_id) ? kbFocus : undefined} focused={!!focusSession && (item.id === focusSession || item.short_id === focusSession)} />
  );
  const quietLine = (item: ItemLine) => line(item, true);
  const cut = !!(row.items_cut || row.items_partial);
  if (!open.length && !low.length && !done.length && !calls.length && !progress.length && !ships.length) {
    // A row cached by a build from before items (the store's copy until the feed's first answer) says nothing rather than "Nothing linked yet".
    if (!row.items) return null;
    // The list read none of a cut row's items: its page has them. On that page they are still loading, so it draws nothing yet.
    if (cut && page) return null;
    if (cut) return <Link data-items-more href={priorityHref(row.short_id)} className={SMALL}>Its items are on its page</Link>;
    // A priority a session runs: its title opens its session and its goal line sits above (PriorityGoalLine), so never "nothing linked".
    return row.session_run ? null : <p data-items-empty className="py-1 text-meta text-sol-text-dim">Nothing linked yet</p>;
  }
  if (page) {
    return (
      <div data-items>
        <ul ref={openList} data-items-open>{handoff.lines.map((i) => line(i))}</ul>
        {low.length > 0 && <ul data-items-low className={open.length ? "mt-1" : undefined}>{low.map(quietLine)}</ul>}
        {(done.length > 0 || calls.length > 0 || progress.length > 0 || ships.length > 0) && <DoneTimeline done={done} calls={calls} progress={progress} ships={ships} shipsCut={shipsCut} litCall={focusCall} line={(i) => line(i, false, true)} />}
      </div>
    );
  }
  // One fold line of counts that open in place: "59 done, 13 low priority"; a cut row adds "More on its page".
  const fold = (key: string, open: boolean, toggle: () => void, label: string, attrs: Record<string, string>) => (
    <button key={key} type="button" {...attrs} aria-expanded={open} onClick={toggle} className={cn(SMALL, open && FOLD_ON)}>
      <ChevronRight aria-hidden className={cn("size-3 transition-transform", open && "rotate-90")} />
      {label}
    </button>
  );
  const parts: ReactNode[] = [];
  if (done.length > 0) parts.push(fold("done", doneOpen, () => setDoneOpen((o) => !o), `${done.length} done`, { "data-items-done": "" }));
  if (low.length > 0) parts.push(fold("low", lowOpen, () => setLowOpen((o) => !o), `${low.length} low priority`, { "data-items-low-fold": "" }));
  if (cut) parts.push(<Link key="more" data-items-more href={priorityHref(row.short_id)} className={SMALL}>More on its page</Link>);
  return (
    <div data-items>
      <ul ref={openList} data-items-open>{handoff.lines.map((i) => line(i))}</ul>
      {parts.length > 0 && <div data-items-fold className="flex flex-wrap items-center gap-x-2 text-meta text-sol-text-dim">{parts}</div>}
      {/* An opened fold's items follow the fold line, in its order; their marks and dimmed titles say they are not open. */}
      {doneOpen && done.length > 0 && <ul data-items-done-list className={FOLDED_LIST}>{done.map((i) => line(i))}</ul>}
      {lowOpen && low.length > 0 && <ul data-items-low className={FOLDED_LIST}>{low.map(quietLine)}</ul>}
    </div>
  );
});

/** A finished item that ended without its work done (a dropped task, a session closed before it was done or shipped): its node is the ✕. */
const closedUnfinished = (item: ItemLine) => (item.kind === "task" ? item.status === "dropped" : item.kind === "session" && sessionRowStatus(item).mark === "killed");

/** A page's completed items as the Completed timeline draws them (components/priorities/timelineParts): its header, then each local day's items on the spine, newest first. */
function DoneTimeline({ done, calls, progress, ships, shipsCut, litCall, line }: { done: readonly ItemLine[]; calls: readonly PriorityCallEntry[]; progress: readonly PriorityProgressEvent[]; ships: readonly PriorityShip[]; shipsCut: boolean; litCall: string | null; line: (item: ItemLine) => ReactNode }) {
  // Its own clock, waking only when the local day turns, so Today and Yesterday move at midnight.
  const now = useNowWhen(localDayKey, 60_000);
  const tr = useT();
  const entries = useMemo(() => progressEntries(progress).map((p) => ({ ...p, at: p.event.at })), [progress]);
  // A session that finished on a push's day carries it under its own row; the rest are "Shipped from" entries.
  const placed = useMemo(() => placeShips(ships, done), [ships, done]);
  const t = useMemo(() => pageTimeline<ItemLine, PriorityCallEntry, ProgressEntry & { at: number }, ShipGroup<PriorityShip>>(done, calls, now, undefined, entries, placed.groups), [done, calls, entries, placed, now]);
  const newest = t.days.flatMap((d) => d.entries).find((e) => e.item)?.item;
  return (
    <section data-items-done-list data-items-timeline aria-label="History" className="mt-5">
      <TimelineHeader timeline={t} layout="wide" />
      <div className="relative pt-3">
        <TimelineSpine layout="wide" />
        {t.days.map((day) => (
          <div key={day.key} data-timeline-day={day.key}>
            <TimelineDayLabel label={day.label} layout="wide" />
            <ol className="pb-2">
              {day.entries.map(({ item, call, progress: p, shipped }) => call ? (
                <CallHistoryEntry key={`call:${call.call}:${call.at}`} entry={call} lit={call.call === litCall} />
              ) : p ? (
                <ProgressHistoryEntry key={`progress:${p.kind}:${p.at}`} entry={p} />
              ) : shipped ? (
                <ShipHistoryEntry key={`ship:${shipped.key}`} group={shipped} />
              ) : item && (
                <li key={`${item.kind}:${item.id}`} className={cn(RANK_COLUMN.wide, "items-start")}>
                  <span className="flex h-7 items-center justify-center [@media(pointer:coarse)]:h-11">
                    <TimelineNode closed={closedUnfinished(item)} newest={item === newest} layout="wide" />
                  </span>
                  <div className="min-w-0">
                    <ul>{line(item)}</ul>
                    {placed.under.has(item.id) && <ShipLines ships={placed.under.get(item.id)!} className="pb-2" />}
                  </div>
                </li>
              ))}
            </ol>
          </div>
        ))}
      </div>
      {shipsCut && <p data-ships-cut className="py-1 text-meta text-sol-text-dim">{tr("Earlier changes not shown")}</p>}
    </section>
  );
}

/** One item: its mark, its title and what it says of itself, the whole line opening it, its hover card the reference's. */
const ItemRow = memo(function ItemRow({ item, from, now, owner, kbFocus, focused, lit, quiet, dated }: {
  item: ItemLine;
  /** The task this session's line is taking over (useHandoffs): while set, its mark and title turn from the task's into its own. */
  from?: ItemLine;
  now: number;
  /** The priority is the viewer's: its tasks and plans take their actions. */
  owner: boolean;
  kbFocus?: string;
  focused?: boolean;
  /** The session open on the stage: lit as the sidebar lights its row. */
  lit?: boolean;
  /** A low-priority line: its title dim, its icon at full strength. */
  quiet?: boolean;
  /** Under a timeline's day heading, which says when: no age of its own (a plan keeps its progress). */
  dated?: boolean;
}) {
  const shipping = useShipping(item, now);
  const actionable = itemActionable(item, owner);
  const [armed, setArmed] = useState(false);
  const arm = actionable && !armed ? () => setArmed(true) : undefined;
  const retitled = !!from && itemTitle(from) !== itemTitle(item);
  return (
    <li
      onPointerEnter={arm && ((e) => { if (e.pointerType !== "touch") arm(); })}
      onFocus={arm}
      data-item={item.short_id}
      data-kind={item.kind}
      data-state={item.state}
      data-quiet={quiet || undefined}
      data-kb-focus={kbFocus}
      data-focus={focused ? "" : undefined}
      data-active={lit || undefined}
      data-handoff={from ? from.short_id : undefined}
      className={cn(ROW, kbFocus && KB_FOCUS, lit && ON_STAGE, focused && "scroll-mt-16 bg-sol-yellow/15 ring-1 ring-inset ring-sol-yellow/60", from && "item-handoff")}
    >
      <ItemHover item={item}>
        {/* Wraps only for a shipping change's line, which takes a line of its own under the title (no wrapper per row: a list draws hundreds). */}
        <Link href={item.href} data-item-link className="flex min-w-0 flex-1 flex-wrap items-start gap-x-2 self-stretch py-1 outline-none focus-visible:underline [@media(pointer:coarse)]:py-3">
          {/* A timeline row's mark is its spine node (done or closed), as on the Completed timeline: one mark a row. */}
          {!dated && (from ? <HandoffMark from={from} item={item} /> : <span className="flex h-5 w-4 shrink-0 items-center justify-center"><ItemMark item={item} /></span>)}
          <span className={cn("relative flex min-w-0 flex-1 items-baseline gap-x-2", retitled && "overflow-hidden")}>
            <ItemTitle item={item} quiet={quiet} className={retitled ? "handoff-title-in" : undefined} />
            {retitled && from && <span aria-hidden data-handoff-title className="handoff-title-out pointer-events-none absolute inset-x-0 top-0 truncate text-ui leading-5 text-sol-text">{itemTitle(from)}</span>}
            <span data-item-meta className="ml-auto shrink-0 whitespace-nowrap text-meta tabular-nums text-sol-text-dim">{dated && item.kind !== "plan" ? null : itemMeta(item, now)}</span>
          </span>
          {/* A shipping change's line under the title, the rail's own under-line, its ↳ centred under the mark. */}
          {shipping && item.kind === "session" && <span data-item-shipping className="-ml-0.5 flex min-w-0 basis-full"><ShippingStatus activity={shipping} /></span>}
        </Link>
      </ItemHover>
      {armed && actionable && <span data-item-actions className={ITEM_ACTIONS}><ItemActions item={item} /></span>}
    </li>
  );
});

/**
 * The line's hover card (the app's: 200 ms in, 150 ms out, a bridge over the
 * gap), whose Radix root mounts only while it is open: a list draws a few
 * lines per priority and most are never hovered. It hangs under the line but
 * starts right of the pointer and of the title: straight under the line, the
 * card sat where the pointer goes next, so moving down the list entered it and
 * held it over the lines being scanned. With no room past the title it starts
 * right of the pointer, and with none there it ends left of the pointer.
 */
function ItemHover({ item, children }: { item: ItemLine; children: ReactNode }) {
  const h = useHoverCard();
  const anchor = useRef<HTMLSpanElement>(null);
  // Where the pointer was when the card opened: the card keeps clear of the way down from it.
  const pointerX = useRef(0);
  const width = item.kind === "session" ? 320 : 384;
  const corner = useMemo(() => ({
    current: {
      // The line itself, so the card follows it when its pane scrolls or the list shifts.
      get contextElement() { return anchor.current ?? undefined; },
      getBoundingClientRect() {
        const line = anchor.current!.getBoundingClientRect();
        const title = anchor.current!.querySelector("[data-item-title]")?.getBoundingClientRect();
        const fits = (left: number) => left + width + 8 <= window.innerWidth;
        const afterTitle = Math.max(pointerX.current, title?.right ?? 0) + ITEM_CARD_GAP;
        const afterPointer = pointerX.current + ITEM_CARD_GAP;
        const x = fits(afterTitle) ? afterTitle : fits(afterPointer) ? afterPointer : Math.max(8, pointerX.current - ITEM_CARD_GAP - width);
        return DOMRect.fromRect({ x, y: line.top, width: 0, height: line.height });
      },
    },
  }), [width]);
  return (
    <>
      <span
        ref={anchor}
        className="flex min-w-0 flex-1 self-stretch"
        onMouseEnter={(e) => { pointerX.current = e.clientX; h.openSoon(e); }}
        onMouseMove={(e) => { if (!h.open) pointerX.current = e.clientX; }}
        onMouseLeave={h.closeSoon}
      >
        {children}
      </span>
      {h.open && (
        <Popover open onOpenChange={h.setOpen}>
          <PopoverAnchor virtualRef={corner} />
          <PopoverContent
            data-item-card={item.short_id}
            side="bottom"
            align="start"
            sideOffset={6}
            collisionPadding={8}
            style={{ width }}
            className="relative max-w-[calc(100vw-16px)] border border-sol-border bg-sol-bg p-0 shadow-xl"
            onMouseEnter={h.openSoon}
            onMouseLeave={h.closeSoon}
            onOpenAutoFocus={(e) => e.preventDefault()}
          >
            <span aria-hidden className="absolute inset-x-0 bottom-full h-2" />
            <HoverCardClose.Provider value={h.closeNow}><ItemCard item={item} /></HoverCardClose.Provider>
          </PopoverContent>
        </Popover>
      )}
    </>
  );
}

/** A session's mark taking over from its task's: the task's icon turns away as the session's pops in, a ring going out from it (priorities-handoff.css). */
function HandoffMark({ from, item }: { from: ItemLine; item: ItemLine }) {
  return (
    <span data-handoff-mark className="relative flex h-5 w-4 shrink-0 items-center justify-center">
      <span aria-hidden className="handoff-mark-out absolute inset-0 flex items-center justify-center"><ItemMark item={from} /></span>
      <span aria-hidden className="handoff-ring absolute left-1/2 top-1/2 size-3.5 rounded-full border border-current text-sol-green" />
      <span className="handoff-mark-in flex items-center justify-center"><ItemMark item={item} /></span>
    </span>
  );
}

/** The space between the pointer (or the title's end) and the card's edge. */
const ITEM_CARD_GAP = 12;

/** An item's mark: a session's inbox mark, a task's status icon, the plan glyph. No word sits beside any of them, so the legend lists each (Mark labeled). */
export function ItemMark({ item }: { item: ItemLine }) {
  if (item.kind === "session") return closedFinished(item)
    ? <SessionStatusMark status="done" markId="priority.finished" className="!text-sol-green" size={12} />
    : <SessionStatusMark status={sessionRowStatus(item).mark} size={12} />;
  if (item.kind === "plan") return <Mark id="entity.plan"><MapIcon className={cn("size-3.5", item.state === "done" ? "text-sol-text-dim" : "text-sol-violet")} aria-hidden /></Mark>;
  const v = taskVisual(item.status);
  const Icon = v.icon;
  return <Mark id={taskStatusMarkId(item.status)}><span className={v.color} data-task-status={item.status}><Icon className="size-3.5" /></span></Mark>;
}

/** Whole, never cut: the meta beside it is short, so most titles fit one line, and a long one wraps under itself. A quiet line (low priority) and a done one dim it; the icon keeps its strength. */
function ItemTitle({ item, quiet, className }: { item: ItemLine; quiet?: boolean; className?: string }) {
  const label = itemTitle(item);
  const dropped = item.kind === "task" && item.status === "dropped";
  return (
    <span data-item-title className={cn("min-w-0 break-words text-ui leading-5", item.state === "done" || quiet ? "text-sol-text-dim" : "text-sol-text", dropped && "line-through decoration-sol-text-dim/60", className)}>
      {label}
    </span>
  );
}

/** What a line says after its title: a plan its progress, a session or a task its age (a session's last activity, a task's making). Its state is its icon's. */
function itemMeta(item: ItemLine, now: number): ReactNode {
  if (item.kind === "plan") return `${item.done}/${item.total}`;
  const at = itemAgeAt(item);
  return at == null ? null : ageLabel(at, now);
}

/** A session's change while it ships, as the rail's Shipping folder reads it (lib/railActivity rowActivity); null for every other line, which reads nothing. */
function useShipping(item: ItemLine, now: number): ShippingActivity | null {
  // `now` is the list's coarse clock, never Date.now(): a selector read twice in one render gives the same string, and the parse keeps its ref until it changes.
  const sig = useInboxStore((st) => {
    if (item.kind !== "session" || item.mark !== "shipping") return null;
    const held = (st.sessions as Record<string, InboxSession | undefined>)[item.id];
    if (!held) return null;
    const a = rowActivity(st, held, now);
    return a.state === "shipping" ? JSON.stringify(a) : null;
  });
  return useMemo(() => (sig ? (JSON.parse(sig) as ShippingActivity) : null), [sig]);
}

/** A line's hover card, mounted only while it is open: a session's from its inbox row (a teammate's session the inbox lacks: what the item says), a task's or a plan's resolved by id. */
function ItemCard({ item }: { item: ItemLine }) {
  const held = useInboxStore((s) => (item.kind === "session" ? (s.sessions as Record<string, any>)[item.id] : undefined));
  if (item.kind !== "session") return <WorkItemHoverContent id={item.short_id} kind={item.kind} />;
  return <SessionHoverCardContent row={held ?? { _id: item.id, short_id: item.short_id, title: item.title, updated_at: item.last_active_at }} />;
}
