// A priority's items as one flat list (lib/priorityList PriorityModel): its
// sessions, tasks and plans, best first (needs you, working, idle, not
// started), each one line in the app's own icon language (a session's inbox
// mark, a task's status icon, the plan glyph), the whole line a link to it and
// its hover card the one every reference shows. A task a session stands for
// is that session's line, naming the task. Done items fold under one "N done"
// line that opens in place. On /priorities a row draws its first few open
// items (`limit`) and "N more" to its page; the page draws them all. A
// session's ⋯ holds "Not this priority" and "Move to…" for whoever may move
// it.
import { memo, useRef, useState, type ReactNode, type RefObject } from "react";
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
import { useEntityResolution } from "../../lib/entityDisplay";
import { ago, sessionRowStatus, type ItemLine, type PriorityModel } from "../../lib/priorityList";
import { itemFocusKey } from "../../lib/priorityNav";
import { priorityHref } from "../../lib/priorities";
import { SESSION_STATUS } from "../../lib/sessionStatus";
import { cn } from "../../lib/utils";
import { useNowWhen } from "../../hooks/useCoarseNow";
import { useInboxStore } from "../../store/inboxStore";
import { SessionMenu } from "./controls";
import { KB_FOCUS } from "./glance";

const stop = (e: React.MouseEvent) => e.stopPropagation();
const age = (t: number, now: number) => { const a = ago(t, now); return a === "just now" ? a : `${a} ago`; };
const agesSig = (open: readonly ItemLine[], done: readonly ItemLine[], now: number) => {
  let sig = "";
  for (const it of open) if (it.kind === "session") sig += ago(it.last_active_at, now) + "|";
  for (const it of done) if (it.kind === "session") sig += ago(it.last_active_at, now) + "|";
  return sig;
};
/** A line: 28px, 44px under a coarse pointer. */
const ROW = "group/item relative -mx-1.5 flex min-h-7 min-w-0 items-center gap-1 rounded-control px-1.5 hover:bg-sol-bg-alt/60 [@media(pointer:coarse)]:min-h-11";
/** A title on one line on a mouse; on a narrow list or a touch screen it wraps onto a second. */
const TITLE_WRAP = "[@container(max-width:40rem)]:line-clamp-2 [@container(max-width:40rem)]:whitespace-normal [@media(pointer:coarse)]:line-clamp-2 [@media(pointer:coarse)]:whitespace-normal";
const SMALL = "inline-flex min-h-6 items-center gap-1 rounded px-1 -ml-1 text-meta text-sol-text-dim hover:bg-sol-bg-alt hover:text-sol-text [@media(pointer:coarse)]:min-h-11";

/**
 * Memoized: its model is the same object while the row has nothing new to
 * draw (hooks/usePriorityModels useRowModels).
 */
export const ItemList = memo(function ItemList({ model, limit, kbFocus, focusSession, foldDone = true }: {
  model: PriorityModel;
  /** Draw at most this many open items, then "N more" to the priority's page (the list); none: all of them (the page). */
  limit?: number;
  /** The keyboard focus's key when it is on one of these items. */
  kbFocus?: string;
  /** The session a link opened the page at (`?session=`): its line is highlighted, and the done fold opens for it. */
  focusSession?: string | null;
  /** Done items fold under "N done" (the list and the page); off, they follow the open ones (a timeline entry, finished whole). */
  foldDone?: boolean;
}) {
  const { row, open, done } = model;
  // Its own clock for the session lines' "ago", re-rendering only when one of them would read differently.
  const now = useNowWhen((t) => agesSig(open, done, t), 30_000);
  const [doneOpen, setDoneOpen] = useState(() => !!focusSession && done.some((d) => d.id === focusSession || d.short_id === focusSession));
  const shown = limit != null && open.length > limit ? open.slice(0, limit) : open;
  const more = open.length - shown.length;
  const line = (item: ItemLine) => (
    <ItemRow key={`${item.kind}:${item.id}`} row={row} item={item} now={now} kbFocus={kbFocus === itemFocusKey(row.short_id, item.short_id) ? kbFocus : undefined} focused={!!focusSession && (item.id === focusSession || item.short_id === focusSession)} />
  );
  const cut = !!(row.items_cut || row.items_partial);
  if (!open.length && !done.length) {
    // The list read none of a cut row's items: its page has them.
    return cut
      ? <Link data-items-more href={priorityHref(row.short_id)} className={SMALL}>Its items are on its page</Link>
      : <p data-items-empty className="py-1 text-meta text-sol-text-dim">Nothing linked yet</p>;
  }
  return (
    <div data-items>
      <ul data-items-open>{shown.map(line)}{!foldDone && done.map(line)}</ul>
      {(more > 0 || cut) && (
        <Link data-items-more href={priorityHref(row.short_id)} className={SMALL}>
          {more > 0 ? `${more} more` : "More on its page"}
        </Link>
      )}
      {foldDone && done.length > 0 && (
        <>
          <button type="button" data-items-done aria-expanded={doneOpen} onClick={() => setDoneOpen((o) => !o)} className={SMALL}>
            <ChevronRight aria-hidden className={cn("size-3 transition-transform", doneOpen && "rotate-90")} />
            {done.length} done
          </button>
          {doneOpen && <ul data-items-done-list>{done.map(line)}</ul>}
        </>
      )}
    </div>
  );
});

