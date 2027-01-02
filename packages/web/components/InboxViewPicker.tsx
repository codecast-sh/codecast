import { forwardRef } from "react";
import { ArrowDownUp, ArrowDownWideNarrow, ArrowUpNarrowWide, CalendarPlus, Check, ChevronDown, Flag, Folder, FolderKanban, Globe, History, Laptop, Layers, List, Map as MapIcon, Network, Tag, Target, Zap } from "lucide-react";
import type { InboxViewMode, NoProjectGrouping } from "../store/clientPrefsTypes";
import { ShortcutTooltip } from "./KeyboardShortcutsHelp";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { modernButton } from "./ui/modernLook";
import { useT } from "../hooks/useI18n";

type ViewOption = { key: InboxViewMode; label: string; icon: typeof List };

const VIEW_OPTIONS: Record<InboxViewMode, Omit<ViewOption, "key">> = {
  grouped: { label: "Status", icon: List },
  priorities: { label: "Priorities", icon: Target },
  recent: { label: "Recent", icon: History },
  time: { label: "Created", icon: CalendarPlus },
  bucket: { label: "Label", icon: Tag },
  plan: { label: "Plan", icon: MapIcon },
  project: { label: "Project", icon: FolderKanban },
  goal: { label: "Goal", icon: Flag },
  reports: { label: "Reports", icon: Network },
  trigger: { label: "Trigger", icon: Zap },
  machine: { label: "Machine", icon: Laptop },
  browser: { label: "Browser", icon: Globe },
};

// The views whose whole order is one sort: one list with no groups, which can
// run either way. Every other view is a grouping with its own order inside.
// The menu spells a sort out in full; the field keeps the short name.
const SORT_MENU_LABEL: Partial<Record<InboxViewMode, string>> = {
  recent: "Recent activity",
  time: "Date created",
};
const isSort = (mode: InboxViewMode) => mode in SORT_MENU_LABEL;

const SORT_OPTIONS = [
  { label: "Newest first", icon: ArrowDownWideNarrow, oldestFirst: false },
  { label: "Oldest first", icon: ArrowUpNarrowWide, oldestFirst: true },
] as const;

const SECTION_LABEL = "text-mark uppercase tracking-wide text-sol-text-dim";

type PickerButtonProps = { option: ViewOption; oldestFirst?: boolean } & React.ComponentPropsWithoutRef<"button">;

/** The picker's face, a labelled field: what the control does to the list
 *  (Sort or Group), then the current choice. A sort's icon is its direction;
 *  a grouping wears the arrange arrows, so the field reads as the place to
 *  reorder the list whatever it holds. */
const PickerButton = forwardRef<HTMLButtonElement, PickerButtonProps>(function PickerButton({ option, oldestFirst = false, ...rest }, ref) {
  const sort = isSort(option.key);
  const Icon = sort ? (oldestFirst ? ArrowUpNarrowWide : ArrowDownWideNarrow) : ArrowDownUp;
  return (
    <button
      ref={ref}
      type="button"
      data-inbox-view-picker
      data-arranged={sort ? "sort" : "group"}
      aria-label={sort ? `Sorted by ${SORT_MENU_LABEL[option.key]!.toLowerCase()}, ${oldestFirst ? "oldest" : "newest"} first` : `Grouped by ${option.label.toLowerCase()}`}
      className={`flex flex-shrink-0 items-center gap-1 h-[22px] px-1.5 rounded-[5px] text-meta font-medium text-sol-text-secondary hover:text-sol-text hover:bg-sol-text/[0.06] data-[state=open]:bg-sol-text/[0.06] transition-colors ${modernButton({ variant: "ghost", size: "xs" }, "modern:text-sol-text modern:data-[state=open]:bg-sol-text/[0.06]")}`}
      {...rest}
    >
      <Icon className="w-3 h-3 shrink-0" />
      <span data-picker-kind className="font-normal text-sol-text-dim">{sort ? "Sort" : "Group"}</span>
      <span data-picker-value>{option.label}</span>
      <ChevronDown className="w-2.5 h-2.5 shrink-0 opacity-60" />
    </button>
  );
});

/** The picker as a picture, for the marketing hero, which takes no clicks or keys. */
export function InboxViewPickerStill({ value }: { value: InboxViewMode }) {
  return <PickerButton option={{ key: value, ...VIEW_OPTIONS[value] }} tabIndex={-1} aria-hidden />;
}

