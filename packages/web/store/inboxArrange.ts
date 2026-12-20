// The inbox's Group and Sort: two synced prefs (ui.inbox_group, ui.inbox_sort)
// plus the time sorts' direction (ui.inbox_sort_oldest_first). Group decides
// the sections; sort orders the sessions inside each one. An account that has
// written only the legacy ui.inbox_view_mode reads as the pair it meant. A
// leaf (no store imports) so the panel, keyboard order and the phone share it.
import { workspaceFeatureEnabled } from "@codecast/shared/contracts";
import type { InboxGroup, InboxSort, InboxViewMode, NoProjectGrouping } from "./clientPrefsTypes";
import { inboxViewModes } from "./inboxViewModes";
import { sortByPriority, type PriorityStanding } from "./priorityOrder";

export type InboxArrange = { group: InboxGroup; sort: InboxSort; oldestFirst: boolean };

export type InboxArrangeSource = {
  clientState?: {
    ui?: {
      inbox_group?: InboxGroup;
      inbox_sort?: InboxSort;
      inbox_sort_oldest_first?: boolean;
      inbox_view_mode?: InboxViewMode;
      inbox_flat_view?: boolean;
      active_team_id?: string | null;
    };
  };
  teams?: readonly unknown[] | null;
};

/** The pair a legacy view mode meant. */
export function arrangeOfMode(mode: InboxViewMode): { group: InboxGroup; sort: InboxSort } {
  switch (mode) {
    case "priorities": return { group: "status", sort: "priority" };
    case "grouped": return { group: "status", sort: "recent" };
    case "recent": return { group: "none", sort: "recent" };
    case "time": return { group: "none", sort: "created" };
    default: return { group: mode, sort: "recent" };
  }
}

/** The section structure a pair draws, as the legacy mode that drew it: the
 *  status sections ("priorities" when sorted by rank, else "grouped"), one
 *  flat list ("time" by creation, else "recent", which None + Priority sorts
 *  by rank), or the lens itself. Older clients read this off the synced
 *  inbox_view_mode the setters still write. */
export function modeOfArrange({ group, sort }: { group: InboxGroup; sort: InboxSort }): InboxViewMode {
  if (group === "status") return sort === "priority" ? "priorities" : "grouped";
  if (group === "none") return sort === "created" ? "time" : "recent";
  return group;
}

function prioritiesOn(s: InboxArrangeSource): boolean {
  const ui = s.clientState?.ui;
  return workspaceFeatureEnabled((s.teams ?? []) as Parameters<typeof workspaceFeatureEnabled>[0], ui?.active_team_id, "priorities");
}

/**
 * The arrangement on screen. The new prefs win field by field; with neither
 * written, the legacy mode decides (no mode at all opens on Status +
 * Priority). Sorting by priority in a workspace with Priorities off reads as
 * Recent, so nothing sorts by cached ranks there.
 */
export function resolveInboxArrange(s: InboxArrangeSource): InboxArrange {
  const { group, sort: stored } = storedInboxArrange(s.clientState?.ui);
  const sort = stored === "priority" && !prioritiesOn(s) ? "recent" : stored;
  return { group, sort, oldestFirst: arrangeHasDirection({ group, sort }) && resolveInboxOldestFirst(s.clientState?.ui) };
}

/** Whether the pair runs either way (the Sort menu's Newest/Oldest first).
 *  Priority has one order; so does Status + Recent, whose sections keep their
 *  own queue order (longest waiting first), which a direction would only mislabel. */
export function arrangeHasDirection({ group, sort }: { group: InboxGroup; sort: InboxSort }): boolean {
  return sort !== "priority" && !(group === "status" && sort === "recent");
}

// Every value this bundle draws. A newer client may sync one it doesn't know;
// that reads as unset, so an older bundle falls back rather than throws.
const GROUPS: Record<InboxGroup, true> = { none: true, status: true, bucket: true, plan: true, project: true, goal: true, reports: true, trigger: true, machine: true, browser: true };
const SORTS: Record<InboxSort, true> = { recent: true, created: true, priority: true };
const known = <T extends string>(v: T | undefined, set: Record<T, true>): T | undefined => (v && Object.prototype.hasOwnProperty.call(set, v) ? v : undefined);

/** The pair as stored, before any workspace rule: what a setter keeps of the
 *  field it does not change. */
export function storedInboxArrange(ui: NonNullable<InboxArrangeSource["clientState"]>["ui"]): { group: InboxGroup; sort: InboxSort } {
  const legacy = arrangeOfMode(ui?.inbox_view_mode ?? (ui?.inbox_flat_view ? "time" : "priorities"));
  const fallback = arrangeOfMode("priorities");
  return {
    group: known(ui?.inbox_group, GROUPS) ?? known(legacy.group, GROUPS) ?? fallback.group,
    sort: known(ui?.inbox_sort, SORTS) ?? legacy.sort,
  };
}

/** The structural view mode on screen (modeOfArrange of resolveInboxArrange):
 *  what every reader that branches on sections reads. */
export function resolveInboxViewMode(s: InboxArrangeSource): InboxViewMode {
  return modeOfArrange(resolveInboxArrange(s));
}

