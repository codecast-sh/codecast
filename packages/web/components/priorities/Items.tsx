// A priority's items as one flat list (lib/priorityList PriorityModel): its
// sessions, plans and critical tasks, best first (needs you, working, idle,
// not started), each one line in the app's own icon language (a session's
// inbox mark, a task's status icon, the plan glyph), the whole line a link to
// it and its hover card the one every reference shows. A line says only its
// title and an age (a session's last activity, a task's making), a plan its
// progress; the icon carries the state. A session whose change is shipping
// shows the Shipping folder's line instead (inbox/ActivityLine
// ShippingStatus). On /priorities a row draws its first few open items
// (`limit`, LIST_ITEMS: every session that needs you, however many, then the
// rest to the limit; shownItems), then one fold line, "15 more, 4 done, 6 low
// priority": "N more" opens its page, the counts open those items in place.
// A priority's page (`page`) folds nothing: every open item, then its
// low-priority tasks as quiet lines, then its completed items drawn as the
// Completed timeline. A session's ⋯ holds "Not this priority" and "Move to…"
// for whoever may move it.
import { Fragment, memo, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import Link from "next/link";
import { ChevronRight, Map as MapIcon } from "lucide-react";
import type { PriorityRow } from "@codecast/shared/contracts/priorities";
import { SessionStatusMark } from "../inbox/SessionStatusMark";
import { SessionHoverCardContent } from "../identity/SessionHoverCard";
import { WorkItemHoverContent } from "../EntityIdPill";
import { Popover, PopoverAnchor, PopoverContent } from "../ui/popover";
import { useHoverCard } from "../../hooks/useHoverCard";
import { HoverCardClose } from "../../lib/hoverCardsOff";
import { Mark } from "../Mark";
import { taskVisual } from "../TaskStatusBadge";
import { taskStatusMarkId } from "../../lib/marks/work";
import { useSessionLabel } from "../../hooks/useSessionLabel";
import { RANK_COLUMN, ageLabel, itemAgeAt, localDayKey, onCriticalPath, sessionRowStatus, shownItems, type ItemLine, type PriorityModel } from "../../lib/priorityList";
import { itemsTimeline } from "../../lib/priorityTimeline";
import { rowActivity } from "../../lib/railActivity";
import type { ShippingActivity } from "@codecast/shared/contracts/sessionActivity";
import { ShippingStatus } from "../inbox/ActivityLine";
import { TimelineDayLabel, TimelineHeader, TimelineNode, TimelineSpine } from "./timelineParts";
import { itemFocusKey } from "../../lib/priorityNav";
import { priorityHref } from "../../lib/priorities";
import { cn } from "../../lib/utils";
import { useNowWhen } from "../../hooks/useCoarseNow";
import { useInboxStore, type InboxSession } from "../../store/inboxStore";
import { SessionMenu } from "./controls";
import { KB_FOCUS } from "./glance";

const stop = (e: React.MouseEvent) => e.stopPropagation();
const agesSig = (lists: ReadonlyArray<readonly ItemLine[]>, now: number) => {
  let sig = "";
  for (const list of lists) for (const it of list) { const at = itemAgeAt(it); if (at != null) sig += ageLabel(at, now) + "|"; }
  return sig;
};
/** A line: 28px, 44px under a coarse pointer, taller when its title wraps; its mark, age and ⋯ sit on the first line. */
const ROW = "group/item relative -mx-1.5 flex min-h-7 min-w-0 items-start gap-1 rounded-control px-1.5 hover:bg-sol-bg-alt/60 [@media(pointer:coarse)]:min-h-11";
const SMALL = "inline-flex min-h-6 items-center gap-1 rounded px-1 -ml-1 text-meta text-sol-text-dim hover:bg-sol-bg-alt hover:text-sol-text [@media(pointer:coarse)]:min-h-11";

/**
 * Memoized: its model is the same object while the row has nothing new to
 * draw (hooks/usePriorityModels useRowModels).
 */
export const ItemList = memo(function ItemList({ model, limit, kbFocus, focusSession, foldDone = true, page = false }: {
  model: PriorityModel;
  /** Draw at most this many open items, then "N more" to the priority's page (the list); none: all of them. */
  limit?: number;
  /** The keyboard focus's key when it is on one of these items. */
  kbFocus?: string;
  /** The session a link opened the page at (`?session=`): its line is highlighted, and a fold holding it opens. */
  focusSession?: string | null;
  /** Done and low-priority items fold under one line (the list); off, the done ones follow the open ones (a timeline entry, finished whole). */
  foldDone?: boolean;
  /** A priority's own page: nothing folds; low-priority tasks follow the open items quiet, and the completed ones draw as a timeline. */
  page?: boolean;
}) {
  const { row, open, low, done } = model;
  // Its own clock for the lines' ages, re-rendering only when one of them would read differently.
  const now = useNowWhen((t) => agesSig([open, low, done], t), 30_000);
  const holds = (list: readonly ItemLine[]) => !!focusSession && list.some((d) => d.id === focusSession || d.short_id === focusSession);
  const [doneOpen, setDoneOpen] = useState(() => holds(done));
  const [lowOpen, setLowOpen] = useState(() => holds(low));
  const shown = limit != null ? shownItems(open, limit) : open;
  const more = open.length - shown.length;
  const line = (item: ItemLine, quiet?: boolean, dated?: boolean) => (
    <ItemRow key={`${item.kind}:${item.id}`} row={row} item={item} now={now} quiet={quiet || (item.kind === "session" && !onCriticalPath(item))} dated={dated} kbFocus={kbFocus === itemFocusKey(row.short_id, item.short_id) ? kbFocus : undefined} focused={!!focusSession && (item.id === focusSession || item.short_id === focusSession)} />
  );
  const quietLine = (item: ItemLine) => line(item, true);
  const cut = !!(row.items_cut || row.items_partial);
  if (!open.length && !low.length && !done.length) {
    // A row cached by a build from before items (the store's copy until the feed's first answer) says nothing rather than "Nothing linked yet".
    if (!row.items) return null;
    // The list read none of a cut row's items: its page has them. On that page they are still loading, so it draws nothing yet.
    if (cut && page) return null;
    return cut
      ? <Link data-items-more href={priorityHref(row.short_id)} className={SMALL}>Its items are on its page</Link>
      : <p data-items-empty className="py-1 text-meta text-sol-text-dim">Nothing linked yet</p>;
  }
  if (page) {
    return (
      <div data-items>
        <ul data-items-open>{open.map((i) => line(i))}</ul>
        {low.length > 0 && <ul data-items-low className={open.length ? "mt-1" : undefined}>{low.map(quietLine)}</ul>}
        {done.length > 0 && <DoneTimeline done={done} line={(i) => line(i, false, true)} />}
      </div>
    );
  }
  // One fold line: "15 more" to the page, then the counts that open in place: "15 more, 59 done, 13 low priority".
  const parts: Array<[string, ReactNode]> = [];
  if (more > 0 || cut) parts.push(["more", <Link key="more" data-items-more href={priorityHref(row.short_id)} className={SMALL}>{more > 0 ? `${more} more` : "More on its page"}</Link>]);
  // The chevron marks a count as opening in place; it leads the line only when a count does (after "N more" it reads as a separator).
  const chevron = parts.length === 0;
  if (foldDone && done.length > 0) {
    parts.push(["done", (
      <button key="done" type="button" data-items-done aria-expanded={doneOpen} onClick={() => setDoneOpen((o) => !o)} className={SMALL}>
        {chevron && <ChevronRight aria-hidden className={cn("size-3 transition-transform", doneOpen && "rotate-90")} />}
        {done.length} done
      </button>
    )]);
  }
  if (foldDone && low.length > 0) {
    parts.push(["low", (
      <button key="low" type="button" data-items-low-fold aria-expanded={lowOpen} onClick={() => setLowOpen((o) => !o)} className={SMALL}>
        {chevron && done.length === 0 && <ChevronRight aria-hidden className={cn("size-3 transition-transform", lowOpen && "rotate-90")} />}
        {low.length} low priority
      </button>
    )]);
  }
  return (
    <div data-items>
      <ul data-items-open>{shown.map((i) => line(i))}{!foldDone && done.map((i) => line(i))}</ul>
      {parts.length > 0 && (
        <div data-items-fold className="flex flex-wrap items-center text-meta text-sol-text-dim">
          {parts.map(([key, part], i) => (
            <Fragment key={key}>
              {i > 0 && <span aria-hidden className="-ml-1 mr-1">,</span>}
              {part}
            </Fragment>
          ))}
        </div>
      )}
      {foldDone && lowOpen && low.length > 0 && <ul data-items-low>{low.map(quietLine)}</ul>}
      {foldDone && doneOpen && done.length > 0 && <ul data-items-done-list>{done.map((i) => line(i))}</ul>}
    </div>
  );
});

/** A finished item that ended without its work done (a dropped task, a session closed before it shipped): its node is the ✕. */
const closedUnfinished = (item: ItemLine) => (item.kind === "task" ? item.status === "dropped" : item.kind === "session" && sessionRowStatus(item).mark === "killed");

/** A page's completed items as the Completed timeline draws them (components/priorities/timelineParts): its header, then each local day's items on the spine, newest first. */
function DoneTimeline({ done, line }: { done: readonly ItemLine[]; line: (item: ItemLine) => ReactNode }) {
  // Its own clock, waking only when the local day turns, so Today and Yesterday move at midnight.
  const now = useNowWhen(localDayKey, 60_000);
  const t = useMemo(() => itemsTimeline(done, now), [done, now]);
  const newest = t.days[0]?.entries[0]?.item;
  return (
    <section data-items-done-list data-items-timeline aria-label="Completed" className="mt-5">
      <TimelineHeader timeline={t} layout="wide" />
      <div className="relative pt-3">
        <TimelineSpine layout="wide" />
        {t.days.map((day) => (
          <div key={day.key} data-timeline-day={day.key}>
            <TimelineDayLabel label={day.label} layout="wide" />
            <ol className="pb-2">
              {day.entries.map(({ item }) => (
                <li key={`${item.kind}:${item.id}`} className={cn(RANK_COLUMN.wide, "items-start")}>
                  <span className="flex h-7 items-center justify-center [@media(pointer:coarse)]:h-11">
                    <TimelineNode closed={closedUnfinished(item)} newest={item === newest} layout="wide" />
                  </span>
                  <ul className="min-w-0">{line(item)}</ul>
                </li>
              ))}
            </ol>
          </div>
        ))}
      </div>
    </section>
  );
}

/** One item: its mark, its title and what it says of itself, the whole line opening it, its hover card the reference's; a session's ⋯ after it. */
const ItemRow = memo(function ItemRow({ row, item, now, kbFocus, focused, quiet, dated }: {
  row: PriorityRow;
  item: ItemLine;
  now: number;
  kbFocus?: string;
  focused?: boolean;
  /** A low-priority line: its title dim, its icon at full strength. */
  quiet?: boolean;
  /** Under a timeline's day heading, which says when: no age of its own (a plan keeps its progress). */
  dated?: boolean;
}) {
  const shipping = useShipping(item, now);
  const meta = dated && item.kind !== "plan" ? null : itemMeta(item, now);
  const menu = item.kind === "session" && (row.mine || (item.started_by_viewer ?? item.mine))
    // As the server takes it (doSessionNotThis, doSessionMove): its starter or the priority's owner may unlink it; moving it needs both to be the viewer's.
    ? <SessionMenu row={row} s={item} unlinkOnly={!(row.mine && (item.started_by_viewer ?? item.mine))} />
    : null;
  return (
    <li
      data-item={item.short_id}
      data-kind={item.kind}
      data-state={item.state}
      data-quiet={quiet || undefined}
      data-kb-focus={kbFocus}
      data-focus={focused ? "" : undefined}
      className={cn(ROW, kbFocus && KB_FOCUS, focused && "scroll-mt-16 bg-sol-yellow/15 ring-1 ring-inset ring-sol-yellow/60")}
    >
      <ItemHover item={item}>
        <Link href={item.href} data-item-link className="flex min-w-0 flex-1 items-start gap-2 self-stretch py-1 outline-none focus-visible:underline [@media(pointer:coarse)]:py-3">
          {/* A timeline row's mark is its spine node (done or closed), as on the Completed timeline: one mark a row. */}
          {!dated && <span className="flex h-5 w-4 shrink-0 items-center justify-center"><ItemMark item={item} /></span>}
          <span className="flex min-w-0 flex-1 items-baseline gap-x-2">
            <ItemTitle item={item} quiet={quiet} />
            {shipping && item.kind === "session" && <span data-item-shipping className="flex min-w-0 shrink items-center"><ShippingStatus activity={shipping} /></span>}
          </span>
        </Link>
      </ItemHover>
      {/* Its ⋯ sits left of the age (shown on hover, always under a finger), so every line's age is flush right. */}
      {menu && <span data-item-menu className="flex h-7 shrink-0 items-center [@media(pointer:coarse)]:h-11" onClick={stop}>{menu}</span>}
      {meta != null && (
        // The age opens the line too (the whole line is one target); the title's link is the one in the tab order.
        <Link href={item.href} tabIndex={-1} aria-hidden data-item-meta className="flex h-7 shrink-0 items-center whitespace-nowrap text-meta tabular-nums text-sol-text-dim [@media(pointer:coarse)]:h-11">{meta}</Link>
      )}
    </li>
  );
});

/**
 * The line's hover card (the app's: 200 ms in, 150 ms out, a bridge over the
 * gap), whose Radix root mounts only while it is open: a list draws a few
 * lines per priority and most are never hovered.
 */
function ItemHover({ item, children }: { item: ItemLine; children: ReactNode }) {
  const h = useHoverCard();
  const anchor = useRef<HTMLSpanElement>(null);
  return (
    <>
      <span ref={anchor} className="flex min-w-0 flex-1 self-stretch" onMouseEnter={h.openSoon} onMouseLeave={h.closeSoon}>{children}</span>
      {h.open && (
        <Popover open onOpenChange={h.setOpen}>
          <PopoverAnchor virtualRef={anchor as RefObject<HTMLElement>} />
          <PopoverContent
            data-item-card={item.short_id}
            side="bottom"
            align="start"
            sideOffset={6}
            collisionPadding={8}
            className={cn(item.kind === "session" ? "w-80" : "w-96", "relative max-w-[calc(100vw-16px)] border border-sol-border bg-sol-bg p-0 shadow-xl")}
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

/** An item's mark: a session's inbox mark, a task's status icon, the plan glyph. No word sits beside any of them, so the legend lists each (Mark labeled). */
export function ItemMark({ item }: { item: ItemLine }) {
  if (item.kind === "session") return <SessionStatusMark status={sessionRowStatus(item).mark} size={12} />;
  if (item.kind === "plan") return <Mark id="entity.plan"><MapIcon className={cn("size-3.5", item.state === "done" ? "text-sol-text-dim" : "text-sol-violet")} aria-hidden /></Mark>;
  const v = taskVisual(item.status);
  const Icon = v.icon;
  return <Mark id={taskStatusMarkId(item.status)}><span className={v.color} data-task-status={item.status}><Icon className="size-3.5" /></span></Mark>;
}

/** Whole, never cut: the meta beside it is short, so most titles fit one line, and a long one wraps under itself. A quiet line (low priority) and a done one dim it; the icon keeps its strength. */
function ItemTitle({ item, quiet }: { item: ItemLine; quiet?: boolean }) {
  const label = useSessionLabel(item);
  const dropped = item.kind === "task" && item.status === "dropped";
  return (
    <span data-item-title className={cn("min-w-0 break-words text-ui leading-5", item.state === "done" || quiet ? "text-sol-text-dim" : "text-sol-text", dropped && "line-through decoration-sol-text-dim/60")}>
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
