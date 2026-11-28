// THROWAWAY MOCK (pl-1154 ct-103038): /priorities' filter and sort bar.
// State is local (useState in PrioritiesView); nothing persists, nothing writes
// the priorities_view pref except the untouched Group by and Compact.
import { useCallback, useRef, useState, type ReactNode } from "react";
import { ArrowUpDown, Check, ChevronDown, Filter, Layers, Rows3, Search, User, X } from "lucide-react";
import { useInboxStore } from "../../store/inboxStore";
import { workspaceMarkOf } from "../../store/priorityOrder";
import { GROUP_BY_LABEL, type GroupBy, type PageControls } from "../../lib/prioritySections";
import type { PrioritiesViewPrefs, usePrioritiesView } from "../../hooks/usePriorities";
import { TOUCH_AREA, type ListLayout } from "../../lib/priorityList";
import type { PriorityRow } from "../../lib/priorities";
import { cn } from "../../lib/utils";
import { sameEdges, scrollEdges, type ScrollEdges } from "../../lib/scrollEdges";
import { TeamIcon } from "../TeamIcon";
import { SessionStatusMark } from "../inbox/SessionStatusMark";
import { Face } from "./PrioritySections";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { modernButton } from "../ui/modernLook";
import { SquarePen } from "lucide-react";
import { NeedsYouMark } from "./parts";

/** A workspace's mark: the person icon for the viewer's own, else its team's icon in its colour. */
export function WorkspaceMark({ workspace, className }: { workspace: string; className?: string }) {
  const teams = useInboxStore((s) => s.teams);
  const viewerId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  const mark = workspaceMarkOf(workspace, teams, viewerId);
  if (!mark || mark.personal) return <User aria-hidden className={cn("text-sol-text-muted", className)} />;
  return <TeamIcon icon={mark.icon} color={mark.color} className={className} />;
}

// ── Mock filter model ──
export type MockSort = "rank" | "recent" | "needs_you" | "critical" | "newest";
export const SORT_LABEL: Record<MockSort, string> = { rank: "Rank", recent: "Recent activity", needs_you: "Needs you first", critical: "Most open critical", newest: "Newest" };
type Milestone = "needs_you" | "working" | "dormant" | "idle" | "start";
const MILESTONE_LABEL: Record<Milestone, string> = { needs_you: "Needs you", working: "Working", dormant: "Sleeping", idle: "Idle", start: "Nobody on it" };
const STATUS_LABEL: Record<string, string> = { active: "Active", done: "Done", set_aside: "Set aside", quiet: "Quiet" };

export type MockFilters = { q: string; people: string[]; status: string[]; milestones: Milestone[]; critical: boolean; plan: boolean; sort: MockSort; hidden: string[] };
export const emptyFilters = (hidden: string[]): MockFilters => ({ q: "", people: [], status: [], milestones: [], critical: false, plan: false, sort: "rank", hidden });
export const filtersOn = (f: MockFilters) => !!f.q || f.people.length + f.status.length + f.milestones.length > 0 || f.critical || f.plan;

function milestonesOf(r: PriorityRow): Set<Milestone> {
  const out = new Set<Milestone>();
  const links = r.links ?? r.mapped_links ?? [];
  for (const s of r.steps) {
    if (s.done) continue;
    const sessions = links.find((l) => l.key === s.key)?.sessions ?? [];
    const live = sessions.filter((x) => x.state !== "done" && x.state !== "killed");
    if (!live.length) { out.add("start"); continue; }
    for (const x of live) if (x.state === "needs_you" || x.state === "working" || x.state === "dormant" || x.state === "idle") out.add(x.state);
  }
  return out;
}

