"use client";
// /priorities: the page checked between sessions. Every priority the viewer
// can read, in every workspace they hold, each with its open items in the
// app's own language (components/priorities/PriorityBlock, Items;
// lib/priorityList), grouped as the viewer chooses (lib/prioritySections,
// components/priorities/PrioritySections), then the evaluating ones
// (EvaluatingSection), then the Completed timeline
// (lib/priorityTimeline, CompletedTimeline). The rows come from the store
// (useSyncPriorities feeds convex priorities.list, whose rows carry each
// priority's sessions, tasks and plans); typing per day is an enrichment read
// beside them, and each session's live state is the inbox's own verdict when
// the store holds its row. The list's own width picks the layout: the desktop
// rows down to a Daylight-sized list, the phone layout below it.
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, EyeOff, Loader2, Play, SearchX, Target } from "lucide-react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import type { PriorityHistory } from "@codecast/shared/contracts/priorities";
import { useQueryNoThrow } from "../../hooks/useQueryNoThrow";
import { useActiveWorkspaceKey } from "../../hooks/useWorkspaceCollection";
import { CLEAR_ALL_FILTERS, PriorityFiltersProvider, usePriorities, usePriorityFiltersState, usePriorityListMeta, usePrioritiesView, usePriorityWrites, useRunPriorities } from "../../hooks/usePriorities";
import { useSyncPriorities } from "../../hooks/usePriorityFeeds";
import { useNowWhen } from "../../hooks/useCoarseNow";
import { useMountEffect } from "../../hooks/useMountEffect";
import { Button } from "../ui/button";
import { SwitchReview, type SwitchLedger } from "../consequential/ConsequentialSwitch";
import { EmptyState } from "../ui/empty-state";
import { SkeletonRows } from "../ui/skeleton";
import { PageFrame } from "../ui/page-header";
import { PrioritiesHeader } from "./PrioritiesHeader";
import { effectivePriorityOrder } from "@codecast/shared/contracts/priorities";
import { useServerAuthSettled } from "../../hooks/useServerAuthSettled";
import { useInboxStore } from "../../store/inboxStore";
import { behindLabel, nextPassLabel, passDue, type PriorityRow } from "../../lib/priorities";
import { buildSections, pageControls, rankDraggable, sectionItems, showsFaces, visibleCount, type SectionItem, type Sections } from "../../lib/prioritySections";
import { effectiveHidden, emptyIsWin, evaluatingRows, facetCounts, filterRows, hasFilters, hiddenByFilters, isOpen, kindsOfModels, ownByDefault, pageRows, peopleOf, type KindsOf } from "../../lib/priorityFilters";
import { completedTimeline, startsOpen } from "../../lib/priorityTimeline";
import { CompletedTimeline } from "./CompletedTimeline";
import { activeUnder, helpingOn, visibleItems } from "../../lib/priorityGlance";
import { itemFocusKey, rowFocusKey } from "../../lib/priorityNav";
import { usePriorityFolds } from "../../hooks/usePriorityFolds";
import { useTabActive } from "../../hooks/usePagePresence";
import { useRouter, useShellPathname } from "next/navigation";
import { usePriorityFocus } from "./usePriorityFocus";
import { HelpingOnStrip } from "./HelpingOn";
import { HiddenByFiltersText, PrioritiesToolbar } from "./PrioritiesToolbar";
import { CallLiveLine } from "./CallLiveLine";
import { Cleared } from "./Cleared";
import { EvaluatingSection, PrioritySections, type BlockOf } from "./PrioritySections";
import { COARSE_TALL, LIST_DAYS, lastDays, layoutForWidth, TABLET_QUERY, localDayKey, type ListLayout, type PriorityModel } from "../../lib/priorityList";
import { cn } from "../../lib/utils";
import { PriorityBlock, type RankDrag } from "./PriorityBlock";
import { usePriorityHandicaps } from "../../hooks/usePriorityHandicaps";
import { DayCardHost } from "./parts";
import { linkedSessionIds, usePriorityLiveStates, useRowModels } from "../../hooks/usePriorityModels";
import { ShellPathCtx, useSidebarFocusId } from "../../hooks/useSidebarFocusId";

const api = _api as any;

