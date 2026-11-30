// /priorities' controls. Row one: the search box, Filter (a menu of every
// facet with its faceted count, lib/priorityFilters), Sort, then Group by and
// Compact on the right. Row two, when the page holds more than one workspace
// or anything narrows it: a chip per workspace (filled when shown, dashed with
// an × when turned off; they are the workspace facet), a pill per filter that is on,
// and Clear all. Wide lists wrap row two; the phone scrolls chips and pills
// sideways under an edge fade, Clear all pinned after them, and draws Sort,
// Group by and Compact as their icons, as a wide list under 760px does; a
// Sort or Group by off its default is filled, with a dot while it is an icon.
// The filters ride the address (hooks/usePriorities usePriorityFiltersState);
// Group by and Compact ride clientState.ui.priorities_view.
import { memo, useCallback, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { ArrowUpDown, Check, ChevronDown, EyeOff, Filter, Layers, Rows3, Search, SquarePen, User, X } from "lucide-react";
import { useInboxStore } from "../../store/inboxStore";
import { workspaceMarkOf } from "../../store/priorityOrder";
import { DEFAULT_GROUP_BY, GROUP_BY_LABEL, type GroupBy, type PageControls } from "../../lib/prioritySections";
import {
  DEFAULT_SORT, MILESTONE_FACETS, MILESTONE_LABEL, SORTS, SORT_LABEL, STATUS_FACETS, STATUS_LABEL, filterPills, hasFilters, narrowedBy,
  type FacetCounts, type FilterPerson, type FilterPill, type MilestoneFacet, type PriorityFilters, type PrioritySort,
} from "../../lib/priorityFilters";
import { CLEAR_ALL_FILTERS, type PrioritiesViewPrefs, type PriorityFiltersState, type usePrioritiesView } from "../../hooks/usePriorities";
import { COARSE_TALL, TOUCH_AREA, type ListLayout } from "../../lib/priorityList";
import { cn } from "../../lib/utils";
import { sameEdges, scrollEdges, type ScrollEdges } from "../../lib/scrollEdges";
import { TeamIcon } from "../TeamIcon";
import { SessionStatusMark } from "../inbox/SessionStatusMark";
import { Face } from "./PrioritySections";
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { modernButton } from "../ui/modernLook";
import { ContextMenu, CtxItem, useContextMenu } from "../ui/context-menu";

/** A workspace's mark: the person icon for the viewer's own, else its team's icon in its colour. */
export function WorkspaceMark({ workspace, className }: { workspace: string; className?: string }) {
  const teams = useInboxStore((s) => s.teams);
  const viewerId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  const mark = workspaceMarkOf(workspace, teams, viewerId);
  if (!mark || mark.personal) return <User aria-hidden className={cn("text-sol-text-muted", className)} />;
  return <TeamIcon icon={mark.icon} color={mark.color} className={className} />;
}

/** A wide list under 760px (Daylight with the session panel open) draws these labels' controls as icons, as the phone does. */
const FOLD = "[@container(max-width:759px)]:hidden";

export function PrioritiesToolbar({ controls, view, groupBy, onChange, filtering, off, counts, people, layout, trailing }: {
  controls: PageControls;
  view: PrioritiesViewPrefs;
  /** The grouping the page draws (lib/prioritySections effectiveGroupBy). */
  groupBy: GroupBy;
  onChange: ReturnType<typeof usePrioritiesView>[1];
  /** The filters (hooks/usePriorities usePriorityFiltersState): the chips are the workspace facet. */
  filtering: PriorityFiltersState;
  /** The workspaces the page hides (lib/priorityFilters effectiveHidden): none on a one-workspace page. */
  off: readonly string[];
  /** Each option's faceted count (lib/priorityFilters facetCounts). */
  counts: FacetCounts;
  /** Everyone with a priority on the page, the viewer first. */
  people: FilterPerson[];
  layout: ListLayout;
  /** Drawn last, after Compact. */
  trailing?: ReactNode;
}) {
  const phone = layout === "phone";
  const { filters, hidden, set } = filtering;
  const toggleHidden = (key: string) => set({ hidden: hidden.includes(key) ? hidden.filter((k) => k !== key) : [...hidden, key] });
  const others = (key: string) => controls.workspaces.map((w) => w.key).filter((k) => k !== key);
  /** Whether `key` is the one workspace shown, so its "only" control reads as Show all. */
  const isSolo = (key: string) => !hidden.includes(key) && others(key).every((k) => hidden.includes(k));
  const showOnly = (key: string) => set({ hidden: isSolo(key) ? [] : others(key) });
  const chipMenu = useContextMenu<string>();
  const narrowed = hasFilters({ ...filters, q: filtering.text }) || controls.workspaces.some((w) => off.includes(w.key));
  const pills = filterPills(filters, people);
  const chips = controls.showChips && controls.workspaces.map((w) => <WorkspaceChip key={w.key} name={w.name} workspace={w.key} on={!hidden.includes(w.key)} onToggle={() => toggleHidden(w.key)} onMenu={(e) => chipMenu.open(e, w.key)} />);
  const pillEls = pills.map((p) => <FilterPillButton key={p.key} pill={p} onRemove={() => set(p.remove)} />);
  const clear = narrowed && (
    <button type="button" data-clear-filters onClick={() => set(CLEAR_ALL_FILTERS)} className={cn("shrink-0 whitespace-nowrap rounded px-1.5 text-meta font-medium text-sol-text-muted hover:bg-sol-text/[0.06] hover:text-sol-text", phone ? "h-11" : cn("h-7", TOUCH_AREA))}>
      Clear all
    </button>
  );
  return (
    <div data-priorities-toolbar className="pb-1 pt-3">
      <div className="flex min-w-0 items-center gap-2">
        <SearchBox text={filtering.text} set={set} phone={phone} />
        <FilterMenu filtering={filtering} counts={counts} people={people} workspaces={controls.workspaces} showWorkspaces={controls.showChips} onToggleWorkspace={toggleHidden} phone={phone} />
        <SortPicker value={filtering.sort} onChange={(sort) => set({ sort })} phone={phone} />
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {controls.showGroupBy && <GroupByPicker value={groupBy} options={controls.groupByOptions} onChange={(g) => onChange({ group_by: g })} phone={phone} />}
          <button
            type="button"
            data-compact-toggle
            aria-pressed={view.compact}
            aria-label="Compact"
            title={view.compact ? "Show milestones" : "One line per priority"}
            onClick={() => onChange({ compact: !view.compact })}
            className={cn(
              "inline-flex shrink-0 items-center gap-1 rounded-control text-meta font-medium transition-colors",
              phone ? "size-11 justify-center" : cn("h-7 px-2", TOUCH_AREA),
              view.compact ? "bg-sol-text/[0.08] text-sol-text" : "text-sol-text-muted hover:bg-sol-text/[0.06] hover:text-sol-text",
            )}
          >
            <Rows3 className="size-3.5 shrink-0" aria-hidden />
            {!phone && <span className={FOLD}>Compact</span>}
          </button>
          {trailing}
        </div>
      </div>
      {(chips || pills.length > 0 || clear) && (phone
        ? <PhoneRow clear={clear}>{chips}{pillEls}</PhoneRow>
        : (
          <div data-filter-row className="flex flex-wrap items-center gap-1.5 pt-2">
            {chips}
            {chips && pills.length > 0 && <span aria-hidden className="mx-1 h-4 w-px bg-sol-border" />}
            {pillEls}
            {clear}
          </div>
        ))}
      {chips && (
        <ContextMenu state={chipMenu}>
          {(key) => {
            const name = controls.workspaces.find((w) => w.key === key)?.name ?? key;
            return (
              <CtxItem data-workspace-only={key} leading={<WorkspaceMark workspace={key} className="size-3.5 shrink-0" />} onSelect={() => showOnly(key)}>
                {isSolo(key) ? "Show all workspaces" : `Show only ${name}`}
              </CtxItem>
            );
          }}
        </ContextMenu>
      )}
    </div>
  );
}

/** A press toggles the chip's own workspace; its context menu (right-click, long-press) shows only that one, or all again when it already is. */
function WorkspaceChip({ workspace, name, on, onToggle, onMenu }: { workspace: string; name: string; on: boolean; onToggle: () => void; onMenu: (e: MouseEvent) => void }) {
  return (
    <button
      type="button"
      data-workspace-chip={workspace}
      aria-pressed={on}
      title={on ? `Hide ${name}` : `Show ${name}`}
      onClick={onToggle}
      onContextMenu={onMenu}
      // Turned off, it narrows the page, so it reads as off without colour: a dashed edge, no fill, an eye struck out, its name struck through and an × (pressing it shows the workspace).
      className={cn(
        "inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 text-meta font-medium transition-colors",
        TOUCH_AREA,
        on
          ? "border-sol-border bg-sol-bg-alt text-sol-text hover:bg-sol-bg-highlight"
          : "border-dashed border-sol-text-dim text-sol-text-muted line-through hover:text-sol-text",
      )}
    >
      {on ? <WorkspaceMark workspace={workspace} className="size-3.5 shrink-0" /> : <EyeOff aria-hidden className="size-3.5 shrink-0" />}
      {name}
      {!on && <X data-chip-x aria-hidden className="-mr-1 size-3.5 shrink-0" strokeWidth={2.5} />}
    </button>
  );
}

/** A filter that is on: square-cornered and filled in the text colour, unlike any round chip, with its × always drawn. */
function FilterPillButton({ pill, onRemove }: { pill: FilterPill; onRemove: () => void }) {
  return (
    <span data-filter-pill={pill.key} className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-[5px] border border-sol-text bg-sol-text pl-2 pr-0.5 text-meta font-semibold text-sol-bg">
      {pill.label}
      <button type="button" aria-label={`Remove ${pill.label}`} onClick={onRemove} className={cn("flex size-6 items-center justify-center rounded text-sol-bg hover:bg-sol-bg/20", TOUCH_AREA)}>
        <X className="size-3.5" strokeWidth={2.5} aria-hidden />
      </button>
    </span>
  );
}

/**
 * The line at the top of a narrowed list: how many of how many show, what
 * narrows them (the filters by name, the search text, the workspaces turned
 * off), and Clear. The header's "n of m" says the count too; this says why.
 */
export function FilterSummary({ listed, total, filters, hiddenNames, people, onClear }: {
  listed: number;
  total: number;
  filters: PriorityFilters;
  /** The workspaces turned off, by name. */
  hiddenNames: readonly string[];
  people: readonly FilterPerson[];
  onClear: () => void;
}) {
  const what = narrowedBy(filters, people, hiddenNames);
  return (
    <div data-filter-summary role="status" className="mb-1 mt-2 flex min-w-0 items-center gap-2 rounded-control border border-sol-text/30 bg-sol-bg-alt px-2.5 py-1.5 text-meta text-sol-text">
      <Filter className="size-3.5 shrink-0" aria-hidden />
      <span className="shrink-0 font-semibold tabular-nums">{listed} of {total}</span>
      <span aria-hidden className="text-sol-text-dim">·</span>
      <span data-filter-summary-what className="min-w-0 truncate text-sol-text-muted">{what.join(", ")}</span>
      <button type="button" data-filter-summary-clear onClick={onClear} className={cn("ml-auto shrink-0 rounded px-1 font-semibold underline underline-offset-2 hover:bg-sol-text/[0.06]", TOUCH_AREA)}>
        Clear
      </button>
    </div>
  );
}

/** "121 more hidden by filters · 3 need you": what the filters keep off the page, the ones that need the viewer first among it. */
export function HiddenByFiltersText({ count, needsYou, more = true }: { count: number; needsYou: number; more?: boolean }) {
  return (
    <span data-hidden-by-filters className="inline-flex flex-wrap items-center gap-x-1.5">
      <span>{count} {more ? "more " : ""}hidden by filters</span>
      {needsYou > 0 && (
        <span data-hidden-need-you className="inline-flex items-center gap-1 font-semibold text-sol-text">
          <span aria-hidden className="text-sol-text-dim">·</span>
          <SessionStatusMark status="needs_you" size={12} />
          {needsYou} {needsYou === 1 ? "needs" : "need"} you
        </span>
      )}
    </span>
  );
}

/** The list's foot while filters hide some priorities: what they hide, and one press that shows them. */
export function HiddenByFilters({ count, needsYou, onShow }: { count: number; needsYou: number; onShow: () => void }) {
  return (
    <div data-hidden-foot className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-sol-border/60 pt-3 text-meta text-sol-text-muted">
      <HiddenByFiltersText count={count} needsYou={needsYou} />
      <button type="button" data-show-hidden onClick={onShow} className={cn("rounded px-1 font-semibold text-sol-text underline underline-offset-2 hover:bg-sol-text/[0.06]", TOUCH_AREA)}>
        Show them
      </button>
    </div>
  );
}

const FADE = "24px";
/** The scroller's mask: opaque but for a fade on each edge with more past it. */
const fadeMask = ({ left, right }: ScrollEdges) =>
  `linear-gradient(to right, ${left ? "transparent" : "black"}, black ${FADE}, black calc(100% - ${FADE}), ${right ? "transparent" : "black"})`;

/** The phone's row two: chips then pills in one sideways scroller under an edge fade, Clear all pinned after it. */
function PhoneRow({ children, clear }: { children: ReactNode; clear: ReactNode }) {
  const [edges, setEdges] = useState<ScrollEdges>({ left: false, right: false });
  const measure = useCallback((el: HTMLElement) => {
    const next = scrollEdges(el.scrollLeft, el.clientWidth, el.scrollWidth);
    setEdges((e) => (sameEdges(e, next) ? e : next));
  }, []);
  // Measured again whenever the row or what it holds changes size (a resize, a chip turned off, a pill added).
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: HTMLDivElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el) return;
    measure(el);
    if (typeof ResizeObserver === "undefined") return;
    observer.current = new ResizeObserver(() => measure(el));
    observer.current.observe(el);
    for (const child of el.children) observer.current.observe(child);
  }, [measure]);
  return (
    <div data-filter-row className="flex min-w-0 items-center gap-1">
      {/* A 24px fade on each edge with more past it: the right while more lie that way, the left once scrolled. */}
      <div
        ref={ref}
        onScroll={(e) => measure(e.currentTarget)}
        data-workspace-chips
        data-fade-left={edges.left || undefined}
        data-fade-right={edges.right || undefined}
        style={{ maskImage: fadeMask(edges), WebkitMaskImage: fadeMask(edges) }}
        className="flex min-w-0 flex-1 gap-1.5 overflow-x-auto py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {children}
      </div>
      {clear}
    </div>
  );
}