type Facet = "people" | "status" | "milestones" | "critical" | "plan" | "q";
/** Does `r` match every facet but `skip`? */
function matches(r: PriorityRow, f: MockFilters, skip?: Facet): boolean {
  if (skip !== "people" && f.people.length && !f.people.includes(String(r.user_id))) return false;
  if (skip !== "status" && f.status.length && !f.status.includes(r.status)) return false;
  if (skip !== "milestones" && f.milestones.length) { const m = milestonesOf(r); if (!f.milestones.some((x) => m.has(x))) return false; }
  if (skip !== "critical" && f.critical && !(r.counts.critical_total - r.counts.critical_done > 0)) return false;
  if (skip !== "plan" && f.plan && !r.plan) return false;
  if (skip !== "q" && f.q) {
    const q = f.q.toLowerCase();
    if (!r.title.toLowerCase().includes(q) && !r.steps.some((s) => s.title.toLowerCase().includes(q))) return false;
  }
  return true;
}
export const applyFilters = (rows: readonly PriorityRow[], f: MockFilters) => rows.filter((r) => r.status !== "merged" && matches(r, f));

const toggleIn = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

export function PrioritiesToolbar({ controls, view, groupBy, onChange, layout, rows, filters, setFilters }: {
  controls: PageControls;
  view: PrioritiesViewPrefs;
  groupBy: GroupBy;
  onChange: ReturnType<typeof usePrioritiesView>[1];
  layout: ListLayout;
  rows: readonly PriorityRow[];
  filters: MockFilters;
  setFilters: (f: MockFilters) => void;
}) {
  const phone = layout === "phone";
  const [edges, setEdges] = useState<ScrollEdges>({ left: false, right: false });
  const measureChips = useCallback((el: HTMLElement) => {
    const next = scrollEdges(el.scrollLeft, el.clientWidth, el.scrollWidth);
    setEdges((e) => (sameEdges(e, next) ? e : next));
  }, []);
  const observer = useRef<ResizeObserver | null>(null);
  const chipsRef = useCallback((el: HTMLDivElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el) return;
    measureChips(el);
    if (typeof ResizeObserver === "undefined") return;
    observer.current = new ResizeObserver(() => measureChips(el));
    observer.current.observe(el);
    for (const chip of el.children) observer.current.observe(chip);
  }, [measureChips]);
  const set = (patch: Partial<MockFilters>) => setFilters({ ...filters, ...patch });
  const toggleWorkspace = (key: string) => set({ hidden: toggleIn(filters.hidden, key) });

  const people = new Map<string, { name: string; image: string | null; mine: boolean }>();
  for (const r of rows) if (!people.has(String(r.user_id))) people.set(String(r.user_id), { name: r.mine ? "You" : r.owner, image: r.owner_image, mine: r.mine });
  const personName = (id: string) => people.get(id)?.name ?? "Someone";

  const pills: Array<{ key: string; label: string; clear: () => void }> = [
    ...filters.people.map((p) => ({ key: `p:${p}`, label: personName(p), clear: () => set({ people: filters.people.filter((x) => x !== p) }) })),
    ...filters.status.map((s) => ({ key: `s:${s}`, label: STATUS_LABEL[s] ?? s, clear: () => set({ status: filters.status.filter((x) => x !== s) }) })),
    ...filters.milestones.map((m) => ({ key: `m:${m}`, label: MILESTONE_LABEL[m], clear: () => set({ milestones: filters.milestones.filter((x) => x !== m) }) })),
    ...(filters.critical ? [{ key: "crit", label: "Critical open", clear: () => set({ critical: false }) }] : []),
    ...(filters.plan ? [{ key: "plan", label: "Has a plan", clear: () => set({ plan: false }) }] : []),
  ];
  const on = pills.length > 0;
  const showRow2 = controls.showChips || on;

  const iconBtn = phone ? "size-11 justify-center modern:size-11" : cn("h-7 px-1.5", TOUCH_AREA);

  const chips = controls.workspaces.map((w) => {
    const shown = !filters.hidden.includes(w.key);
    return (
      <button
        key={w.key}
        type="button"
        data-workspace-chip={w.key}
        aria-pressed={shown}
        onClick={() => toggleWorkspace(w.key)}
        className={cn(
          "inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 text-meta font-medium transition-colors",
          TOUCH_AREA,
          shown ? "border-sol-border bg-sol-bg-alt text-sol-text hover:bg-sol-bg-highlight" : "border-dashed border-sol-border text-sol-text-dim hover:text-sol-text-muted",
        )}
      >
        <WorkspaceMark workspace={w.key} className={cn("size-3.5 shrink-0", !shown && "opacity-50")} />
        {w.name}
      </button>
    );
  });
  const pillEls = pills.map((p) => (
    <button
      key={p.key}
      type="button"
      data-filter-pill={p.key}
      onClick={p.clear}
      aria-label={`Remove filter ${p.label}`}
      className={cn(
        "inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-sol-cyan/40 bg-sol-cyan/10 pl-2.5 pr-1.5 text-meta font-medium text-sol-text transition-colors hover:bg-sol-cyan/20",
        TOUCH_AREA,
      )}
    >
      {p.label}
      <X className="size-3 text-sol-text-muted" aria-hidden />
    </button>
  ));
  const clearAll = on && (
    <button
      type="button"
      data-clear-filters
      onClick={() => setFilters(emptyFilters(filters.hidden))}
      className={cn("h-7 shrink-0 whitespace-nowrap rounded-control px-1.5 text-meta font-medium text-sol-text-muted hover:bg-sol-text/[0.06] hover:text-sol-text", TOUCH_AREA)}
    >
      Clear all
    </button>
  );

  return (
    <div data-priorities-toolbar className="flex min-w-0 flex-col gap-2 pb-1 pt-3">
      <div className="flex min-w-0 items-center gap-2">
        <label
          className={cn(
            "flex items-center gap-1.5 rounded-control border border-sol-border bg-sol-bg-alt px-2 text-sol-text-dim focus-within:border-sol-text-dim/60",
            phone ? "h-11 min-w-0 flex-1" : "h-7 w-60",
          )}
        >
          <Search className="size-3.5 shrink-0" aria-hidden />
          <input
            data-priorities-search
            value={filters.q}
            onChange={(e) => set({ q: e.target.value })}
            onKeyDown={(e) => { if (e.key === "Escape") set({ q: "" }); }}
            placeholder="Filter priorities"
            className={cn("min-w-0 flex-1 bg-transparent text-sol-text outline-none placeholder:text-sol-text-dim", phone ? "text-base" : "text-meta")}
          />
          {filters.q && <button type="button" onClick={() => set({ q: "" })} aria-label="Clear search"><X className="size-3" /></button>}
        </label>
        <FilterMenu rows={rows} filters={filters} set={set} people={people} controls={controls} toggleWorkspace={toggleWorkspace} phone={phone} count={pills.length} iconBtn={iconBtn} />
        <SortPicker value={filters.sort} onChange={(sort) => set({ sort })} phone={phone} iconBtn={iconBtn} />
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
            {!phone && "Compact"}
          </button>
        </div>
      </div>
      {showRow2 && (phone ? (
        <div className="flex min-w-0 items-center gap-1.5">
          {controls.showChips && (
            <div
              ref={chipsRef}
              onScroll={(e) => measureChips(e.currentTarget)}
              data-workspace-chips
              style={{ maskImage: fadeMask(edges), WebkitMaskImage: fadeMask(edges) }}
              className="flex min-w-0 flex-1 gap-1.5 overflow-x-auto py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            >
              {chips}
            </div>
          )}
          {pillEls}
          {clearAll}
        </div>
      ) : (
        <div data-workspace-chips className="flex min-w-0 flex-wrap items-center gap-1.5">
          {controls.showChips && chips}
          {controls.showChips && on && <span aria-hidden className="mx-0.5 h-4 w-px bg-sol-border" />}
          {pillEls}
          {clearAll}
        </div>
      ))}
    </div>
  );
}