export default function PrioritiesPage() {
  const [feed, setFeed] = useState<FeedState>(FEED_PENDING);
  const rows = usePriorities();
  // Typing per day, every workspace's in one answer, is computed on read from
  // typed messages (no table to mirror): an enrichment read beside the store,
  // the rows paint without it.
  const settled = useServerAuthSettled();
  const history = useQueryNoThrow(
    api.priorities.history,
    settled ? { days: LIST_DAYS, tz_offset_minutes: new Date().getTimezoneOffset() } : "skip",
    { remember: true },
  ).data as PriorityHistory | undefined;
  const meta = usePriorityListMeta();
  const pass = useRunPriorities(rows.length);
  const behind = behindLabel(meta.behind_by_ms);

  const [measure, layout] = useListLayout();

  const behindChip = behind ? <BehindChip label={behind} /> : undefined;
  const legacy = (
    <header className="flex items-center gap-2 px-4 pt-6">
      <h1 className="flex items-center gap-2 text-title font-semibold text-sol-text">Priorities{behindChip}</h1>
    </header>
  );
  // The count beside the title: everyone's active priorities, until the list says what its filters leave ("n of m").
  const [counted, setCounted] = useState<string | null>(null);
  const listed = useMemo(() => visibleCount(rows, []), [rows]);

  let body: ReactNode;
  if (rows.length === 0 && feed.error) {
    body = (
      <EmptyState icon={AlertTriangle} title="Priorities didn't load" action={{ label: "Try again", onClick: feed.retry }}>
        <details className="max-w-md text-meta text-sol-text-dim">
          <summary className="cursor-pointer [@media(pointer:coarse)]:flex [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:items-center">Details</summary>
          <p className="mt-1 break-words">{feed.error.message}</p>
        </details>
      </EmptyState>
    );
  } else if (rows.length === 0 && !feed.ready) {
    body = <SkeletonRows rows={6} className="pt-2" rowClassName="h-8" />;
  } else if (!rows.some((r) => r.status !== "merged")) {
    body = <NoPrioritiesYetNow meta={meta} pass={pass} />;
  } else {
    body = <PrioritiesView rows={rows} history={history} layout={layout} onCount={setCounted} />;
  }

  return (
    <PageFrame
      header={<PrioritiesHeader legacy={legacy} count={rows.length ? counted ?? listed : null} status={behindChip} layout={layout} />}
      legacyColumn={LIST_COLUMN}
      column="w-full pb-16 [container-type:inline-size]"
    >
      {/* The header row's own padding: 16px, 24px once the pane is 640px wide (components/ui/page-header.css). */}
      <div className={cn(LIST_COLUMN, "px-4 [@container(min-width:640px)]:px-6")}>
        <div ref={measure}>{body}</div>
      </div>
      <PrioritiesFeed onState={setFeed} />
    </PageFrame>
  );
}

/** What the page reads of its feeder: whether the first answer landed, and a failure to say with a retry. */
type FeedState = { ready: boolean; error?: Error; retry: () => void };
const FEED_PENDING: FeedState = { ready: false, retry: () => {} };

/**
 * The list's feeder (useSyncPriorities), apart from the page: each answer is
 * this component's query state, so a push re-renders only it (it draws
 * nothing) and reaches the rows through the store, where usePriorities wakes
 * only on what a row paints. It tells the page when it is ready or failing.
 */
function PrioritiesFeed({ onState }: { onState: (s: FeedState) => void }) {
  const { ready, error, retry } = useSyncPriorities();
  // Reported before paint, so an empty or failing list never flashes the skeleton. Keyed on the error's
  // message: a failing query can hand back a new Error object on every read.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => onState({ ready, error, retry }), [onState, ready, error?.message, retry]);
  return null;
}


/** The list's column: the same max width as the header's row (PrioritiesHeader), centred. */
const LIST_COLUMN = "mx-auto w-full max-w-[1280px]";

/** A touch screen at least 900px wide: Daylight gets the desktop grid whatever its sidebars leave the list. */
const isTablet = () => typeof window !== "undefined" && !!window.matchMedia?.(TABLET_QUERY).matches;

/**
 * The layout for the list's own width and the screen (lib/priorityList
 * layoutForWidth), first guessed from the window and then measured,
 * re-rendering only when the layout flips.
 */
