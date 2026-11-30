// The small pieces every priority draws: the ten-day strip, and a milestone's
// state mark in the session language (components/inbox/SessionStatusMark).
// Only two marks are actions, and only they are bordered: Needs you (yellow,
// as the sidebar files it) opens the session to answer, and New session (the
// New session button's pen, filled primary) opens the composer seeded with
// the milestone's brief.
import { createContext, memo, useContext, useId, useMemo, useReducer, useRef, useState, type ReactNode, type RefObject, type SyntheticEvent } from "react";
import Link from "next/link";
import { Rocket, SquarePen } from "lucide-react";
import type { PriorityRow } from "@codecast/shared/contracts/priorities";
import type { MilestoneStateKind } from "@codecast/shared/contracts/priorityDerive";
import { SessionStatusMark } from "../inbox/SessionStatusMark";
import { Mark } from "../Mark";
import { Button } from "../ui/button";
import { Popover, PopoverAnchor, PopoverContent } from "../ui/popover";
import { useHoverCard } from "../../hooks/useHoverCard";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { HoverCardClose } from "../../lib/hoverCardsOff";
import { lookup } from "../../lib/liveEntities";
import { milestoneStartHref } from "../../lib/priorities";
import { dayDate } from "../../lib/priorityBreakdown";
import { deployPillState } from "../../lib/deploys/deployPill";
import { deployMarkId } from "../../lib/marks/work";
import { MILESTONE_MARK, MILESTONE_STATE_WORD, TOUCH_AREA, type MilestoneModel } from "../../lib/priorityList";
import { cn } from "../../lib/utils";
import { useTrackedStore } from "../../store/inboxStore";
import { stableRefId } from "../../store/wakeSig";

const stop = (e: React.MouseEvent) => e.stopPropagation();
const NO_TASKS: string[] = [];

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

/** A list row's strip gives way to its title as the list narrows: a day N days old hides at (16 + N)rem and below, so the oldest go first and none show at 16rem. */
const ROW_DAY_HIDE = [
  "[@container(max-width:16rem)]:hidden", "[@container(max-width:17rem)]:hidden", "[@container(max-width:18rem)]:hidden", "[@container(max-width:19rem)]:hidden",
  "[@container(max-width:20rem)]:hidden", "[@container(max-width:21rem)]:hidden", "[@container(max-width:22rem)]:hidden", "[@container(max-width:23rem)]:hidden",
  "[@container(max-width:24rem)]:hidden", "[@container(max-width:25rem)]:hidden",
];

/** The class that hides a day `age` days back on a narrow list; the row strips and the day columns under the list share it, so they drop the same days. */
export const rowDayHide = (age: number) => ROW_DAY_HIDE[Math.min(Math.max(age, 0), ROW_DAY_HIDE.length - 1)];

/**
 * Ten days as bars on the page's one scale (`peak`), shaded by how much was
 * typed, today outlined. Hovering a day opens its card (DayCardHost): the
 * date and the messages. A list row's bars are 20px (7px on a narrow list,
 * where the oldest days drop out first as it narrows further: ROW_DAY_HIDE),
 * the day columns "Where your messages went" draws under the list; `page`
 * spreads them across the page with a date under each. On a touch screen the
 * strip is one tap target listing all ten days (StripTap). `pending`: the
 * typing has not arrived, so every day is its empty baseline and no day
 * opens a card (it would say 0 messages). Memoized: a row whose shape
 * changes (Compact) keeps its strip.
 */