// How the inbox is arranged, as one labelled field at the start of the rail
// header: it says Sort or Group and the current choice, and opens both lists,
// sorts first. `modes` is the panel's list, the same one Ctrl+, cycles through
// (setInboxViewModesShown). Under Project, `noProject` picks how sessions with
// no project are filed: by repo folder or together in one group. A choice is
// the person's own and stays until they change it (clientState.ui.inbox_view_mode).
export function InboxViewPicker({ value, onChange, modes, oldestFirst, onOldestFirstChange, noProject = "folder", onNoProject }: {
  value: InboxViewMode;
  onChange: (value: InboxViewMode) => void;
  modes: readonly InboxViewMode[];
  oldestFirst: boolean;
  onOldestFirstChange: (oldestFirst: boolean) => void;
  noProject?: NoProjectGrouping;
  onNoProject?: (grouping: NoProjectGrouping) => void;
}) {
  const t = useT();
  const options = modes.map((key) => ({ key, ...VIEW_OPTIONS[key] }));
  const current = options.find((option) => option.key === value) ?? options[0];
  if (!current) return null;
  const sorts = options.filter((option) => isSort(option.key));
  const groups = options.filter((option) => !isSort(option.key));
  const sorted = isSort(current.key);
  const item = (option: ViewOption, label: string) => {
    const OptionIcon = option.icon;
    return (
      <DropdownMenuItem key={option.key} data-view-option={option.key} onSelect={() => onChange(option.key)} className="text-xs">
        <OptionIcon className="w-3 h-3 mr-1.5 shrink-0" />
        <span className="flex-1">{t(label)}</span>
        {option.key === current.key && <Check className="w-3 h-3 text-sol-cyan" />}
      </DropdownMenuItem>
    );
  };
  return (
    <DropdownMenu>
      <ShortcutTooltip label={t("Sort or group sessions")} action="inbox.toggleFlatView" hint={t("cycles")} side="bottom">
        <DropdownMenuTrigger asChild>
          <PickerButton option={current} oldestFirst={sorted && oldestFirst} />
        </DropdownMenuTrigger>
      </ShortcutTooltip>
      <DropdownMenuContent align="start" className="w-44">
        {sorts.length > 0 && (
          <>
            <DropdownMenuLabel className={SECTION_LABEL}>{t("Sort by")}</DropdownMenuLabel>
            {sorts.map((option) => item(option, SORT_MENU_LABEL[option.key]!))}
            {sorted && (
              <>
                <DropdownMenuSeparator />
                {SORT_OPTIONS.map((option) => {
                  const OptionIcon = option.icon;
                  return (
                    <DropdownMenuItem key={option.label} data-sort-option={option.oldestFirst ? "oldest" : "newest"} onSelect={() => onOldestFirstChange(option.oldestFirst)} className="text-xs">
                      <OptionIcon className="w-3 h-3 mr-1.5 shrink-0" />
                      <span className="flex-1">{t(option.label)}</span>
                      {option.oldestFirst === oldestFirst && <Check className="w-3 h-3 text-sol-cyan" />}
                    </DropdownMenuItem>
                  );
                })}
              </>
            )}
          </>
        )}
        {sorts.length > 0 && groups.length > 0 && <DropdownMenuSeparator />}
        {groups.length > 0 && (
          <>
            <DropdownMenuLabel className={SECTION_LABEL}>{t("Group by")}</DropdownMenuLabel>
            {groups.map((option) => item(option, option.label))}
          </>
        )}
        {current.key === "project" && onNoProject && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className={SECTION_LABEL}>{t("No project")}</DropdownMenuLabel>
            <DropdownMenuItem data-no-project-option="folder" onSelect={() => onNoProject("folder")} className="text-xs">
              <Folder className="w-3 h-3 mr-1.5 shrink-0" />
              <span className="flex-1">{t("By folder")}</span>
              {noProject === "folder" && <Check className="w-3 h-3 text-sol-cyan" />}
            </DropdownMenuItem>
            <DropdownMenuItem data-no-project-option="together" onSelect={() => onNoProject("together")} className="text-xs">
              <Layers className="w-3 h-3 mr-1.5 shrink-0" />
              <span className="flex-1">{t("Together")}</span>
              {noProject === "together" && <Check className="w-3 h-3 text-sol-cyan" />}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
