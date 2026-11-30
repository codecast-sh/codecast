// The Prompts page's control line, drawn as /priorities' toolbar is: the
// search box, Filter (people and projects with each one's count, and tapped
// decision answers), Sort (columns, then prompts), and on the right the Show
// chips, which pick the facts each run of prompts names. A second line lists
// each filter that is on, with Clear all.
import { memo, useRef, useState, type ReactNode } from "react";
import { useMountEffect } from "../../hooks/useMountEffect";
import { ArrowUpDown, Check, Filter, Search, X } from "lucide-react";
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { modernButton } from "../ui/modernLook";
import { Avatar } from "../tasks/TaskCommentStream";
import { TOUCH_AREA } from "../../lib/priorityList";
import { cn } from "../../lib/utils";
import { COLUMN_SORTS, COLUMN_SORT_LABEL, SHOW_KINDS, SHOW_LABEL, type ColumnSort, type PromptFilters, type ShowKind } from "./promptFilters";

export type ToolbarPerson = { userId: string; name: string; image?: string };

const FIELD = cn(
  "flex h-7 shrink-0 items-center gap-1 rounded-[5px] px-1.5 text-meta font-medium text-sol-text-secondary transition-colors hover:bg-sol-text/[0.06] hover:text-sol-text data-[state=open]:bg-sol-text/[0.06]",
  modernButton({ variant: "ghost", size: "xs" }, "modern:text-sol-text modern:data-[state=open]:bg-sol-text/[0.06]"),
  TOUCH_AREA,
);
const ON = "bg-sol-text/[0.08] text-sol-text modern:bg-sol-text/[0.08]";
const OPTION = "gap-2 text-xs [@media(pointer:coarse)]:min-h-11";
const SECTION_LABEL = "text-mark uppercase tracking-wide text-sol-text-dim";