/**
 * The search box: its text is its own (no store write per key), and the list
 * filters on it a beat behind. Escape clears it, then leaves it. Memoized:
 * React rewrites a controlled input's name and type on every render, so only
 * a change of its text renders it.
 */
const SearchBox = memo(function SearchBox({ text, set, phone }: { text: string; set: PriorityFiltersState["set"]; phone: boolean }) {
  const onText = (q: string) => set({ q });
  return (
    <span className={cn("relative flex min-w-0 items-center", phone ? "flex-1" : "w-56 shrink")}>
      <Search className="pointer-events-none absolute left-2 size-3.5 text-sol-text-dim" aria-hidden />
      <input
        type="text"
        data-priorities-search
        value={text}
        onChange={(e) => onText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Escape") return;
          e.preventDefault();
          e.stopPropagation();
          if (text) onText("");
          else e.currentTarget.blur();
        }}
        placeholder="Filter priorities"
        aria-label="Filter priorities"
        autoComplete="off"
        spellCheck={false}
        className={cn(
          "h-7 w-full min-w-0 rounded-control border border-sol-border bg-sol-bg-alt pl-7 pr-7 text-meta text-sol-text outline-none placeholder:text-sol-text-dim focus:border-sol-text-dim",
          // A finger's 44px, and 16px text so the phone does not zoom in on focus.
          phone ? "h-11 text-base" : cn(COARSE_TALL, "[@media(pointer:coarse)]:text-base"),
        )}
      />
      {text && (
        <button type="button" data-search-clear aria-label="Clear search" onClick={() => onText("")} className={cn(TOUCH_AREA, "absolute right-1.5 flex size-5 items-center justify-center rounded text-sol-text-dim hover:text-sol-text")}>
          <X className="size-3" aria-hidden />
        </button>
      )}
    </span>
  );
});