/** Whether the sorts list oldest first. An account on a legacy grouped mode
 *  (neither new pref written) never had the flag applied to its sections, so
 *  a flag left over from a flat view reads as off there. */
export function resolveInboxOldestFirst(ui: NonNullable<InboxArrangeSource["clientState"]>["ui"]): boolean {
  if (!ui?.inbox_group && !ui?.inbox_sort && storedInboxArrange(ui).group !== "none") return false;
  return ui?.inbox_sort_oldest_first ?? false;
}

/** How the Project view files sessions with no project (ui.inbox_no_project):
 *  by repo folder unless a person chose to gather them. Unset, or a value a
 *  newer client wrote that this bundle does not know, reads as by folder. */
export function resolveNoProjectGrouping(ui: { inbox_no_project?: NoProjectGrouping } | undefined): NoProjectGrouping {
  return ui?.inbox_no_project === "together" ? "together" : "folder";
}

/** What the Group by and Sort by menus offer, under inboxViewModes' availability
 *  rules: None and Status always, then each lens that has something to group
 *  by; Recent and Created always, Priority while the workspace has it on. */
export function inboxArrangeOptions(avail: Parameters<typeof inboxViewModes>[0]): { groups: InboxGroup[]; sorts: InboxSort[] } {
  return { groups: groupsOfModes(inboxViewModes(avail)), sorts: ["recent", "created", ...(avail.hasPriorities ? ["priority" as const] : [])] };
}

/** The groupings a list of view modes (inboxViewModes) offers: None, Status, then each lens in order. */
export function groupsOfModes(modes: readonly InboxViewMode[]): InboxGroup[] {
  const groups: InboxGroup[] = ["none", "status"];
  for (const mode of modes) {
    const { group } = arrangeOfMode(mode);
    if (!groups.includes(group)) groups.push(group);
  }
  return groups;
}

/** The grouping Ctrl+, moves to: the next one offered, wrapping. */
export function nextInboxGroup(offered: readonly InboxGroup[], current: InboxGroup): InboxGroup | null {
  if (!offered.length) return null;
  return offered[(offered.indexOf(current) + 1) % offered.length];
}

type ArrangeRow = { _id: string; started_at?: number; updated_at?: number; is_pinned?: boolean; is_deferred?: boolean; inbox_deferred_at?: number | null };

const createdKey = (s: ArrangeRow) => s.started_at ?? s.updated_at ?? 0;

// Defer is "send to the end": deferred rows sink below the rest, in the order
// they were deferred, so the latest defer lands under every earlier one
// whatever its own event time or the chosen sort.
export function compareDeferred(a: Pick<ArrangeRow, "is_deferred" | "inbox_deferred_at">, b: Pick<ArrangeRow, "is_deferred" | "inbox_deferred_at">): number {
  if (!!a.is_deferred !== !!b.is_deferred) return a.is_deferred ? 1 : -1;
  if (!a.is_deferred) return 0;
  return (a.inbox_deferred_at ?? 0) - (b.inbox_deferred_at ?? 0);
}

/**
 * One group's sessions in the chosen sort. Recent keeps the order the grouping
 * already gives (each grouping's own activity order: the status sections'
 * placement, the lenses' newest activity), flipped for oldest first; Created
 * orders by creation; Priority by the viewer's priority rank (sortByPriority,
 * stable: unranked rows follow in their recent order). `pinsLead` keeps pinned
 * rows at the head of the group in their own order, as every lens draws them;
 * `leadFirst` keeps the first row first (a plan group opens with its lead).
 * Deferred rows sink below the rest of the group in every sort (compareDeferred).
 */
export function arrangeRows<T extends ArrangeRow>(
  rows: readonly T[],
  { sort, oldestFirst }: { sort: InboxSort; oldestFirst: boolean },
  opts: { placeOf?: (s: T) => PriorityStanding; pinsLead?: boolean; leadFirst?: boolean } = {},
): T[] {
  if (opts.leadFirst && rows.length) return [rows[0], ...arrangeRows(rows.slice(1), { sort, oldestFirst }, { ...opts, leadFirst: false })];
  if (opts.pinsLead && rows.some((s) => s.is_pinned)) {
    const rest = arrangeRows(rows.filter((s) => !s.is_pinned), { sort, oldestFirst }, { placeOf: opts.placeOf });
    return [...rows.filter((s) => s.is_pinned), ...rest];
  }
  if (rows.some((s) => s.is_deferred)) {
    const live = arrangeRows(rows.filter((s) => !s.is_deferred), { sort, oldestFirst }, { placeOf: opts.placeOf });
    const deferred = rows.filter((s) => s.is_deferred).sort(compareDeferred);
    return [...live, ...deferred];
  }
  if (sort === "priority") return opts.placeOf ? sortByPriority(rows, opts.placeOf) : [...rows];
  if (sort === "recent") return oldestFirst ? [...rows].reverse() : [...rows];
  const dir = oldestFirst ? -1 : 1;
  return [...rows].sort((a, b) => dir * (createdKey(b) - createdKey(a) || b._id.localeCompare(a._id)));
}