/** One item: its mark, its title and what it says of itself, the whole line opening it, its hover card the reference's; a session's ⋯ after it. */
const ItemRow = memo(function ItemRow({ row, item, now, kbFocus, focused }: { row: PriorityRow; item: ItemLine; now: number; kbFocus?: string; focused?: boolean }) {
  const menu = item.kind === "session" && (row.mine || (item.started_by_viewer ?? item.mine))
    // As the server takes it (doSessionNotThis, doSessionMove): its starter or the priority's owner may unlink it; moving it needs both to be the viewer's.
    ? <SessionMenu row={row} s={item} unlinkOnly={!(row.mine && (item.started_by_viewer ?? item.mine))} />
    : null;
  return (
    <li
      data-item={item.short_id}
      data-kind={item.kind}
      data-state={item.state}
      data-kb-focus={kbFocus}
      data-focus={focused ? "" : undefined}
      className={cn(ROW, kbFocus && KB_FOCUS, focused && "scroll-mt-16 bg-sol-yellow/15 ring-1 ring-inset ring-sol-yellow/60")}
    >
      <ItemHover item={item}>
        <Link href={item.href} data-item-link className="flex min-w-0 flex-1 items-center gap-2 self-stretch outline-none focus-visible:underline">
          <span className="flex size-4 shrink-0 items-center justify-center"><ItemMark item={item} /></span>
          <span className="flex min-w-0 flex-1 items-center gap-x-2 [@container(max-width:40rem)]:flex-wrap">
            <ItemTitle item={item} />
            <span data-item-meta className="shrink-0 whitespace-nowrap text-meta text-sol-text-dim">{itemMeta(item, now)}</span>
          </span>
        </Link>
      </ItemHover>
      {menu && <span className="flex shrink-0" onClick={stop}>{menu}</span>}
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

/** An item's mark: a session's inbox mark, a task's status icon, the plan glyph. */
export function ItemMark({ item }: { item: ItemLine }) {
  if (item.kind === "session") return <SessionStatusMark status={sessionRowStatus(item).mark} size={12} labeled />;
  if (item.kind === "plan") return <Mark id="entity.plan" labeled><MapIcon className={cn("size-3.5", item.state === "done" ? "text-sol-text-dim" : "text-sol-violet")} aria-hidden /></Mark>;
  const v = taskVisual(item.status);
  const Icon = v.icon;
  return <Mark id={taskStatusMarkId(item.status)}><span className={v.color} data-task-status={item.status}><Icon className="size-3.5" /></span></Mark>;
}

function ItemTitle({ item }: { item: ItemLine }) {
  const label = useSessionLabel(item);
  const dropped = item.kind === "task" && item.status === "dropped";
  return (
    <span data-item-title className={cn("min-w-0 truncate text-ui", TITLE_WRAP, item.state === "done" ? "text-sol-text-dim" : "text-sol-text", dropped && "line-through decoration-sol-text-dim/60")}>
      {label}
    </span>
  );
}

/** A workflow step's title as what it works on: "Review · ct-9 tidy" reads "Review: <task title>", never its id. Other items keep their titles. */
function useSessionLabel(item: ItemLine): string {
  const m = item.kind === "session" ? /^([A-Z][A-Za-z]+) · ((?:ct|pl)-\d+)\s*(.*)$/.exec(item.title) : null;
  const ref = useEntityResolution(m?.[2] ?? "", m ? (m[2].startsWith("pl-") ? "plan" : "task") : undefined);
  if (item.kind !== "session") return item.title || item.short_id;
  if (!m) return item.title || "Untitled session";
  const named = (ref.entity as { title?: string } | null)?.title;
  return `${m[1]}: ${named || m[3] || "work"}`;
}

/** What a line says after its title: a session its state and age (and the task it stands for), a task its status, a plan its progress. */
function itemMeta(item: ItemLine, now: number): ReactNode {
  if (item.kind === "plan") return `${item.done}/${item.total}`;
  if (item.kind === "task") return <>{item.critical && item.state !== "done" && <span data-critical className="mr-1.5 font-medium text-sol-text-muted">Critical</span>}{taskVisual(item.status).label}</>;
  const { mark, shipped } = sessionRowStatus(item);
  return (
    <>
      {item.task && <span data-stands-for={item.task} className="mr-1.5 font-mono">{item.task}</span>}
      <span className={item.state === "needs_you" ? "font-medium text-sol-yellow" : undefined}>{shipped ? "Shipped" : SESSION_STATUS[mark].word}</span> · {age(item.last_active_at, now)}
    </>
  );
}

/** A line's hover card, mounted only while it is open: a session's from its inbox row (a teammate's session the inbox lacks: what the item says), a task's or a plan's resolved by id. */
function ItemCard({ item }: { item: ItemLine }) {
  const held = useInboxStore((s) => (item.kind === "session" ? (s.sessions as Record<string, any>)[item.id] : undefined));
  if (item.kind !== "session") return <WorkItemHoverContent id={item.short_id} kind={item.kind} />;
  return <SessionHoverCardContent row={held ?? { _id: item.id, short_id: item.short_id, title: item.title, updated_at: item.last_active_at }} />;
}