/** A toolbar field's look (Group by, Sort, Filter), drawn as the inbox's group-by picker draws its field (components/InboxViewPicker). */
const fieldButton = (phone: boolean) => cn(
  "flex shrink-0 items-center gap-1 rounded-[5px] text-meta font-medium text-sol-text-secondary transition-colors hover:bg-sol-text/[0.06] hover:text-sol-text data-[state=open]:bg-sol-text/[0.06]",
  modernButton({ variant: "ghost", size: "xs" }, "modern:text-sol-text modern:data-[state=open]:bg-sol-text/[0.06]"),
  // After the Modern look, whose xs size would otherwise make the phone's 44px square 24px tall.
  phone ? "relative size-11 justify-center modern:size-11" : cn("h-7 px-1.5", TOUCH_AREA),
);

/** A field off its default (Sort, Group by), filled as Compact is when on. */
const OFF_DEFAULT = "bg-sol-text/[0.08] text-sol-text modern:bg-sol-text/[0.08]";

/** The field's dot where it is an icon alone (the phone, a wide list under 760px): its label says it otherwise. */
function OffDefaultDot({ phone }: { phone: boolean }) {
  return <span data-off-default aria-hidden className={cn("absolute right-0.5 top-0.5 size-1.5 rounded-full bg-sol-cyan ring-1 ring-sol-bg", !phone && "hidden [@container(max-width:759px)]:block")} />;
}