export function PromptsToolbar({ filters, onChange, onSearch, people, projects, counts }: {
  filters: PromptFilters;
  onChange: (f: PromptFilters) => void;
  onSearch: (q: string) => void;
  /** Everyone who typed this day, the viewer first. */
  people: ToolbarPerson[];
  /** Every project typed into this day. */
  projects: string[];
  counts: { people: Map<string, number>; projects: Map<string, number> };
}) {
  const set = (patch: Partial<PromptFilters>) => onChange({ ...filters, ...patch });
  const toggle = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  const nameOf = (id: string) => people.find((p) => p.userId === id)?.name ?? "Someone";
  const pills: { key: string; label: string; remove: () => void }[] = [
    ...filters.people.map((id) => ({ key: `p:${id}`, label: nameOf(id), remove: () => set({ people: filters.people.filter((x) => x !== id) }) })),
    ...filters.projects.map((p) => ({ key: `r:${p}`, label: p, remove: () => set({ projects: filters.projects.filter((x) => x !== p) }) })),
    ...(filters.hideTaps ? [{ key: "taps", label: "No tapped answers", remove: () => set({ hideTaps: false }) }] : []),
  ];
  const sortOff = filters.cols !== "prompts" || filters.newestFirst;
  return (
    <div data-prompts-toolbar className="shrink-0 border-b border-sol-border/40 px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <SearchBox onSearch={onSearch} />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" data-prompts-filter className={cn(FIELD, pills.length > 0 && ON)}>
              <Filter className="size-3.5" aria-hidden />Filter{pills.length > 0 && <span className="tabular-nums text-sol-text-dim">{pills.length}</span>}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-[70vh] w-64 overflow-y-auto">
            <DropdownMenuLabel className={SECTION_LABEL}>People</DropdownMenuLabel>
            {people.map((p) => (
              <Option key={p.userId} id={`person:${p.userId}`} checked={filters.people.includes(p.userId)} count={counts.people.get(p.userId) ?? 0} onToggle={() => set({ people: toggle(filters.people, p.userId) })} mark={<Avatar name={p.name} image={p.image} />}>
                {p.name}
              </Option>
            ))}
            {projects.length > 0 && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel className={SECTION_LABEL}>Projects</DropdownMenuLabel>
                {projects.map((p) => (
                  <Option key={p} id={`project:${p}`} checked={filters.projects.includes(p)} count={counts.projects.get(p) ?? 0} onToggle={() => set({ projects: toggle(filters.projects, p) })}>
                    {p}
                  </Option>
                ))}
              </>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuCheckboxItem data-filter-option="taps" checked={filters.hideTaps} onSelect={(e) => e.preventDefault()} onCheckedChange={() => set({ hideTaps: !filters.hideTaps })} className={OPTION}>
              Hide tapped answers
            </DropdownMenuCheckboxItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" data-prompts-sort className={cn(FIELD, sortOff && ON)}>
              <ArrowUpDown className="size-3.5" aria-hidden />{COLUMN_SORT_LABEL[filters.cols]}{filters.newestFirst && " · newest"}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-48">
            <DropdownMenuLabel className={SECTION_LABEL}>Columns</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={filters.cols} onValueChange={(v) => set({ cols: v as ColumnSort })}>
              {COLUMN_SORTS.map((c) => <DropdownMenuRadioItem key={c} value={c} data-sort-option={c} className={OPTION}>{COLUMN_SORT_LABEL[c]}</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className={SECTION_LABEL}>Prompts</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={filters.newestFirst ? "new" : "old"} onValueChange={(v) => set({ newestFirst: v === "new" })}>
              <DropdownMenuRadioItem value="old" data-sort-option="old" className={OPTION}>Oldest first</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="new" data-sort-option="new" className={OPTION}>Newest first</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <div data-show-chips className="ml-auto flex flex-wrap items-center gap-0.5">
          <span className="mr-1 text-meta text-sol-text-dim">Show</span>
          {SHOW_KINDS.map((k) => <ShowChip key={k} kind={k} on={filters.show.includes(k)} onToggle={() => set({ show: toggle(filters.show, k) })} />)}
        </div>
      </div>
      {pills.length > 0 && (
        <div data-filter-row className="flex flex-wrap items-center gap-1.5 pt-2">
          {pills.map((p) => (
            <span key={p.key} data-filter-pill={p.key} className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-[5px] border border-sol-text bg-sol-text pl-2 pr-0.5 text-meta font-semibold text-sol-bg">
              {p.label}
              <button type="button" aria-label={`Remove ${p.label}`} onClick={p.remove} className={cn("flex size-6 items-center justify-center rounded text-sol-bg hover:bg-sol-bg/20", TOUCH_AREA)}>
                <X className="size-3.5" strokeWidth={2.5} aria-hidden />
              </button>
            </span>
          ))}
          <button type="button" data-clear-filters onClick={() => set({ people: [], projects: [], hideTaps: false })} className={cn("h-7 shrink-0 rounded px-1.5 text-meta font-medium text-sol-text-muted hover:bg-sol-text/[0.06] hover:text-sol-text", TOUCH_AREA)}>
            Clear all
          </button>
        </div>
      )}
    </div>
  );
}

function ShowChip({ kind, on, onToggle }: { kind: ShowKind; on: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      data-show={kind}
      aria-pressed={on}
      onClick={onToggle}
      className={cn("inline-flex h-6 items-center gap-1 rounded-full border px-2 text-meta transition-colors", TOUCH_AREA, on ? "border-sol-text-muted/60 text-sol-text" : "border-transparent text-sol-text-dim hover:border-sol-border")}
    >
      {on && <Check className="size-3" strokeWidth={2.5} aria-hidden />}
      {SHOW_LABEL[kind]}
    </button>
  );
}

function Option({ id, checked, count, onToggle, mark, children }: { id: string; checked: boolean; count: number; onToggle: () => void; mark?: ReactNode; children: ReactNode }) {
  return (
    <DropdownMenuCheckboxItem
      data-filter-option={id}
      checked={checked}
      // Stays open: several are picked in one visit.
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

/** The search box: its text is its own, and the columns filter on it a beat behind, so a keystroke renders only the box. Escape clears it, then leaves it. */
const SearchBox = memo(function SearchBox({ onSearch }: { onSearch: (q: string) => void }) {
  const [text, setTextNow] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useMountEffect(() => () => clearTimeout(timer.current));
  const setText = (q: string) => {
    setTextNow(q);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => onSearch(q), 150);
  };
  return (
    <span className="relative flex w-56 min-w-0 shrink items-center">
      <Search className="pointer-events-none absolute left-2 size-3.5 text-sol-text-dim" aria-hidden />
      <input
        type="text"
        data-prompts-search
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Escape") return;
          e.preventDefault();
          e.stopPropagation();
          if (text) setText("");
          else e.currentTarget.blur();
        }}
        placeholder="Search prompts"
        aria-label="Search prompts"
        autoComplete="off"
        spellCheck={false}
        className="h-7 w-full min-w-0 rounded-control border border-sol-border bg-sol-bg-alt pl-7 pr-7 text-meta text-sol-text outline-none placeholder:text-sol-text-dim focus:border-sol-text-dim [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:text-base"
      />
      {text && (
        <button type="button" data-search-clear aria-label="Clear search" onClick={() => setText("")} className={cn(TOUCH_AREA, "absolute right-1.5 flex size-5 items-center justify-center rounded text-sol-text-dim hover:text-sol-text")}>
          <X className="size-3" aria-hidden />
        </button>
      )}
    </span>
  );
});
