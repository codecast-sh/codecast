// The rail header's Group and Sort: two menus over the two synced prefs
// (store/inboxArrange). Group decides the sections, Sort orders the sessions
// inside each one; Newest/Oldest first applies where the pair runs either way.
import { forwardRef } from "react";
import { ArrowDownWideNarrow, ArrowUpDown, ArrowUpNarrowWide, CalendarPlus, Check, ChevronDown, Flag, Folder, FolderKanban, Globe, History, Laptop, Layers, List, Map as MapIcon, Network, Square, Tag, Target, Zap, type LucideIcon } from "lucide-react";
import type { InboxGroup, InboxSort, NoProjectGrouping } from "../store/clientPrefsTypes";
import { ShortcutTooltip } from "./KeyboardShortcutsHelp";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu";

const GROUPS: Record<InboxGroup, { label: string; icon: LucideIcon }> = {
  none: { label: "None", icon: Square },
  status: { label: "Status", icon: List },
  bucket: { label: "Label", icon: Tag },
  plan: { label: "Plan", icon: MapIcon },
  project: { label: "Project", icon: FolderKanban },
  goal: { label: "Goal", icon: Flag },
  reports: { label: "Reports", icon: Network },
  trigger: { label: "Trigger", icon: Zap },
  machine: { label: "Machine", icon: Laptop },
  browser: { label: "Browser", icon: Globe },
};

// The menu spells a sort out; the face keeps the short name.
const SORTS: Record<InboxSort, { label: string; short: string; icon: LucideIcon }> = {
  recent: { label: "Recent activity", short: "Recent", icon: History },
  created: { label: "Date created", short: "Created", icon: CalendarPlus },
  priority: { label: "Priority", short: "Priority", icon: Target },
};

const HEAD = "text-mark uppercase tracking-wide text-sol-text-dim";

type FaceProps = { icon: LucideIcon; value: string; kind: string } & React.ComponentPropsWithoutRef<"button">;

/** A menu's face: its icon, the current choice, ⌄. */
const Face = forwardRef<HTMLButtonElement, FaceProps>(function Face({ icon: Icon, value, kind, ...rest }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      aria-label={`${kind}: ${value}`}
      className="flex flex-shrink-0 items-center gap-1 h-6 px-2 rounded-control text-meta font-medium text-sol-text-secondary hover:text-sol-text hover:bg-sol-text/[0.06] data-[state=open]:bg-sol-text/[0.06] transition-colors"
      {...rest}
    >
      <Icon className="w-3 h-3 shrink-0" />
      <span data-arrange-value>{value}</span>
      <ChevronDown className="w-2.5 h-2.5 shrink-0 opacity-60" />
    </button>
  );
});

/** The Group face as a picture, for the marketing hero, which takes no clicks or keys. */
export function InboxGroupStill({ group }: { group: InboxGroup }) {
  return <Face icon={Layers} kind="Group by" value={group === "none" ? "No groups" : GROUPS[group].label} tabIndex={-1} aria-hidden />;
}

function Row({ icon: Icon, label, on, onSelect, ...data }: { icon: LucideIcon; label: string; on: boolean; onSelect: () => void } & Record<`data-${string}`, string>) {
  return (
    <DropdownMenuItem onSelect={onSelect} className="text-xs" {...data}>
      <Icon className="w-3 h-3 mr-1.5 shrink-0" />
      <span className="flex-1">{label}</span>
      {on && <Check className="w-3 h-3 text-sol-cyan" />}
    </DropdownMenuItem>
  );
}

/** Group by: None, then the groupings this workspace offers (inboxArrangeOptions).
 *  Under Project, `noProject` picks how sessions with no project are filed:
 *  by repo folder or together in one group. */
export function InboxGroupMenu({ value, groups, onChange, noProject = "folder", onNoProject }: {
  value: InboxGroup;
  groups: readonly InboxGroup[];
  onChange: (g: InboxGroup) => void;
  noProject?: NoProjectGrouping;
  onNoProject?: (grouping: NoProjectGrouping) => void;
}) {
  return (
    <DropdownMenu>
      <ShortcutTooltip label={`Group by: ${value === "none" ? "No groups" : GROUPS[value].label}`} action="inbox.toggleFlatView" hint="cycles" side="bottom">
        <DropdownMenuTrigger asChild>
          <Face data-sv-group-menu icon={Layers} kind="Group by" value={value === "none" ? "No groups" : GROUPS[value].label} />
        </DropdownMenuTrigger>
      </ShortcutTooltip>
      <DropdownMenuContent align="start" className="w-44">
        <DropdownMenuLabel className={HEAD}>Group by</DropdownMenuLabel>
        <Row data-group-option="none" icon={GROUPS.none.icon} label={GROUPS.none.label} on={value === "none"} onSelect={() => onChange("none")} />
        <DropdownMenuSeparator />
        {groups.filter((g) => g !== "none").map((g) => (
          <Row key={g} data-group-option={g} icon={GROUPS[g].icon} label={GROUPS[g].label} on={g === value} onSelect={() => onChange(g)} />
        ))}
        {value === "project" && onNoProject && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className={HEAD}>No project</DropdownMenuLabel>
            <Row data-no-project-option="folder" icon={Folder} label="By folder" on={noProject === "folder"} onSelect={() => onNoProject("folder")} />
            <Row data-no-project-option="together" icon={Layers} label="Together" on={noProject === "together"} onSelect={() => onNoProject("together")} />
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Sort by: Recent activity, Date created, Priority (when on); `direction` offers Newest/Oldest first (arrangeHasDirection). */
export function InboxSortMenu({ value, sorts, direction, oldestFirst, onChange, onOldestFirst }: {
  value: InboxSort;
  sorts: readonly InboxSort[];
  direction: boolean;
  oldestFirst: boolean;
  onChange: (s: InboxSort) => void;
  onOldestFirst: (oldestFirst: boolean) => void;
}) {
  return (
    <DropdownMenu>
      <ShortcutTooltip label={`Sort by: ${SORTS[value].label}`} side="bottom">
        <DropdownMenuTrigger asChild>
          <Face data-sv-sort-menu icon={ArrowUpDown} kind="Sort by" value={SORTS[value].short} />
        </DropdownMenuTrigger>
      </ShortcutTooltip>
      <DropdownMenuContent align="start" className="w-44">
        <DropdownMenuLabel className={HEAD}>Sort by</DropdownMenuLabel>
        {sorts.map((s) => (
          <Row key={s} data-sort-option={s} icon={SORTS[s].icon} label={SORTS[s].label} on={s === value} onSelect={() => onChange(s)} />
        ))}
        {direction && (
          <>
            <DropdownMenuSeparator />
            <Row data-sort-direction="newest" icon={ArrowDownWideNarrow} label="Newest first" on={!oldestFirst} onSelect={() => onOldestFirst(false)} />
            <Row data-sort-direction="oldest" icon={ArrowUpNarrowWide} label="Oldest first" on={oldestFirst} onSelect={() => onOldestFirst(true)} />
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