const OPTION = "gap-2 text-xs [@media(pointer:coarse)]:min-h-11";
const SECTION_LABEL = "text-mark uppercase tracking-wide text-sol-text-dim";

/** One checkbox row: its mark, its name, its count on the right; dimmed while picking it would list nothing. */
function Option({ id, checked, count, onToggle, mark, children }: { id: string; checked: boolean; count: number; onToggle: () => void; mark?: ReactNode; children: ReactNode }) {
  return (
    <DropdownMenuCheckboxItem
      data-filter-option={id}
      checked={checked}
      // Stays open: several options are picked in one visit.
      onSelect={(e) => e.preventDefault()}
      onCheckedChange={onToggle}
      className={cn(OPTION, count === 0 && !checked && "text-sol-text-dim")}
    >
      {mark}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      <span data-filter-count className="shrink-0 tabular-nums text-sol-text-dim">{count}</span>
    </DropdownMenuCheckboxItem>
  );
}

const MILESTONE_MARK: Record<MilestoneFacet, ReactNode> = {
  needs_you: <SessionStatusMark status="needs_you" size={12} />,
  error: <SessionStatusMark status="error" size={12} />,
  working: <SessionStatusMark status="working" size={12} />,
  shipping: <SessionStatusMark status="shipping" size={12} />,
  finished: <SessionStatusMark status="done" size={12} />,
  dormant: <SessionStatusMark status="dormant" size={12} />,
  idle: <SessionStatusMark status="idle" size={12} />,
  start: <SquarePen className="size-3 text-sol-text-muted" aria-hidden />,
};