export const DayStrip = memo(function DayStrip(props: { counts: number[]; days: readonly string[]; todayIndex: number; peak: number; page?: boolean; pending?: boolean }) {
  const cards = useContext(DayCardsContext);
  if (!cards && !props.pending) return <DayCardHost><DayStrip {...props} /></DayCardHost>;
  const { counts, days, todayIndex, peak, page, pending } = props;
  const max = page ? 56 : 24;
  const top = Math.max(1, peak);
  const column = (age: number) => cn("flex flex-col items-center justify-end", page ? "min-w-0 flex-1" : cn("w-[20px] [@container(max-width:40rem)]:w-[7px]", rowDayHide(age)));
  const strip = (
    <span data-day-strip data-pending={pending || undefined} className={cn("relative flex items-end", page ? "w-full gap-1.5" : "gap-1 [@container(max-width:40rem)]:gap-[2px]")}>
      {!pending && (
        <StripTap label="Messages typed, last ten days" card={<StripDaysCard counts={counts} days={days} todayIndex={todayIndex} />} />
      )}
      {counts.map((n, i) => {
        const c = pending ? 0 : n;
        const share = Math.sqrt(Math.min(c, top) / top);
        const h = c <= 0 ? 2 : Math.max(5, Math.round(share * max));
        const today = i === todayIndex;
        const date = dayDate(days[i]);
        const day = (
          <>
            {/* Focusable by a tap (never a Tab stop), so a touch screen opens the day's card. */}
            <span data-day={days[i]} data-count={pending ? undefined : c} tabIndex={pending ? undefined : -1} className="flex w-full flex-col justify-end outline-none" style={{ height: max + 2 }}>
              <i
                className={cn("block w-full rounded-[2px]", today && "border border-sol-green/80", c > 0 ? "bg-sol-green" : "bg-sol-text/10")}
                style={{ height: h, opacity: c > 0 ? 0.45 + 0.55 * share : 1 }}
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
  return pending ? strip : <Mark id="priority.ten_days" quiet className={page ? "w-full" : undefined}>{strip}</Mark>;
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

/** The 24px box a state mark sits in, the milestone line's first column. */
const BOX = "flex size-6 shrink-0 items-center justify-center";

/**
 * The bordered yellow Needs you mark: the same meaning as a session's Needs
 * you (session.needs_you), drawn as the milestone's action. `href`: the
 * session to answer; without one it is the mark alone.
 */
export function NeedsYouMark({ href, label }: { href?: string; label?: string }) {
  // The mark is the box alone, never the link around it, so every milestone's is one glyph in the legend.
  const box = (
    <Mark id="session.needs_you">
      <span className={cn(BOX, "rounded-control border border-sol-yellow/70 bg-sol-yellow/15 shadow-sm group-hover/needs:bg-sol-yellow/25")}>
        {/* The glyph inside is named by the box around it. */}
        <SessionStatusMark status="needs_you" size={13} quiet />
      </span>
    </Mark>
  );
  if (!href) return box;
  return <Link href={href} onClick={stop} data-state-action="needs_you" aria-label={label} className={cn("group/needs flex rounded-control outline-none focus-visible:ring-2 focus-visible:ring-sol-text-dim/60", TOUCH_AREA)}>{box}</Link>;
}

/**
 * A deploy in an open milestone's list, each state its own shape so a
 * grayscale screen tells them apart: live a green rocket, failed the
 * sessions' red error mark, still on its way a dashed grey rocket. Named as a
 * deploy pill names its state (deploy.*). `labeled`: its state's word sits
 * beside it.
 */
export function DeployMark({ status, labeled }: { status: string; labeled?: boolean }) {
  const id = deployMarkId(deployPillState({ status } as Parameters<typeof deployPillState>[0]));
  if (status === "failed") return <span data-deploy-mark="failed" className="flex"><SessionStatusMark status="error" size={13} markId={id} labeled={labeled} /></span>;
  return (
    <Mark id={id} labeled={labeled}>
      {status === "live"
        ? <Rocket data-deploy-mark="live" className="size-3.5 text-sol-green" aria-hidden />
        : <Rocket data-deploy-mark="pending" strokeDasharray="3 2" className="size-3.5 text-sol-text-dim" aria-hidden />}
    </Mark>
  );
}

/** A task whose row has not loaded has no status to draw: a neutral dot, never Open. */
export function UnknownTaskMark() {
  return <Mark id="priority.task_loading"><span data-task-status="unknown" aria-hidden className="block size-1.5 rounded-full bg-sol-text-dim/50" /></Mark>;
}

/** The filled primary pen, the New session button's icon, opening the composer at `href`. The mark is the button's face, not the link, so every milestone's is one glyph in the legend. */
export function NewSessionMark({ href }: { href: string }) {
  return (
    <Link href={href} onClick={stop} data-state-action="start" aria-label="New session on this milestone" className={cn("group/start flex shrink-0 rounded-control outline-none focus-visible:ring-2 focus-visible:ring-sol-text-dim/60", TOUCH_AREA)}>
      <Mark id="priority.new_session">
        <Button asChild variant="primary" size="icon-sm" className="size-6 shrink-0">
          <span><SquarePen aria-hidden /></span>
        </Button>
      </Mark>
    </Link>
  );
}

/** A quiet state as its mark alone: a live session's inbox mark (working, shipping, done, an error…), or a done milestone's check. */
function QuietMark({ kind }: { kind: keyof typeof MILESTONE_MARK }) {
  return (
    <span data-state={kind} role="img" aria-label={MILESTONE_STATE_WORD[kind]} className={BOX}>
      <SessionStatusMark status={MILESTONE_MARK[kind]} size={13} />
    </span>
  );
}

/** A milestone's state in its line's first column (lib/priorityList MilestoneModel.state). */
export function MilestoneStateMark({ row, m }: { row: Pick<PriorityRow, "short_id" | "plan">; m: Pick<MilestoneModel, "state" | "step" | "plan" | "tasks"> }) {
  const { kind, session } = m.state;
  if (kind === "needs_you") return <span data-state="needs_you" className="flex"><NeedsYouMark href={session?.href} label={`Needs you: ${session?.title || "open the session"}`} /></span>;
  if (kind === "start") return <span data-state="start" className="flex"><StartMark row={row} m={m} /></span>;
  // Nobody on it, and nothing to start (a past priority): no mark, the column kept.
  if (kind === "none") return <span data-state="none" className={BOX} />;
  return <QuietMark kind={kind} />;
}

/** New session on a milestone: the composer seeded with its brief, which names its open tasks by title from the store's task rows. */
function StartMark({ row, m }: { row: Pick<PriorityRow, "short_id" | "plan">; m: Pick<MilestoneModel, "step" | "plan" | "tasks"> }) {
  const taskIds = m.tasks.length ? m.tasks : NO_TASKS;
  // Read again whenever one of those tasks changes (a title, a close).
  const s = useTrackedStore([(st) => taskIds.map((id) => { const t = lookup(st.tasks, id); return t ? stableRefId(t) : 0; }).join(",")]);
  return <NewSessionMark href={milestoneStartHref(row, m, (id) => lookup(s.tasks, id))} />;
}
