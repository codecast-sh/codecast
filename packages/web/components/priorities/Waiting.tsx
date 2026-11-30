// What waits on the person, above the list: every session asking on an open
// milestone of their active priorities (lib/priorityList waitingOf). Wide,
// up to five within two lines with how long each has waited, fewer when the
// last one and "+N more" would wrap onto a third; phone, full-width rows
// (44px tall under a coarse pointer), three of them, the rest behind "+N more". Each opens its session. Nothing
// waits, nothing shows.
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useMountEffect } from "../../hooks/useMountEffect";
import Link from "next/link";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { ago, type ListLayout, type WaitingItem } from "../../lib/priorityList";
import { cn } from "../../lib/utils";

const WIDE_SHOWN = 5;
const PHONE_SHOWN = 3;
// Grid tracks grow evenly from nothing to their text's width: the milestone gives way first, and the who-part keeps at least half.
const WHO_COLS = "grid-cols-[minmax(0,max-content)_auto_minmax(0,max-content)]";


export function WaitingRow({ item, now, full, tall }: { item: WaitingItem; now: number; full?: boolean; tall?: boolean }) {
  return (
    <Link
      href={item.session.href}
      data-waiting-item={item.session.conversation_id}
      title={`${item.milestone} · ${item.session.title}`}
      className={cn(
        "flex min-w-0 items-center gap-1.5 rounded-control px-1.5 text-meta hover:bg-sol-yellow/15",
        // An ask named "milestone · who" may take the box's width, so its two parts still read apart.
        tall ? "h-7 w-full text-ui [@media(pointer:coarse)]:h-11" : cn("h-7 [@media(pointer:coarse)]:h-11", item.who ? "max-w-full" : "max-w-[20rem]"),
        full && "w-full max-w-none",
      )}
    >
      <i aria-hidden className="block size-[7px] shrink-0 rounded-full bg-sol-yellow" />
      {item.rank != null && <span className="shrink-0 font-semibold tabular-nums text-sol-text">#{item.rank}</span>}
      {/* Short of room the two parts share it evenly, a shorter one whole: the who-part keeps its words up to half, so two asks on one milestone still read apart. */}
      {item.who ? (
        <span data-waiting-label className={cn("grid min-w-0 items-baseline text-sol-text", WHO_COLS)}>
          <span data-waiting-milestone className="min-w-0 truncate">{item.milestone}</span>
          <span className="px-1 text-sol-text-dim">·</span>
          <span data-waiting-who className="min-w-0 truncate">{item.who}</span>
        </span>
      ) : (
        <span data-waiting-label className="min-w-0 truncate text-sol-text">{item.label}</span>
      )}
      <span className={cn("shrink-0 pl-1 tabular-nums text-sol-text-dim", (full || tall) && "ml-auto")}>{ago(item.session.last_active_at, now)}</span>
    </Link>
  );
}

function More({ items, now, label, className }: { items: WaitingItem[]; now: number; label: string; className?: string }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" data-waiting-more className={cn("shrink-0 rounded-control px-2 text-meta font-medium text-sol-text-muted hover:bg-sol-yellow/15 hover:text-sol-text", className)}>{label}</button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[22rem] bg-sol-card p-1.5">
        <div className="px-1.5 pb-1 pt-0.5 text-mark font-semibold uppercase tracking-wide text-sol-text-dim">Waiting on you · {items.length}</div>
        {items.map((it) => <WaitingRow key={it.key} item={it} now={now} full />)}
      </PopoverContent>
    </Popover>
  );
}

/** The line a wrapped item sits on (0, 1, 2…): its top over the first item's, in item heights. */
const lineOf = (top: number, firstTop: number, height: number) => (height > 0 ? Math.round((top - firstTop) / height) : 0);

/**
 * The wide box: as many items as fit two lines with "+N more" after them.
 * Measured after each paint, a third line drops one item at a time; a new
 * width (a resize, a rotation, the inbox opening beside it) starts over
 * from five at once.
 */
function WideWaiting({ items, now }: { items: WaitingItem[]; now: number }) {
  const [shown, setShown] = useState(WIDE_SHOWN);
  // Bumped on a new width, so the fit below runs again even when five are already shown.
  const [, setWidthEpoch] = useState(0);
  const observer = useRef<ResizeObserver | null>(null);
  const width = useRef(0);
  const box = useRef<HTMLElement | null>(null);
  const measure = useCallback((el: HTMLElement | null) => {
    box.current = el;
    observer.current?.disconnect();
    observer.current = null;
    if (!el || typeof ResizeObserver === "undefined") return;
    observer.current = new ResizeObserver(([entry]) => {
      const w = Math.round(entry.contentRect.width);
      if (w === width.current) return;
      const first = width.current === 0;
      width.current = w;
      if (first) return;
      setShown(WIDE_SHOWN);
      setWidthEpoch((n) => n + 1);
    });
    observer.current.observe(el);
  }, []);
  useMountEffect(() => () => observer.current?.disconnect());
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const first = el.querySelector<HTMLElement>("[data-waiting-item]");
    const tail = el.querySelector<HTMLElement>("[data-waiting-more]") ?? el.querySelector<HTMLElement>("[data-waiting-item]:last-of-type");
    if (!first || !tail) return;
    if (shown > 1 && lineOf(tail.offsetTop, first.offsetTop, first.offsetHeight) >= 2) setShown(shown - 1);
  });
  const count = Math.min(shown, items.length);
  return (
    <section ref={measure} data-waiting="wide" className="mb-3 flex flex-wrap items-center gap-x-1 rounded-lg border border-sol-yellow/45 bg-sol-yellow/[0.06] py-0.5 pl-2.5 pr-1">
      <span className="mr-1 shrink-0 text-mark font-semibold uppercase tracking-wide text-sol-text-muted">Waiting on you</span>
      {items.slice(0, count).map((it) => <WaitingRow key={it.key} item={it} now={now} />)}
      {items.length > count && <More items={items} now={now} label={`+${items.length - count} more`} className="h-7 [@media(pointer:coarse)]:h-11" />}
    </section>
  );
}

export function WaitingOnYou({ items, now, layout }: { items: WaitingItem[]; now: number; layout: ListLayout }) {
  if (items.length === 0) return null;
  if (layout === "wide") return <WideWaiting items={items} now={now} />;
  return (
    <section data-waiting="phone" className="mb-3 rounded-lg border border-sol-yellow/45 bg-sol-yellow/[0.06] px-1.5 pb-1 pt-1.5">
      <div className="px-1 text-mark font-semibold uppercase tracking-wide text-sol-text-muted">Waiting on you</div>
      {items.slice(0, PHONE_SHOWN).map((it) => <WaitingRow key={it.key} item={it} now={now} tall />)}
      {items.length > PHONE_SHOWN && <More items={items} now={now} label={`+${items.length - PHONE_SHOWN} more`} className="h-11 w-full text-left" />}
    </section>
  );
}
