// The ten-day strip every priority draws, its tap target on a touch screen,
// and the one day card its bars share.
import { createContext, memo, useContext, useId, useMemo, useReducer, useRef, useState, type ReactNode, type RefObject, type SyntheticEvent } from "react";
import { Mark } from "../Mark";
import { Popover, PopoverAnchor, PopoverContent } from "../ui/popover";
import { useHoverCard } from "../../hooks/useHoverCard";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { HoverCardClose } from "../../lib/hoverCardsOff";
import { rowDayHide } from "../../lib/priorityList";
import { cn } from "../../lib/utils";

const stop = (e: React.MouseEvent) => e.stopPropagation();

/**
 * On a coarse pointer a whole strip is one tap target: at least 44px tall,
 * across the strip's width, laid over its bars (so they never move), opening
 * one card for all its days. A fine pointer never sees it and keeps each
 * day's own hover card. Its parent is the strip, positioned. The popover's
 * Radix root mounts on the first tap and stays (one per row would be most of
 * a list's mount cost); the button is the same element throughout, the
 * popover anchored on it.
 */
export function StripTap({ label, card }: { label: string; card: ReactNode }) {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [used, setUsed] = useState(false);
  const id = useId();
  // Closed by a press or focus elsewhere: focus stays where the person went (Radix's non-modal rule), so a phone never scrolls back to the strip.
  const outside = useRef(false);
  return (
    <>
      <button
        ref={button}
        type="button"
        data-strip-tap
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={id}
        data-state={open ? "open" : "closed"}
        onClick={() => { setUsed(true); setOpen((o) => !o); }}
        className="absolute inset-x-0 top-1/2 z-10 hidden h-full min-h-11 -translate-y-1/2 rounded-control [@media(pointer:coarse)]:block"
      />
      {used && (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverAnchor virtualRef={button as RefObject<HTMLButtonElement>} />
          <PopoverContent
            id={id}
            side="bottom"
            align="end"
            collisionPadding={8}
            className="w-auto max-w-[calc(100vw-16px)] p-0"
            data-strip-card
            onInteractOutside={(e) => {
              // A press on the button itself is its own toggle, not a press outside.
              if (button.current?.contains(e.target as Node)) e.preventDefault();
              else outside.current = true;
            }}
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              if (!outside.current) button.current?.focus({ preventScroll: true });
              outside.current = false;
            }}
          >
            {card}
          </PopoverContent>
        </Popover>
      )}
    </>
  );
}

/** The shared day card's handlers: each day's column carries its card's date and count (data-card-date, data-card-count). */
type DayCards = { enter: (e: SyntheticEvent<HTMLElement>) => void; leave: () => void };
const DayCardsContext = createContext<DayCards | null>(null);

/**
 * The one hover card every day bar under it opens (DayStrip): placed on the
 * bar the pointer or focus is on, 200 ms in and 150 ms out (useHoverCard),
 * crossing to the card keeps it. A list mounts one for all its strips, where
 * a card per bar was ten Radix roots per row; a strip outside any host brings
 * its own.
 */
export function DayCardHost({ children }: { children: ReactNode }) {
  const h = useHoverCard();
  // The hovered day's column; its date and count are read off it at render, so a count that moves while the card is up shows.
  const [day, setDay] = useState<HTMLElement | null>(null);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const { openSoon, closeSoon, closeNow } = h;
  const cards = useMemo<DayCards>(() => ({
    enter: (e) => { setDay(e.currentTarget); openSoon(); },
    leave: closeSoon,
  }), [openSoon, closeSoon]);
  const anchor = useMemo(() => ({ current: day }), [day]);
  // While the card is up: a new count redraws it, and a bar that leaves the page (midnight, a hidden workspace, a row folded away) closes it rather than leaving it in the corner.
  useWatchEffect(() => {
    if (!day || !h.open) return;
    const watch = new MutationObserver((records) => {
      if (!day.isConnected) { closeNow(); setDay(null); }
      else if (records.some((r) => r.type === "attributes")) redraw();
    });
    watch.observe(day, { attributes: true, attributeFilter: ["data-card-date", "data-card-count"] });
    watch.observe(day.ownerDocument.body, { childList: true, subtree: true });
    return () => watch.disconnect();
  }, [day, h.open, closeNow]);
  // A bar that left while the card was on its way never opens it.
  const shown = day?.isConnected ? day : null;
  const count = Number(shown?.dataset.cardCount ?? 0);
  return (
    <DayCardsContext.Provider value={cards}>
      {children}
      {shown && (
        <Popover open={h.open} onOpenChange={h.setOpen}>
          <PopoverAnchor virtualRef={anchor as RefObject<HTMLElement>} />
          <PopoverContent
            className="w-auto max-w-[calc(100vw-16px)] bg-sol-bg border border-sol-border shadow-xl p-0 relative"
            side="bottom"
            align="center"
            sideOffset={6}
            collisionPadding={8}
            onMouseEnter={openSoon}
            onMouseLeave={closeSoon}
            onOpenAutoFocus={(e) => e.preventDefault()}
          >
            {/* Invisible bridge over the offset gap to the bar. */}
            <span aria-hidden className="absolute inset-x-0 bottom-full h-2" />
            <HoverCardClose.Provider value={h.closeNow}>
              <div data-day-card className="flex items-baseline gap-3 whitespace-nowrap px-2.5 py-1.5 text-ui">
                <span className="font-semibold text-sol-text">{shown.dataset.cardDate}</span>
                <span className="tabular-nums text-sol-text-muted">{count} {count === 1 ? "message" : "messages"}</span>
              </div>
            </HoverCardClose.Provider>
          </PopoverContent>
        </Popover>
      )}
    </DayCardsContext.Provider>
  );
}

