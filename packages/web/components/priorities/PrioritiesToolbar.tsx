// /priorities' controls: one row, drawn as the inbox rail's header draws its
// own (components/RailFilterMenu, InboxArrangeMenus, InboxViewOptions).
// Filter names what narrows or widens the list on its face ("‘eval’, You,
// Not Society Library") with one × that clears it all; its menu lists each
// facet with its faceted count (lib/priorityFilters). Group and Sort are menus of their own;
// on the right, Search opens a field across the row, and View options holds
// one line per priority, Show completed, Expand recently completed, Expand completed and Collapse all. Every control is the rail's size at
// any width, 44px only under a coarse pointer.
// The filters ride the address (hooks/usePriorities usePriorityFiltersState);
// Group and View options ride clientState.ui.priorities_view.
import { memo, useState, type ReactNode } from "react";
import { ArrowUpDown, Check, ChevronDown, ChevronsDownUp, ChevronsUpDown, CircleCheck, CircleDashed, Flag, History, Layers, ListFilter, ListTree, Map as MapIcon, Rows3, Search, SlidersHorizontal, User, X } from "lucide-react";
import { useInboxStore } from "../../store/inboxStore";
import { workspaceMarkOf } from "../../store/priorityOrder";
import { GROUP_BY_LABEL, type GroupBy, type PageControls } from "../../lib/prioritySections";
import {
  GROUP_SHORT, ITEM_FACETS, ITEM_LABEL, SORTS, SORT_LABEL, SORT_SHORT, STATUS_FACETS, STATUS_LABEL, filterTerms, ownOnly,
  type FacetCounts, type FilterPerson, type ItemFacet, type PrioritySort, type StatusFacet,
} from "../../lib/priorityFilters";
import { viewOffDefault } from "../../lib/priorityGlance";
import { CLEAR_ALL_FILTERS, type PrioritiesViewPatch, type PrioritiesViewPrefs, type PriorityFiltersState } from "../../hooks/usePriorities";
import { COARSE_TALL, TOUCH_AREA } from "../../lib/priorityList";
import { cn } from "../../lib/utils";
import { Mark } from "../Mark";
import { TeamIcon } from "../TeamIcon";
import { SessionStatusMark } from "../inbox/SessionStatusMark";
import { Face } from "./PrioritySections";
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import "./priorities-toolbar.css";

/** An icon button's 44px square under a coarse pointer (Daylight, a phone); rail-sized on a mouse. */
const COARSE_SQUARE = cn(COARSE_TALL, "[@media(pointer:coarse)]:w-11 [@media(pointer:coarse)]:modern:w-11");

/** A workspace's mark: the person icon for the viewer's own, else its team's icon in its colour. */
export function WorkspaceMark({ workspace, className }: { workspace: string; className?: string }) {
  const teams = useInboxStore((s) => s.teams);
  const viewerId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  const mark = workspaceMarkOf(workspace, teams, viewerId);
  if (!mark || mark.personal) return <User aria-hidden className={cn("text-sol-text-muted", className)} />;
  return <TeamIcon icon={mark.icon} color={mark.color} className={className} />;
}