const FADE = "40px";
const fadeMask = ({ left, right }: ScrollEdges) =>
  `linear-gradient(to right, ${left ? "transparent" : "black"}, black ${FADE}, black calc(100% - ${FADE}), ${right ? "transparent" : "black"})`;

const TRIGGER = "relative flex shrink-0 items-center gap-1 rounded-[5px] text-meta font-medium text-sol-text-secondary transition-colors hover:bg-sol-text/[0.06] hover:text-sol-text data-[state=open]:bg-sol-text/[0.06]";
const triggerLook = (iconBtn: string) => cn(TRIGGER, modernButton({ variant: "ghost", size: "xs" }, "modern:text-sol-text modern:data-[state=open]:bg-sol-text/[0.06]"), iconBtn);

function FilterRow({ checked, onToggle, icon, label, count }: { checked: boolean; onToggle: () => void; icon?: ReactNode; label: string; count: number }) {
  return (
    <DropdownMenuItem
      onSelect={(e) => { e.preventDefault(); onToggle(); }}
      className={cn("gap-2 text-xs [@media(pointer:coarse)]:min-h-11", count === 0 && !checked && "opacity-50")}
    >
      <span className={cn("flex size-3.5 shrink-0 items-center justify-center rounded-[3px] border", checked ? "border-sol-cyan bg-sol-cyan text-sol-bg" : "border-sol-border")}>
        {checked && <Check className="size-2.5" strokeWidth={3} aria-hidden />}
      </span>
      {icon && <span className="flex w-4 shrink-0 justify-center">{icon}</span>}
      <span className="flex-1 truncate">{label}</span>
      <span className="tabular-nums text-sol-text-dim">{count}</span>
    </DropdownMenuItem>
  );
}