const dayDates = new Map<string, string>();

/**
 * "Wed, Nov 25" for a local day key. Formatted once per key: each call of
 * toLocaleDateString with options builds an Intl formatter, and every strip
 * on /priorities asks for its ten days on each render.
 */
function dayDate(day: string): string {
  let label = dayDates.get(day);
  if (label === undefined) {
    label = new Date(`${day}T12:00:00`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
    dayDates.set(day, label);
  }
  return label;
}

/**
 * Ten days as bars on the page's one scale (`peak`), shaded by how much was
 * typed, today outlined. Hovering a day opens its card (DayCardHost): the
 * date and the messages. A list row's bars are 20px (7px on a narrow list,
 * where the oldest days drop out first as it narrows further: rowDayHide);
 * `page` spreads them across the page with a date under each. On a touch screen the
 * strip is one tap target listing all ten days (StripTap). `pending`: the
 * typing has not arrived, so every day is its empty baseline and no day
 * opens a card (it would say 0 messages). Memoized: a row whose shape
 * changes (Compact) keeps its strip.
 */
export const DayStrip = memo(function DayStrip(props: { counts: number[]; days: readonly string[]; todayIndex: number; peak: number; page?: boolean; pending?: boolean; className?: string }) {
  const cards = useContext(DayCardsContext);
  if (!cards && !props.pending) return <DayCardHost><DayStrip {...props} /></DayCardHost>;
  const { counts, days, todayIndex, peak, page, pending, className } = props;
  // A list's strip is as tall as the row's icons (14px), centred on the title line; a page's has room for 56.
  const max = page ? 56 : 14;
  const floor = page ? 12 : 8;
  const top = Math.max(1, peak);
  const column = (age: number) => cn("flex flex-col items-center justify-end", page ? "min-w-0 flex-1" : cn("w-[8px] [@container(max-width:40rem)]:w-[6px]", rowDayHide(age)));
  const strip = (
    <span data-day-strip data-pending={pending || undefined} className={cn("relative flex items-end", page ? "w-full gap-1.5" : "gap-[3px] [@container(max-width:40rem)]:gap-[2px]", pending && className)}>
      {!pending && (
        <StripTap label="Messages typed, last ten days" card={<StripDaysCard counts={counts} days={days} todayIndex={todayIndex} />} />
      )}
      {counts.map((n, i) => {
        const c = pending ? 0 : n;
        // Log scale over the busiest day anywhere, from a floor a single message already reaches: a quiet day still reads as a day worked.
        const share = Math.log1p(Math.min(c, top)) / Math.log1p(top);
        const h = c <= 0 ? 2 : Math.round(floor + share * (max - floor));
        const today = i === todayIndex;
        const date = dayDate(days[i]);
        const day = (
          <>
            {/* Focusable by a tap (never a Tab stop), so a touch screen opens the day's card. */}
            <span data-day={days[i]} data-count={pending ? undefined : c} tabIndex={pending ? undefined : -1} className="flex w-full flex-col justify-end outline-none" style={{ height: page ? max + 2 : max }}>
              <i
                className={cn("block w-full rounded-[2px]", today && "border border-sol-green/80", c > 0 ? "bg-sol-green" : "bg-sol-text/10")}
                style={{ height: h, opacity: c > 0 ? 0.7 + 0.3 * share : 1 }}
              />
            </span>
            {page && (
              <span data-day-label className={cn("mt-1 whitespace-nowrap text-mark tabular-nums", today ? "font-semibold text-sol-text" : "text-sol-text-dim")}>
                {/* A narrow page (a phone) has room for the day of the month alone. */}
                {today ? "Today" : <><span className="[@container(max-width:40rem)]:hidden">{date.replace(/^\w+,?\s*/, "")}</span><span className="hidden [@container(max-width:40rem)]:inline">{date.replace(/^.*\s/, "")}</span></>}
              </span>
            )}
          </>
        );
        if (pending || !cards) return <span key={days[i]} className={column(todayIndex - i)}>{day}</span>;
        return (
          <span key={days[i]} className={column(todayIndex - i)} data-card-date={date} data-card-count={c} onMouseEnter={cards.enter} onMouseLeave={cards.leave} onFocus={cards.enter} onBlur={cards.leave}>
            {day}
          </span>
        );
      })}
    </span>
  );
  // The strip is a registered mark (quiet: each day has its own card), so the legend lists it; a pending one draws no data yet.
  // `className` lands on the outermost element: the mark's box, or the strip itself while pending.
  return pending ? strip : <Mark id="priority.ten_days" quiet className={cn(page && "w-full", className)}>{strip}</Mark>;
});

/** A strip's ten days in one card (StripTap): drawn only once the card opens. */
function StripDaysCard({ counts, days, todayIndex }: { counts: number[]; days: readonly string[]; todayIndex: number }) {
  return (
    <ul className="px-3 py-2 text-ui">
      {counts.map((c, i) => (
        <li key={days[i]} data-strip-day={days[i]} className="flex items-baseline justify-between gap-6 py-0.5">
          <span className={i === todayIndex ? "font-semibold text-sol-text" : "text-sol-text-muted"}>{dayDate(days[i])}</span>
          <span className="tabular-nums text-sol-text">{c} {c === 1 ? "message" : "messages"}</span>
        </li>
      ))}
    </ul>
  );
}