export function PrioritiesToolbar({ controls, view, groupBy, onChange, filtering, off, counts, people, folds }: {
  controls: PageControls;
  view: PrioritiesViewPrefs;
  /** The grouping the page draws (lib/prioritySections effectiveGroupBy). */
  groupBy: GroupBy;
  onChange: (patch: PrioritiesViewPatch) => void;
  /** The filters (hooks/usePriorities usePriorityFiltersState). */
  filtering: PriorityFiltersState;
  /** The workspaces the page hides (lib/priorityFilters effectiveHidden): none on a one-workspace page. */
  off: readonly string[];
  /** Each option's faceted count (lib/priorityFilters facetCounts). */
  counts: FacetCounts;
  /** Everyone with a priority on the page, the viewer first. */
  people: FilterPerson[];
  /** Collapse all / Expand all, when the page draws headings. */
  folds?: { allFolded: boolean; onToggle: () => void };
}) {
  const { filters, hidden, set } = filtering;
  const toggleHidden = (key: string) => set({ hidden: hidden.includes(key) ? hidden.filter((k) => k !== key) : [...hidden, key] });
  const [searching, setSearching] = useState(false);
  const terms = filterTerms({ q: filtering.text, filters, people, off, workspaces: controls.workspaces, own: filtering.own });
  const clear = () => set(ownOnly(filters, filtering.own) ? { ...CLEAR_ALL_FILTERS, people: filters.people } : CLEAR_ALL_FILTERS);
  return (
    <div data-priorities-toolbar className="flex min-w-0 items-center gap-1 py-2">
      {searching ? (
        <SearchBox text={filtering.text} set={set} onDone={() => setSearching(false)} />
      ) : (
        <>
          <FilterMenu
            filtering={filtering}
            terms={terms}
            onClear={clear}
            counts={counts}
            people={people}
            workspaces={controls.workspaces}
            showWorkspaces={controls.showChips}
            onToggleWorkspace={toggleHidden}
          />
          {controls.showGroupBy && <GroupMenu value={groupBy} options={controls.groupByOptions} onChange={(g) => onChange({ group_by: g })} />}
          <SortMenu value={filtering.sort} onChange={(sort) => set({ sort })} />
          <div className="ml-auto flex shrink-0 items-center gap-0.5">
            <button type="button" data-priorities-search-open aria-label="Search priorities" title="Search priorities" onClick={() => setSearching(true)} className={cn("cc-panel__btn", COARSE_SQUARE)}>
              <Search className="size-3" aria-hidden />
            </button>
            <ViewOptions view={view} onChange={onChange} folds={folds} />
          </div>
        </>
      )}
    </div>
  );
}

/** "121 hidden by filters · 3 need you": what the filters keep off an empty page, the ones that need the viewer first among it. */
export function HiddenByFiltersText({ count, needsYou }: { count: number; needsYou: number }) {
  return (
    <span data-hidden-by-filters className="inline-flex flex-wrap items-center gap-x-1.5">
      <span>{count} hidden by filters</span>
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

/**
 * The search field, across the row while it is open: its text is its own
 * (no store write per key), and the list filters on it a beat behind. Enter
 * or leaving it closes it, its text staying on the Filter face; Escape clears
 * it and closes it. Memoized: React rewrites a controlled input's name and
 * type on every render, so only a change of its text renders it.
 */
const SearchBox = memo(function SearchBox({ text, set, onDone }: { text: string; set: PriorityFiltersState["set"]; onDone: () => void }) {
  const onText = (q: string) => set({ q });
  return (
    <span className="relative flex min-w-0 flex-1 items-center">
      <Search className="pointer-events-none absolute left-2 size-3 text-sol-text-dim" aria-hidden />
      <input
        type="text"
        data-priorities-search
        autoFocus
        value={text}
        onChange={(e) => onText(e.target.value)}
        onBlur={onDone}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onDone();
            return;
          }
          if (e.key !== "Escape") return;
          e.preventDefault();
          e.stopPropagation();
          onText("");
          onDone();
        }}
        placeholder="Search priorities"
        aria-label="Search priorities"
        autoComplete="off"
        spellCheck={false}
        // A finger's 44px, and 16px text so the phone does not zoom in on focus.
        className={cn("h-6 w-full min-w-0 rounded-control bg-sol-text/[0.06] pl-7 pr-7 text-meta text-sol-text outline-none placeholder:text-sol-text-dim", COARSE_TALL, "[@media(pointer:coarse)]:text-base")}
      />
      <button
        type="button"
        data-search-clear
        aria-label="Clear search"
        // Kept from taking focus, so the field's blur does not close it before the click lands.
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => { onText(""); onDone(); }}
        className={cn(TOUCH_AREA, "absolute right-1 flex size-5 items-center justify-center rounded text-sol-text-dim hover:text-sol-text")}
      >
        <X className="size-3" aria-hidden />
      </button>
    </span>
  );
});

/** A menu's face (Group, Sort): its icon, the choice's short name, ⌄, as the rail's Group and Sort faces are drawn (components/InboxArrangeMenus). */
const FACE = cn(
  "flex shrink-0 items-center gap-1 h-6 px-2 rounded-control text-meta font-medium text-sol-text-secondary transition-colors hover:bg-sol-text/[0.06] hover:text-sol-text data-[state=open]:bg-sol-text/[0.06]",
  COARSE_TALL,
);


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