const SectionLabel = ({ children }: { children: ReactNode }) => (
  <DropdownMenuLabel className="text-mark uppercase tracking-wide text-sol-text-dim">{children}</DropdownMenuLabel>
);

function FilterMenu({ rows, filters, set, people, controls, toggleWorkspace, phone, count, iconBtn }: {
  rows: readonly PriorityRow[];
  filters: MockFilters;
  set: (p: Partial<MockFilters>) => void;
  people: Map<string, { name: string; image: string | null; mine: boolean }>;
  controls: PageControls;
  toggleWorkspace: (key: string) => void;
  phone: boolean;
  count: number;
  iconBtn: string;
}) {
  const live = rows.filter((r) => r.status !== "merged");
  const shownWs = live.filter((r) => !filters.hidden.includes(r.workspace));
  const n = (facet: Facet, pred: (r: PriorityRow) => boolean, base = shownWs) => base.filter((r) => matches(r, filters, facet) && pred(r)).length;
  const peopleList = [...people.entries()].sort(([, a], [, b]) => Number(b.mine) - Number(a.mine) || a.name.localeCompare(b.name));
  const milestoneMark: Record<Milestone, ReactNode> = {
    needs_you: <span className="scale-[0.8]"><NeedsYouMark /></span>,
    working: <SessionStatusMark status="working" size={13} />,
    dormant: <SessionStatusMark status="dormant" size={13} />,
    idle: <SessionStatusMark status="idle" size={13} />,
    start: <span className="flex size-4 items-center justify-center rounded-[4px] bg-sol-blue text-white"><SquarePen className="size-2.5" aria-hidden /></span>,
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" data-filter-button aria-label="Filter" className={triggerLook(iconBtn)}>
          <Filter className="size-3.5 shrink-0" aria-hidden />
          {!phone && <span>Filter</span>}
          {count > 0 && (
            <span className={cn("flex h-4 min-w-4 items-center justify-center rounded-full bg-sol-cyan px-1 text-[10px] font-semibold tabular-nums leading-none text-sol-bg", phone && "absolute right-1 top-1")}>{count}</span>
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-[min(70vh,560px)] w-[280px] overflow-y-auto">
        <SectionLabel>Person</SectionLabel>
        {peopleList.map(([id, p]) => (
          <FilterRow key={id} checked={filters.people.includes(id)} onToggle={() => set({ people: toggleIn(filters.people, id) })} icon={<Face name={p.mine ? "You" : p.name} image={p.image} size={16} />} label={p.name} count={n("people", (r) => String(r.user_id) === id)} />
        ))}
        <DropdownMenuSeparator />
        <SectionLabel>Workspace</SectionLabel>
        {controls.workspaces.map((w) => (
          <FilterRow key={w.key} checked={!filters.hidden.includes(w.key)} onToggle={() => toggleWorkspace(w.key)} icon={<WorkspaceMark workspace={w.key} className="size-3.5" />} label={w.name} count={n("q", (r) => r.workspace === w.key && matches(r, filters), live)} />
        ))}
        <DropdownMenuSeparator />
        <SectionLabel>Status</SectionLabel>
        {(["active", "done", "set_aside", "quiet"] as const).map((s) => (
          <FilterRow key={s} checked={filters.status.includes(s)} onToggle={() => set({ status: toggleIn(filters.status, s) })} label={STATUS_LABEL[s]} count={n("status", (r) => r.status === s)} />
        ))}
        <DropdownMenuSeparator />
        <SectionLabel>Milestones</SectionLabel>
        {(Object.keys(MILESTONE_LABEL) as Milestone[]).map((m) => (
          <FilterRow key={m} checked={filters.milestones.includes(m)} onToggle={() => set({ milestones: toggleIn(filters.milestones, m) })} icon={milestoneMark[m]} label={MILESTONE_LABEL[m]} count={n("milestones", (r) => milestonesOf(r).has(m))} />
        ))}
        <DropdownMenuSeparator />
        <SectionLabel>More</SectionLabel>
        <FilterRow checked={filters.critical} onToggle={() => set({ critical: !filters.critical })} label="Critical milestones open" count={n("critical", (r) => r.counts.critical_total - r.counts.critical_done > 0)} />
        <FilterRow checked={filters.plan} onToggle={() => set({ plan: !filters.plan })} label="Has a plan" count={n("plan", (r) => !!r.plan)} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function SortPicker({ value, onChange, phone, iconBtn }: { value: MockSort; onChange: (s: MockSort) => void; phone: boolean; iconBtn: string }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" data-sort-picker aria-label={`Sorted by ${SORT_LABEL[value].toLowerCase()}`} className={triggerLook(iconBtn)}>
          <ArrowUpDown className="size-3.5 shrink-0" aria-hidden />
          {!phone && <span>Sort: {SORT_LABEL[value]}</span>}
          <ChevronDown className="size-2.5 shrink-0 opacity-60" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-48">
        <DropdownMenuLabel className="text-mark uppercase tracking-wide text-sol-text-dim">Sort</DropdownMenuLabel>
        {(Object.keys(SORT_LABEL) as MockSort[]).map((s) => (
          <DropdownMenuItem key={s} onSelect={() => onChange(s)} className="text-xs [@media(pointer:coarse)]:min-h-11">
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
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-group-by-picker
          aria-label={`Grouped by ${GROUP_BY_LABEL[value].toLowerCase()}`}
          className={triggerLook(phone ? "size-11 justify-center modern:size-11" : cn("h-7 px-1.5", TOUCH_AREA))}
        >
          <Layers className="size-3.5 shrink-0" aria-hidden />
          {!phone && <span>{GROUP_BY_LABEL[value]}</span>}
          <ChevronDown className="size-2.5 shrink-0 opacity-60" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-48">
        <DropdownMenuLabel className="text-mark uppercase tracking-wide text-sol-text-dim">Group by</DropdownMenuLabel>
        {options.map((g) => (
          <DropdownMenuItem key={g} data-group-by-option={g} onSelect={() => onChange(g)} className="text-xs [@media(pointer:coarse)]:min-h-11">
            <span className="flex-1 whitespace-nowrap">{GROUP_BY_LABEL[g]}</span>
            {g === value && <Check className="size-3 text-sol-cyan" aria-hidden />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