function useListLayout(): [(el: HTMLDivElement | null) => void, ListLayout] {
  const [layout, setLayout] = useState<ListLayout>(() => layoutForWidth(typeof window === "undefined" ? 1280 : window.innerWidth, isTablet()));
  const observer = useRef<ResizeObserver | null>(null);
  const measure = useCallback((el: HTMLDivElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el || typeof ResizeObserver === "undefined") return;
    observer.current = new ResizeObserver(([entry]) => setLayout(layoutForWidth(entry.contentRect.width, isTablet())));
    observer.current.observe(el);
  }, []);
  useMountEffect(() => () => observer.current?.disconnect());
  return [measure, layout];
}

/** The pass has fallen behind its schedule: priorities may miss the newest sessions. */
export function BehindChip({ label }: { label: string }) {
  return (
    <span
      data-priorities-behind
      title="The priorities pass has run late: the newest sessions may not be in these priorities yet."
      className="inline-flex shrink-0 items-center rounded-full border border-sol-yellow/40 bg-sol-yellow/10 px-2 py-0.5 text-meta font-medium text-sol-yellow"
    >
      {label}
    </span>
  );
}

/** A one-time act that starts a model run: reviewed before it starts (components/consequential). */
const RUN_LEDGER: SwitchLedger = {
  name: "Run a pass now",
  subject: "Your priorities in this workspace",
  shift: null,
  figures: [{ value: "1", label: "model run" }],
  rows: [
    { k: "Reads", v: "Your sessions and typed messages" },
    { k: "Writes", v: "Your priorities here" },
    { k: "Keeps", v: "Your ranks, tiers and set-asides" },
  ],
  confirm: "Run now",
  keep: "Not now",
};

/** The empty page with its own clock, re-rendered when what it says moves, so the list's page never ticks. */
function NoPrioritiesYetNow({ meta, pass }: { meta: ReturnType<typeof usePriorityListMeta>; pass: ReturnType<typeof useRunPriorities> }) {
  const now = useNowWhen((t) => `${nextPassLabel(meta.next_pass_at, t)}|${passDue(meta, t)}`, 30_000);
  return <NoPrioritiesYet nextPass={nextPassLabel(meta.next_pass_at, now)} running={pass.running || passDue(meta, now)} onRun={pass.run} />;
}

/** No priorities yet: when the next pass runs, and a pass now. */
export function NoPrioritiesYet({ nextPass, running, onRun }: { nextPass: string | null; running: boolean; onRun: (() => void) | null }) {
  const [reviewing, setReviewing] = useState(false);
  const action = running ? (
    <Button size="sm" variant="secondary" disabled data-priorities-running className={COARSE_TALL}>
      <Loader2 className="animate-spin" /> Running
    </Button>
  ) : onRun ? (
    <Button size="sm" variant="primary" onClick={() => setReviewing(true)} className={COARSE_TALL}>
      <Play /> Run now
    </Button>
  ) : undefined;
  return (
    <EmptyState icon={Target} title="No priorities yet" action={action}>
      {nextPass && !running && <p data-next-pass className="text-meta tabular-nums text-sol-text-dim">{nextPass}</p>}
      {reviewing && onRun && (
        <SwitchReview ledger={RUN_LEDGER} onClose={() => setReviewing(false)} onConfirm={() => { setReviewing(false); onRun(); }} />
      )}
    </EmptyState>
  );
}