/** An option's mark, centred in a 16px box so every section's names line up. */
const MarkBox = ({ children }: { children: ReactNode }) => <span className="flex size-4 shrink-0 items-center justify-center">{children}</span>;

/** Each status as the page draws it: an active priority's cyan rank disc, the timeline's check, the folds' session marks. */
const STATUS_MARK: Record<StatusFacet, ReactNode> = {
  active: <span aria-hidden className="size-2.5 rounded-full bg-sol-cyan" />,
  completed: <Check className="size-3 text-sol-green" strokeWidth={3} aria-hidden />,
  set_aside: <SessionStatusMark status="stashed" size={12} />,
  quiet: <SessionStatusMark status="idle" size={12} />,
};

const ITEM_MARK: Record<ItemFacet, ReactNode> = {
  needs_you: <SessionStatusMark status="needs_you" size={12} />,
  working: <SessionStatusMark status="working" size={12} />,
  idle: <SessionStatusMark status="idle" size={12} />,
  unstarted: <CircleDashed className="size-3 text-sol-text-dim" aria-hidden />,
};

const toggled = <T,>(list: readonly T[], v: T): T[] => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

/**
 * Filter: every facet with each option's faceted count. A person whose count is 0 is left
 * out unless picked; every workspace is listed. Not modal, like Group.
 */