const toggled = <T,>(list: readonly T[], v: T): T[] => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

/**
 * Filter: every facet with each option's faceted count. A person whose count
 * is 0 is left out unless picked; every workspace is listed (they are the
 * chips). Not modal, like Group by.
 */
function FilterMenu({ filtering, counts, people, workspaces, showWorkspaces, onToggleWorkspace, phone }: {
  filtering: PriorityFiltersState;
  counts: FacetCounts;
  people: readonly FilterPerson[];
  workspaces: PageControls["workspaces"];
  showWorkspaces: boolean;
  onToggleWorkspace: (key: string) => void;
  phone: boolean;
}) {
  const { filters, hidden, set } = filtering;
  const on = filters.people.length + filters.statuses.length + filters.milestones.length + Number(filters.critical) + Number(filters.plan);
  const listedPeople = people.filter((p) => (counts.people[p.user_id] ?? 0) > 0 || filters.people.includes(p.user_id));
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button type="button" data-filter-menu aria-label={on ? `Filter, ${on} on` : "Filter"} className={cn(fieldButton(phone), on > 0 && "text-sol-text")}>
          <Filter className="size-3.5 shrink-0" aria-hidden />
          {!phone && <span>Filter</span>}
          {on > 0 && (
            <span data-filter-on className={cn("flex min-w-4 items-center justify-center rounded-full bg-sol-cyan px-1 text-mark font-semibold tabular-nums leading-4 text-sol-bg", phone && "absolute right-1 top-1")}>{on}</span>
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64 max-h-[min(70vh,var(--radix-dropdown-menu-content-available-height))] overflow-y-auto">
        {listedPeople.length > 0 && (
          <>
            <DropdownMenuLabel className={SECTION_LABEL}>Person</DropdownMenuLabel>
            {listedPeople.map((p) => (
              <Option key={p.user_id} id={`person:${p.user_id}`} checked={filters.people.includes(p.user_id)} count={counts.people[p.user_id] ?? 0} onToggle={() => set({ people: toggled(filters.people, p.user_id) })} mark={<Face name={p.name} image={p.image} />}>
                {p.name}
              </Option>
            ))}
          </>
        )}
        {showWorkspaces && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className={SECTION_LABEL}>Workspace</DropdownMenuLabel>
            {workspaces.map((w) => (
              <Option key={w.key} id={`ws:${w.key}`} checked={!hidden.includes(w.key)} count={counts.workspaces[w.key] ?? 0} onToggle={() => onToggleWorkspace(w.key)} mark={<WorkspaceMark workspace={w.key} className="size-3.5 shrink-0" />}>
                {w.name}
              </Option>
            ))}
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuLabel className={SECTION_LABEL}>Status</DropdownMenuLabel>
        {STATUS_FACETS.map((s) => (
          <Option key={s} id={`status:${s}`} checked={filters.statuses.includes(s)} count={counts.statuses[s]} onToggle={() => set({ statuses: toggled(filters.statuses, s) })}>
            {STATUS_LABEL[s]}
          </Option>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuLabel className={SECTION_LABEL}>Milestones</DropdownMenuLabel>
        {MILESTONE_FACETS.map((m) => (
          <Option key={m} id={`ms:${m}`} checked={filters.milestones.includes(m)} count={counts.milestones[m]} onToggle={() => set({ milestones: toggled(filters.milestones, m) })} mark={<span className="flex size-4 shrink-0 items-center justify-center">{MILESTONE_MARK[m]}</span>}>
            {MILESTONE_LABEL[m]}
          </Option>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuLabel className={SECTION_LABEL}>More</DropdownMenuLabel>
        <Option id="critical" checked={filters.critical} count={counts.critical} onToggle={() => set({ critical: !filters.critical })}>Open critical milestones</Option>
        <Option id="plan" checked={filters.plan} count={counts.plan} onToggle={() => set({ plan: !filters.plan })}>Has a plan</Option>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Runs a pick after the menu's own close has committed, in a task of its own. On close, Radix Presence reads the menu's
 * computed style in a layout effect; in the same commit as a reordered list that read forced the whole page's layout
 * (10-14 ms, inside one task with the reorder and both replay recorders' mutation work).
 */
const afterMenuCloses = (pick: () => void) => { setTimeout(pick, 0); };

/** Sort, a field like Group by. */
function SortPicker({ value, onChange, phone }: { value: PrioritySort; onChange: (s: PrioritySort) => void; phone: boolean }) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button type="button" data-sort-picker aria-label={`Sorted by ${SORT_LABEL[value].toLowerCase()}`} className={cn(fieldButton(phone), value !== DEFAULT_SORT && OFF_DEFAULT)}>
          <ArrowUpDown className="size-3.5 shrink-0" aria-hidden />
          {!phone && <span className={FOLD}>Sort: {SORT_LABEL[value]}</span>}
          <ChevronDown className="size-2.5 shrink-0 opacity-60" aria-hidden />
          {value !== DEFAULT_SORT && <OffDefaultDot phone={phone} />}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-48">
        <DropdownMenuLabel className={SECTION_LABEL}>Sort</DropdownMenuLabel>
        {SORTS.map((s) => (
          <DropdownMenuItem key={s} data-sort-option={s} onSelect={() => afterMenuCloses(() => onChange(s))} className="text-xs [@media(pointer:coarse)]:min-h-11">
            <span className="flex-1 whitespace-nowrap">{SORT_LABEL[s]}</span>
            {s === value && <Check className="size-3 text-sol-cyan" aria-hidden />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Group by, drawn as the inbox's group-by picker draws its field (components/InboxViewPicker). */
function GroupByPicker({ value, options, onChange, phone }: { value: GroupBy; options: GroupBy[]; onChange: (g: GroupBy) => void; phone: boolean }) {
  // Not modal: a modal menu's scroll lock and body pointer block each restyle the whole page as they come and go (~180ms apiece on a busy list).
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button type="button" data-group-by-picker aria-label={`Grouped by ${GROUP_BY_LABEL[value].toLowerCase()}`} className={cn(fieldButton(phone), value !== DEFAULT_GROUP_BY && OFF_DEFAULT)}>
          <Layers className="size-3.5 shrink-0" aria-hidden />
          {!phone && <span className={FOLD}>{GROUP_BY_LABEL[value]}</span>}
          <ChevronDown className="size-2.5 shrink-0 opacity-60" aria-hidden />
          {value !== DEFAULT_GROUP_BY && <OffDefaultDot phone={phone} />}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-48">
        <DropdownMenuLabel className={SECTION_LABEL}>Group by</DropdownMenuLabel>
        {options.map((g) => (
          <DropdownMenuItem key={g} data-group-by-option={g} onSelect={() => afterMenuCloses(() => onChange(g))} className="text-xs [@media(pointer:coarse)]:min-h-11">
            <span className="flex-1 whitespace-nowrap">{GROUP_BY_LABEL[g]}</span>
            {g === value && <Check className="size-3 text-sol-cyan" aria-hidden />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