/** Memoized: the page re-renders for its header (the pass timing) with the list's props unchanged. */
export const PrioritiesView = memo(function PrioritiesView({ rows, history, layout, onCount }: {
  rows: PriorityRow[];
  history: PriorityHistory | undefined;
  layout: ListLayout;
  /** The header's count: null while nothing narrows the list (the page counts it), else "n of m". */
  onCount?: (count: string | null) => void;
}) {
  const [view, setView] = usePrioritiesView();
  // Every priority on the page, hidden or filtered out or not: their models share one scale and give every facet's counts.
  const all = useMemo(() => pageRows(rows), [rows]);
  const pageWorkspaces = useMemo(() => [...new Set(all.map((r) => r.workspace))].sort(), [all]);
  const people = useMemo(() => peopleOf(all), [all]);
  const viewer = useInboxStore((s) => s.currentUser?._id) as string | undefined;
  const filtering = usePriorityFiltersState(ownByDefault(all, viewer));
  const { filters, sort, hidden } = filtering;
  const activeWorkspace = useActiveWorkspaceKey();
  const teams = useInboxStore((s) => s.teams);
  const workspaceNames = useMemo(() => Object.fromEntries((teams ?? []).map((t: any) => [`team:${t._id}`, String(t.name ?? "Team")])), [teams]);
  // The handicaps a mod publishes: the Rank sort orders by rank + handicap across workspaces (lib/prioritySections).
  const handicaps = usePriorityHandicaps();
  const opts = useMemo(() => ({ activeWorkspace, hidden, workspaceNames, handicaps }), [activeWorkspace, hidden, workspaceNames, handicaps]);
  // Re-rendered by the clock only when the local day turns: the days and the live marks' floor.
  const now = useNowWhen(localDayKey, 30_000);
  const today = localDayKey(now);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- lastDays reads only now's local day
  const days = useMemo(() => lastDays(LIST_DAYS, now), [today]);
  const todayIndex = days.indexOf(today);
  const ids = useMemo(() => linkedSessionIds(all), [all]);
  const live = usePriorityLiveStates(ids, now, "sidebar", useSidebarFocusId());
  // The rows light the session the sidebar lights (useSidebarFocusIn) from the shell's path, read here once.
  const shellPath = useShellPathname();
  const models = useRowModels(all, history, live, days);
  const peak = useMemo(() => Math.max(1, ...models.flatMap((m) => m.counts)), [models]);
  // Each row's open items by live state (the inbox's verdict laid over the server's): the item facet and Needs you first.
  const kindsOf = useMemo<KindsOf>(() => kindsOfModels(models), [models]);
  // Sections read the kinds only when an item filter or Needs you first asks, so a live mark moving re-lays nothing else.
  const sectionKinds = filters.items.length || sort === "needs_you" ? kindsOf : undefined;
  const counts = useMemo(() => facetCounts(rows, filters, hidden, kindsOf), [rows, filters, hidden, kindsOf]);
  // A one-workspace page never hides it (lib/priorityFilters effectiveHidden), so it never reads as narrowed by it.
  const off = useMemo(() => effectiveHidden(rows, hidden), [rows, hidden]);
  const narrowed = hasFilters(filters) || pageWorkspaces.some((w) => off.includes(w));
  const controls = useMemo(() => pageControls(rows, { ...opts, workspaceCounts: narrowed ? counts.workspaces : undefined }), [rows, opts, narrowed, counts.workspaces]);
  const sections = useMemo(() => buildSections(rows, { ...opts, groupBy: view.groupBy, filters, sort, kindsOf: sectionKinds }), [rows, opts, view.groupBy, filters, sort, sectionKinds]);
  const faces = showsFaces(controls, filters);
  const items = useMemo(() => sectionItems(sections, { headings: controls.showSectionHeadings, people: faces }), [sections, controls.showSectionHeadings, faces]);
  // The Evaluating section, between the sections and the timeline: every facet but status applies, as to the timeline.
  const evaluating = useMemo(() => evaluatingRows(rows, filters, hidden, sectionKinds), [rows, filters, hidden, sectionKinds]);
  // The Evaluating section and the History timeline unfolded under their headers, as a Stashed fold opens.
  const [evaluatingOpen, setEvaluatingOpen] = useState(true);
  const [historyOpen, setHistoryOpen] = useState(true);
  const toggleEvaluating = useCallback(() => setEvaluatingOpen((o) => !o), []);
  const toggleHistory = useCallback(() => setHistoryOpen((o) => !o), []);
  // Its rows, while unfolded, are focus stops after the sections' (usePriorityFocus), as rows under no heading.
  const focusItems = useMemo<SectionItem[]>(
    () => (evaluatingOpen && evaluating.length ? [...items, ...evaluating.map((row): SectionItem => ({ kind: "row", key: row.short_id, row, under: [] }))] : items),
    [items, evaluating, evaluatingOpen],
  );
  const folds = usePriorityFolds(view.collapsed, useCallback((collapsed: string[]) => setView({ collapsed }), [setView]), items);
  const shown = useMemo(() => visibleItems(items, folds.folded), [items, folds.folded]);
  // The Sleeping and Stashed folds open, by their item key: their rows are focus stops.
  const [openPast, setOpenPast] = useState<ReadonlySet<string>>(NO_KEYS);
  const togglePast = useCallback((key: string) => setOpenPast((o) => toggled(o, key)), []);
  // The Completed timeline under the sections: every facet but status applies, and a status filter shows it only with Completed.
  const timeline = useMemo(() => completedTimeline(rows, filters, hidden, sectionKinds, now), [rows, filters, hidden, sectionKinds, now]);
  const timelineEntries = useMemo(() => timeline.weeks.flatMap((w) => w.entries), [timeline]);
  const timelineRows = useMemo(() => timelineEntries.map((e) => e.row), [timelineEntries]);
  // The History entries expanded, by short id. View options' Expand recent history and Expand history say where they
  // start (the last week's open by default, closed ones aside, lib/priorityTimeline startsOpen); a chevron flips one from there, and changing
  // either option starts them all over.
  const { showCompleted, completedOpen, recentOpen } = view;
  const base = completedOpen ? "all" : recentOpen ? "recent" : "none";
  const [flipped, setFlipped] = useState<{ base: string; ids: ReadonlySet<string> }>({ base, ids: NO_KEYS });
  if (flipped.base !== base) setFlipped({ base, ids: NO_KEYS });
  const flips = flipped.base === base ? flipped.ids : NO_KEYS;
  const toggleCompleted = useCallback((id: string) => setFlipped((f) => ({ base: f.base, ids: toggled(f.ids, id) })), []);
  const openCompleted = useMemo<ReadonlySet<string>>(
    () => new Set(timelineEntries.filter((e) => startsOpen(e, now, { completedOpen, recentOpen }) !== flips.has(e.row.short_id)).map((e) => e.row.short_id)),
    [completedOpen, recentOpen, timelineEntries, flips, now],
  );
  const byId = useMemo(() => new Map(models.map((m) => [m.row.short_id, m])), [models]);
  const activeCounts = useMemo(() => activeUnder(items), [items]);
  // Helping on reads the hidden workspaces the sections apply, and no other filter.
  const helping = useMemo(() => helpingOn(rows, effectiveHidden(rows, hidden), live), [rows, hidden, live]);
  const root = useRef<HTMLDivElement>(null);
  const router = useRouter();
  const { focused } = usePriorityFocus({
    items: focusItems,
    folded: folds.folded,
    compact: view.compact,
    models: byId,
    openPast,
    timeline: showCompleted && historyOpen ? timelineRows : NO_ROWS,
    openCompleted,
    active: useTabActive(),
    root,
    onUnfold: folds.toggle,
    navigate: router.push,
  });
  const countLabel = narrowed ? `${counts.listed} of ${counts.total}` : null;
  const hiddenNow = useMemo(() => (narrowed ? hiddenByFilters(rows, filters, hidden, kindsOf) : null), [narrowed, rows, filters, hidden, kindsOf]);
  // The call banner lists only the changed priorities the filters keep (a priority the page does not hold is not kept).
  const callKeeps = useMemo(() => {
    if (!narrowed) return undefined;
    const kept = new Set(filterRows(rows, filters, hidden, sectionKinds).map((r) => r.short_id));
    return (id: string) => kept.has(id);
  }, [narrowed, rows, filters, hidden, sectionKinds]);
  const clearAll = () => filtering.set(CLEAR_ALL_FILTERS);
  // What "n need you" opens: the viewer's own that need them, in every workspace.
  const showNeedsYou = () => filtering.set({ ...CLEAR_ALL_FILTERS, items: ["needs_you"], people: viewer ? [viewer] : [] });
  // Nothing listed while the filters ask what waits on the viewer: a win (Cleared), not a dead end.
  const empty = !drawsAny(sections) && !evaluating.length && timeline.count === 0;
  const won = empty && emptyIsWin(filters, viewer);
  const shownWorkspaces = controls.workspaces.filter((w) => !off.includes(w.key));
  const scope = controls.workspaces.length > 1 && shownWorkspaces.length === 1 ? shownWorkspaces[0].name : null;
  // The win bursts when the list empties under the same filters (the viewer cleared the last one); opening a page
  // that is already clear, or changing the filters onto one, stays quiet.
  const viewKey = `${filters.people.join()}|${filters.statuses.join()}|${filters.items.join()}|${filters.q}|${hidden.join()}`;
  const [burst, setBurst] = useState(false);
  const lastView = useRef<{ key: string; empty: boolean } | null>(null);
  useLayoutEffect(() => {
    const was = lastView.current;
    lastView.current = { key: viewKey, empty };
    if (!was || was.key !== viewKey || !empty) setBurst(false);
    else if (!was.empty && won) setBurst(true);
  }, [viewKey, empty, won]);
  // Taken back when the list goes (every row merged): the page counts again.
  useLayoutEffect(() => { onCount?.(countLabel); return () => onCount?.(null); }, [onCount, countLabel]);
  const writes = usePriorityWrites();
  // A drag of the viewer's rank on a desktop list: which row (in which workspace), and where it would land.
  const [drag, setDrag] = useState<{ id: string; workspace: string; over: string | null; after: boolean } | null>(null);
  // The drag and rows as last drawn, for a drop: the callbacks below stay the same objects for the page's life.
  const latest = useRef({ drag, rows });
  useLayoutEffect(() => { latest.current = { drag, rows }; });
  // Each row's part in a drag is one of these five shared objects (the callbacks take the row), so a row
  // re-renders only when its part changes: at the drag's start and end, and as the drop point passes it.
  const parts = useMemo(() => {
    const start = (r: PriorityRow) => setDrag({ id: r.short_id, workspace: r.workspace, over: null, after: false });
    const end = () => setDrag(null);
    const hover = (r: PriorityRow, after: boolean) => setDrag((d) => (d && (d.over !== r.short_id || d.after !== after) ? { ...d, over: r.short_id, after } : d));
    const drop = (r: PriorityRow, after: boolean) => {
      const { drag: d, rows: all } = latest.current;
      if (!d) return;
      // A position among the open ones, as the ranks read (writes.move maps it onto the stored order).
      const rest = effectivePriorityOrder(all.filter((x) => x.mine && x.workspace === r.workspace)).filter(isOpen).map((x) => x.short_id).filter((x) => x !== d.id);
      writes.move(d.id, rest.indexOf(r.short_id) + (after ? 1 : 0) + 1);
      setDrag(null);
    };
    const part = (dragging: boolean, accepts: boolean, over: RankDrag["over"]): RankDrag => ({ dragging, accepts, over, start, end, hover, drop });
    return { idle: part(false, false, null), dragging: part(true, false, null), accepts: part(false, true, null), before: part(false, true, "before"), after: part(false, true, "after") };
  }, [writes]);

  const dragOf = (r: PriorityRow): RankDrag | undefined => {
    if (!rankDraggable(sections.groupBy, r, { sort, filters })) return undefined;
    if (!drag) return parts.idle;
    if (drag.id === r.short_id) return parts.dragging;
    // A drop lands only among the viewer's priorities in the dragged one's workspace.
    if (drag.workspace !== r.workspace) return parts.idle;
    return drag.over === r.short_id ? (drag.after ? parts.after : parts.before) : parts.accepts;
  };
  const block: BlockOf = (r, o) => {
    const m: PriorityModel | undefined = byId.get(r.short_id);
    return m && (
      <PriorityBlock
        key={r.short_id}
        model={m}
        layout={layout}
        days={days}
        todayIndex={todayIndex}
        peak={peak}
        typingPending={!history}
        drag={dragOf(r)}
        mark={o?.mark ?? (controls.showSectionHeadings && sections.groupBy === "none")}
        compact={view.compact}
        face={o?.face}
        focus={focusOf(r.short_id, focused)}
      />
    );
  };
  return (
    <PriorityFiltersProvider value={filtering}>
      <ShellPathCtx.Provider value={shellPath}>
      <div ref={root} data-priorities data-layout={layout} data-group-by={sections.groupBy} data-compact={view.compact || undefined} className="[container-type:inline-size]">
        <PrioritiesToolbar
          controls={controls}
          view={view}
          groupBy={sections.groupBy}
          onChange={setView}
          filtering={filtering}
          off={off}
          counts={counts}
          people={people}
          folds={items.some((i) => i.kind === "heading") ? { allFolded: folds.allFolded, onToggle: folds.toggleAll } : undefined}
        />
        <CallLiveLine keeps={callKeeps} />
        {/* Above the sections, whatever the filters leave of them: it reads only the hidden workspaces. */}
        <HelpingOnStrip items={helping} layout={layout} />
        {controls.showChips && controls.workspaces.every((w) => hidden.includes(w.key)) ? (
          <EmptyState icon={EyeOff} title="Every workspace is hidden" action={{ label: "Show all", onClick: () => filtering.set({ hidden: [] }) }}>
            {hiddenNow && hiddenNow.count > 0 && <p className="text-meta text-sol-text-muted"><HiddenByFiltersText count={hiddenNow.count} needsYou={hiddenNow.needsYou} onNeedsYou={showNeedsYou} /></p>}
          </EmptyState>
        ) : !drawsAny(sections) && !evaluating.length && !showCompleted && timeline.count > 0 ? (
          // Only completed priorities match, and View options hides them: the way back is that option, not the filters.
          <EmptyState icon={EyeOff} title="History is hidden" action={{ label: "Show history", onClick: () => setView({ show_completed: true }) }} />
        ) : won ? (
          <Cleared
            scope={scope}
            elsewhere={hiddenNow?.needsYou ?? 0}
            working={counts.items.working}
            burst={burst}
            onElsewhere={showNeedsYou}
            onWorking={() => filtering.set({ items: ["working"] })}
          />
        ) : empty ? (
          <EmptyState icon={SearchX} title="No priorities match" action={{ label: "Clear filters", onClick: clearAll }}>
            {hiddenNow && hiddenNow.count > 0 && <p className="text-meta text-sol-text-muted"><HiddenByFiltersText count={hiddenNow.count} needsYou={hiddenNow.needsYou} onNeedsYou={showNeedsYou} /></p>}
          </EmptyState>
        ) : (
          <>
            {/* One day card for every row's strip. */}
            {(drawsAny(sections) || evaluating.length > 0) && (
              <DayCardHost>
                {drawsAny(sections) && <PrioritySections
                  items={shown}
                  face={faces && (sections.groupBy === "workspace" || sections.groupBy === "none")}
                  block={block}
                  layout={layout}
                  folded={folds.folded}
                  onFold={folds.toggle}
                  activeCounts={activeCounts}
                  openPast={openPast}
                  onTogglePast={togglePast}
                  focused={focused}
                />}
                <EvaluatingSection rows={evaluating} block={block} layout={layout} face={faces} workspaces={controls.showSectionHeadings} open={evaluatingOpen} onToggle={toggleEvaluating} />
              </DayCardHost>
            )}
            {showCompleted && (
              <CompletedTimeline
                timeline={timeline}
                models={byId}
                layout={layout}
                faces={faces}
                workspaces={controls.showSectionHeadings}
                workspaceNames={workspaceNames}
                focused={focused}
                compact={view.compact}
                open={openCompleted}
                onToggle={toggleCompleted}
                shown={historyOpen}
                onFold={toggleHistory}
              />
            )}
          </>
        )}
      </div>
      </ShellPathCtx.Provider>
    </PriorityFiltersProvider>
  );
});

/** Whether the sections hold any priority, listed or folded. */
function drawsAny(sections: Sections): boolean {
  if (sections.groupBy === "workspace" || sections.groupBy === "none") return sections.sections.some((s) => s.active.length || s.sleeping.length || s.past.length);
  if (sections.groupBy === "person_workspace") return sections.sections.some((p) => p.workspaces.some((w) => w.active.length || w.sleeping.length || w.past.length));
  return sections.sections.some((s) => s.people.some((p) => p.active.length || p.sleeping.length || p.past.length));
}

const NO_KEYS: ReadonlySet<string> = new Set();
const NO_ROWS: readonly PriorityRow[] = [];

/** The set with `key` added, or taken out when it was there. */
function toggled(set: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const n = new Set(set);
  if (!n.delete(key)) n.add(key);
  return n;
}

/** The focus key a row holds (its own, or one of its items'), else undefined: only the rows a focus move touches re-render. */
function focusOf(shortId: string, focused: string | null): string | undefined {
  if (!focused) return undefined;
  return focused === rowFocusKey(shortId) || focused.startsWith(itemFocusKey(shortId, "")) ? focused : undefined;
}