function FilterMenu({ filtering, terms, onClear, counts, people, workspaces, showWorkspaces, onToggleWorkspace }: {
  filtering: PriorityFiltersState;
  /** What narrows or widens the list, by name: the face says them, and × clears them. */
  terms: readonly string[];
  onClear: () => void;
  counts: FacetCounts;
  people: readonly FilterPerson[];
  workspaces: PageControls["workspaces"];
  showWorkspaces: boolean;
  onToggleWorkspace: (key: string) => void;
}) {
  const { filters, hidden, set } = filtering;
  const filtered = terms.length > 0;
  const listedPeople = people.filter((p) => (counts.people[p.user_id] ?? 0) > 0 || filters.people.includes(p.user_id));
  return (
    <DropdownMenu modal={false}>
      {/* The rail's Filter face (components/RailFilterMenu): the terms by name while any is on, with an × that clears them. */}
      <span className="flex min-w-0 shrink items-center">
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            data-filter-menu
            data-active={filtered || undefined}
            aria-label={filtered ? `Filter: ${terms.join(", ")}` : "Filter"}
            title={filtered ? terms.join(", ") : undefined}
            className={cn(
              "flex min-w-0 items-center gap-1 h-6 px-2 rounded-control text-meta font-medium transition-colors data-[state=open]:bg-sol-text/[0.06]",
              COARSE_TALL,
              filtered ? "rounded-r-none bg-sol-text/[0.06] text-sol-text hover:bg-sol-text/[0.09]" : "text-sol-text-secondary hover:bg-sol-text/[0.06] hover:text-sol-text",
            )}
          >
            <ListFilter className="size-3 shrink-0" aria-hidden />
            <span data-filter-face-text className="truncate">{filtered ? terms.join(", ") : "Filter"}</span>
            {!filtered && <ChevronDown className="size-2.5 shrink-0 opacity-60" aria-hidden />}
          </button>
        </DropdownMenuTrigger>
        {filtered && (
          <button
            type="button"
            data-clear-filters
            onClick={onClear}
            aria-label="Clear filter"
            title="Clear filter"
            className={cn("flex size-6 shrink-0 items-center justify-center rounded-control rounded-l-none bg-sol-text/[0.06] text-sol-text-dim transition-colors hover:bg-sol-text/[0.09] hover:text-sol-text", COARSE_SQUARE)}
          >
            <X className="size-3" aria-hidden />
          </button>
        )}
      </span>
      <DropdownMenuContent align="start" className="w-64 max-h-[min(70vh,var(--radix-dropdown-menu-content-available-height))] overflow-y-auto">
        {/* Person last: its length changes with the workspaces picked, and above them it would move every row below it. */}
        {showWorkspaces && (
          <>
            <DropdownMenuLabel className={SECTION_LABEL}>Workspace</DropdownMenuLabel>
            {workspaces.map((w) => (
              <Option key={w.key} id={`ws:${w.key}`} checked={!hidden.includes(w.key)} count={counts.workspaces[w.key] ?? 0} onToggle={() => onToggleWorkspace(w.key)} mark={<WorkspaceMark workspace={w.key} className="size-3.5 shrink-0" />}>
                {w.name}
              </Option>
            ))}
          </>
        )}
        {showWorkspaces && <DropdownMenuSeparator />}
        <DropdownMenuLabel className={SECTION_LABEL}>Status</DropdownMenuLabel>
        {STATUS_FACETS.map((s) => (
          <Option key={s} id={`status:${s}`} checked={filters.statuses.includes(s)} count={counts.statuses[s]} onToggle={() => set({ statuses: toggled(filters.statuses, s) })} mark={<MarkBox>{STATUS_MARK[s]}</MarkBox>}>
            {STATUS_LABEL[s]}
          </Option>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuLabel className={SECTION_LABEL}>Items</DropdownMenuLabel>
        {ITEM_FACETS.map((m) => (
          <Option key={m} id={`item:${m}`} checked={filters.items.includes(m)} count={counts.items[m]} onToggle={() => set({ items: toggled(filters.items, m) })} mark={<MarkBox>{ITEM_MARK[m]}</MarkBox>}>
            {ITEM_LABEL[m]}
          </Option>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuLabel className={SECTION_LABEL}>More</DropdownMenuLabel>
        <Option id="critical" checked={filters.critical} count={counts.critical} onToggle={() => set({ critical: !filters.critical })} mark={<MarkBox><Flag className="size-3 text-sol-orange" aria-hidden /></MarkBox>}>Open critical tasks</Option>
        <Option id="plan" checked={filters.plan} count={counts.plan} onToggle={() => set({ plan: !filters.plan })} mark={<MarkBox><Mark id="entity.plan" labeled><MapIcon className="size-3 text-sol-violet" aria-hidden /></Mark></MarkBox>}>Has a plan</Option>
        {listedPeople.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className={SECTION_LABEL}>Person</DropdownMenuLabel>
            {listedPeople.map((p) => (
              <Option key={p.user_id} id={`person:${p.user_id}`} checked={filters.people.includes(p.user_id)} count={counts.people[p.user_id] ?? 0} onToggle={() => set({ people: toggled(filters.people, p.user_id) })} mark={<Face name={p.name} image={p.image} />}>
                {p.name}
              </Option>
            ))}
          </>
        )}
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

/** One pick in Group or Sort: its name, ✓ on the current one. */
function Choice({ on, onSelect, children, ...data }: { on: boolean; onSelect: () => void; children: ReactNode } & Record<`data-${string}`, string>) {
  return (
    <DropdownMenuItem {...data} onSelect={() => afterMenuCloses(onSelect)} className="text-xs [@media(pointer:coarse)]:min-h-11">
      <span className="flex-1 whitespace-nowrap">{children}</span>
      {on && <Check className="size-3 text-sol-cyan" aria-hidden />}
    </DropdownMenuItem>
  );
}

/** Group: the sections the list draws. Not modal: a modal menu's scroll lock and body pointer block each restyle the whole page as they come and go (~180ms apiece on a busy list). */
function GroupMenu({ value, options, onChange }: { value: GroupBy; options: GroupBy[]; onChange: (g: GroupBy) => void }) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button type="button" data-group-by-picker aria-label={`Group by: ${GROUP_BY_LABEL[value]}`} title={`Group by: ${GROUP_BY_LABEL[value]}`} className={FACE}>
          <Layers className="size-3 shrink-0" aria-hidden />
          <span data-face-words="group" className="whitespace-nowrap">{GROUP_SHORT[value]}</span>
          <ChevronDown className="size-2.5 shrink-0 opacity-60" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-48">
        <DropdownMenuLabel className={SECTION_LABEL}>Group by</DropdownMenuLabel>
        {options.map((g) => <Choice key={g} data-group-by-option={g} on={g === value} onSelect={() => onChange(g)}>{GROUP_BY_LABEL[g]}</Choice>)}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Sort: the order inside each group. */
function SortMenu({ value, onChange }: { value: PrioritySort; onChange: (s: PrioritySort) => void }) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button type="button" data-sort-picker aria-label={`Sort: ${SORT_LABEL[value]}`} title={`Sort: ${SORT_LABEL[value]}`} className={FACE}>
          <ArrowUpDown className="size-3 shrink-0" aria-hidden />
          <span data-face-words="sort" className="whitespace-nowrap">{SORT_SHORT[value]}</span>
          <ChevronDown className="size-2.5 shrink-0 opacity-60" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-48">
        <DropdownMenuLabel className={SECTION_LABEL}>Sort</DropdownMenuLabel>
        {SORTS.map((s) => <Choice key={s} data-sort-option={s} on={s === value} onSelect={() => onChange(s)}>{SORT_LABEL[s]}</Choice>)}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** How the list is drawn, behind the rail's own options button (components/InboxViewOptions): one line per priority, the Completed timeline shown and its entries
 * expanded (the last week's, or all), and fold every heading. Its dot says the view is off its default. */
function ViewOptions({ view, onChange, folds }: { view: PrioritiesViewPrefs; onChange: (patch: PrioritiesViewPatch) => void; folds?: { allFolded: boolean; onToggle: () => void } }) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button type="button" data-priorities-view-options aria-label="View options" title="View options" className={cn("cc-panel__btn relative data-[state=open]:bg-sol-text/[0.06] data-[state=open]:text-sol-text", COARSE_SQUARE)}>
          <SlidersHorizontal className="size-3" aria-hidden />
          {viewOffDefault(view) && <span data-off-default aria-hidden className="absolute right-0 top-0 size-1.5 rounded-full bg-sol-cyan ring-1 ring-sol-bg" />}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52 text-xs">
        <DropdownMenuCheckboxItem data-compact-toggle checked={view.compact} onSelect={(e) => e.preventDefault()} onCheckedChange={(on) => onChange({ compact: !!on })} className={OPTION}>
          <Rows3 className="size-3.5 shrink-0 text-sol-text-dim" aria-hidden />
          <span className="flex-1">One line per priority</span>
        </DropdownMenuCheckboxItem>
        <DropdownMenuCheckboxItem data-show-completed checked={view.showCompleted} onSelect={(e) => e.preventDefault()} onCheckedChange={(on) => onChange({ show_completed: !!on })} className={OPTION}>
          <CircleCheck className="size-3.5 shrink-0 text-sol-text-dim" aria-hidden />
          <span className="flex-1">Show completed</span>
        </DropdownMenuCheckboxItem>
        {view.showCompleted && (
          <DropdownMenuCheckboxItem data-expand-recent checked={view.recentOpen} onSelect={(e) => e.preventDefault()} onCheckedChange={(on) => onChange({ recent_open: !!on })} className={OPTION}>
            <History className="size-3.5 shrink-0 text-sol-text-dim" aria-hidden />
            <span className="flex-1">Expand recently completed</span>
          </DropdownMenuCheckboxItem>
        )}
        {view.showCompleted && (
          <DropdownMenuCheckboxItem data-expand-completed checked={view.completedOpen} onSelect={(e) => e.preventDefault()} onCheckedChange={(on) => onChange({ completed_open: !!on })} className={OPTION}>
            <ListTree className="size-3.5 shrink-0 text-sol-text-dim" aria-hidden />
            <span className="flex-1">Expand completed</span>
          </DropdownMenuCheckboxItem>
        )}
        {folds && (
          <DropdownMenuItem data-collapse-all onSelect={() => afterMenuCloses(folds.onToggle)} className={cn(OPTION, "pl-8 modern:pl-8")}>
            {folds.allFolded ? <ChevronsUpDown className="size-3.5 shrink-0 text-sol-text-dim" aria-hidden /> : <ChevronsDownUp className="size-3.5 shrink-0 text-sol-text-dim" aria-hidden />}
            <span className="flex-1">{folds.allFolded ? "Expand all" : "Collapse all"}</span>
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
