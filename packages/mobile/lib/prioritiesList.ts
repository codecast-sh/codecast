// What the phone's priorities (the list, app/priorities.tsx, and a priority's
// screen, app/priority/[id].tsx) say and offer, as pure functions over web's
// models (lib/priorityList), so they are tested without React Native: each
// item line's native route and the words after its title, the "4 done, 6 low
// priority" fold, the ten-day bars, the owner's ⋯ menus as sheet rows whose
// presses are web's writes (lib/priorityWrites), what a row says under its
// title (when a sleeping one wakes, where a past one stands), the list's
// filters and sort (web lib/priorityFilters) as the pref keeps them and the
// Filter and Sort sheets offer them, and the Completed timeline's bars (web
// lib/priorityTimeline completedTimeline holds the rest).
import { isOpenPriority, type PriorityRow } from '@codecast/shared/contracts/priorities';
import { ageLabel, checkLabel, itemActionable, itemAgeAt, itemTitle, raisableTask, sessionRowStatus, type ItemLine, type PriorityModel, type PrioritySessionLine } from '@codecast/web/lib/priorityList';
import { pastBadge, rankProvenance, wakesLabel, type PriorityWrites } from '@codecast/web/lib/priorities';
import { snoozeSheetItems } from './snoozePick';
import { GROUP_BY_LABEL, type GroupBy, type PageControls } from '@codecast/web/lib/prioritySections';
import type { ViewOptionsState } from '@codecast/web/lib/priorityGlance';
import {
  DEFAULT_FILTERS, ITEM_FACETS, ITEM_LABEL, SORTS, SORT_LABEL, STATUS_FACETS, STATUS_LABEL, isSleeping, rememberedFilters, storedFilters, storedSort,
  type FacetCounts, type FilterPerson, type FilterState, type ItemFacet, type PriorityFilters, type PrioritySort, type StatusFacet,
} from '@codecast/web/lib/priorityFilters';
import { SESSION_STATUS } from '@codecast/web/lib/sessionStatus';
import { taskVisual } from '@codecast/web/components/TaskStatusBadge';
import { mobileEntityRoute } from './linkRoutes';
import type { SheetItem } from './popups';

// ── A priority's items ──────────────────────────────────────────────────

/**
 * Where an item line opens on the phone: a session's screen (its target, the
 * lead a role's session rides when the answer is there, as web's href says),
 * a task's, a plan's. Never a web page.
 */
export function itemRoute(item: ItemLine): string | null {
  if (item.kind === 'task') return mobileEntityRoute('task', item.short_id);
  if (item.kind === 'plan') return mobileEntityRoute('plan', item.short_id);
  const target = item.href.startsWith('/conversation/') ? item.href.slice('/conversation/'.length) : item.id;
  return mobileEntityRoute('session', target);
}

// ── A priority its own session runs ─────────────────────────────────────

/** Where a priority's own session opens on the phone: its native session screen (the target web's href names), never a web page. */
export function prioritySessionRoute(session: PrioritySessionLine): string | null {
  const target = session.href.startsWith('/conversation/') ? session.href.slice('/conversation/'.length) : session.id;
  return mobileEntityRoute('session', target);
}

/** Where a list row's title opens: on its owner's row of a priority its session runs (model.session), that session's screen; else the priority's screen. */
export function priorityTitleRoute(model: Pick<PriorityModel, 'row' | 'session'>): string {
  return (model.session && prioritySessionRoute(model.session)) || `/priority/${model.row.short_id}`;
}

/**
 * What a line says after its title (web Items itemMeta): a plan its progress
 * ("3/22"), a session its age since its last activity, a task its age since
 * it was made ("7d"). Its state is its icon's: no word for it.
 */
export function itemMeta(item: ItemLine, now: number): string | null {
  if (item.kind === 'plan') return `${item.done}/${item.total}`;
  const at = itemAgeAt(item);
  return at == null ? null : ageLabel(at, now);
}

/** The state the icon draws, in words, for VoiceOver: a session's ("Working", "Shipped"), a task's status ("Open"). */
export function itemStateWord(item: ItemLine): string | null {
  if (item.kind === 'plan') return null;
  if (item.kind === 'task') return taskVisual(item.status).label;
  const { mark, shipped } = sessionRowStatus(item);
  return shipped ? 'Shipped' : SESSION_STATUS[mark].word;
}

/** A line's words as one sentence, for VoiceOver and tests: "Fix login · Working · 3m". */
export function itemLabel(item: ItemLine, title: string, now: number): string {
  return [title, itemStateWord(item), itemMeta(item, now)].filter(Boolean).join(' · ');
}

/**
 * What a priority's item list draws on the list (web Items ItemList): every
 * open session, plan and critical task (the critical path is never cut),
 * then one fold line, "4 done, 6 low priority", whose counts
 * open the done items and the low-priority tasks in place; for a row whose
 * items the list read only in part (items_cut, items_partial) a way to
 * its screen; with nothing at all, "Its items are on its screen" for a cut
 * row, else "Nothing linked yet".
 */
export type ItemFold = {
  open: readonly ItemLine[];
  /** The list read only part of the row's items: its screen has the rest. */
  cut: boolean;
  /** Open low-priority tasks: the fold's "N low priority", drawn quiet. */
  low: ItemLine[];
  done: ItemLine[];
  /** Nothing to draw: what to say instead; 'quiet' (a priority a session runs, whose session lines above stand for it) says nothing. */
  empty: 'on_page' | 'nothing' | 'quiet' | null;
};

export function itemFold(model: Pick<PriorityModel, 'row' | 'open' | 'low' | 'done'>): ItemFold {
  const { row, open, low, done } = model;
  const cut = !!(row.items_cut || row.items_partial);
  const empty = open.length || low.length || done.length ? null : cut ? 'on_page' : row.session_run ? 'quiet' : 'nothing';
  return { open, cut, low, done, empty };
}

/** The fold line's two counts, each its own press: "4 done", "6 low priority"; a zero one is left out. */
export function foldCounts(fold: Pick<ItemFold, 'done' | 'low'>): Array<{ key: 'done' | 'low'; label: string }> {
  return [
    ...(fold.done.length ? [{ key: 'done' as const, label: `${fold.done.length} done` }] : []),
    ...(fold.low.length ? [{ key: 'low' as const, label: `${fold.low.length} low priority` }] : []),
  ];
}

export { itemTitle };

/** A day's bar in the Completed header, against the busiest of the seven: an empty day is a 2pt line, else its height and its green's strength (%). */
export function completedBar(n: number, peak: number, max = 18): { height: number; green: number | null } {
  if (n <= 0) return { height: 2, green: null };
  const share = n / Math.max(1, peak);
  return { height: Math.max(4, Math.round(max * share)), green: Math.round(35 + 65 * share) };
}

// ── Ten days ────────────────────────────────────────────────────────────

/** A day's bar, on the shared scale `peak`, shaded by how much was typed: an empty day is a 2px line. */
export function dayBar(count: number, peak: number, max: number): { height: number; opacity: number } {
  const top = Math.max(1, peak);
  const share = Math.sqrt(Math.min(count, top) / top);
  return count <= 0 ? { height: 2, opacity: 1 } : { height: Math.max(4, Math.round(share * max)), opacity: 0.45 + 0.55 * share };
}

/** A day under the priority screen's strip: "Today", else its day of the month. */
export const dayLabel = (day: string, today: boolean) => (today ? 'Today' : String(Number(day.slice(8))));

// ── Menus ───────────────────────────────────────────────────────────────

/** What a sheet row asks the screen to open next: a second sheet, a prompt, the composer. `open` is left out on the priority's own screen. */
export type MenuUi = {
  open?: () => void;
  rename: () => void;
  moveTo: () => void;
  snooze: () => void;
  mergeInto: () => void;
  hide: () => void;
  newSession: () => void;
  copyLink: () => void;
  /** Clear finished…, only when the priority holds a finished session of the viewer's (web lib/priorityList finishedSessions): how many, and the confirm it opens. */
  clearFinished?: { count: number; press: () => void };
};

/** Where a priority stands for its controls (web components/priorities/controls): open (ranked), evaluating (its work done, its goal being checked), sleeping, stashed (or quiet), done (or closed). */
export type Standing = 'open' | 'evaluating' | 'sleeping' | 'stashed' | 'done' | null;
export function standingOf(row: Pick<PriorityRow, 'status' | 'snoozed_until'>, now: number = Date.now()): Standing {
  if (row.status === 'active') return isSleeping(row, now) ? 'sleeping' : 'open';
  if (row.status === 'evaluating') return 'evaluating';
  if (row.status === 'set_aside' || row.status === 'quiet') return 'stashed';
  return row.status === 'done' ? 'done' : null;
}

/**
 * The priority's ⋯ (web's PriorityMenu): who placed it, then for the owner
 * Rename and the verbs for where it stands (open: the moves, which stand in
 * for web's drag, Snooze…, Stash, Mark done, Close, Merge into…; evaluating: Mark done, Close; sleeping: Wake now, Close; stashed or
 * quiet: Restore, Close; done or closed: Restore, Hide from timeline), Clear
 * finished… when `ui` offers it (never on a stashed one, as on web) and
 * New session; Open and Copy link for anyone. `own` is the owner's active
 * priorities in order.
 */
export function priorityMenu(row: PriorityRow, own: readonly PriorityRow[], writes: PriorityWrites, ui: MenuUi, now: number = Date.now()): { title: string; items: SheetItem[] } {
  const standing = standingOf(row, now);
  const rank = standing === 'open' ? row.rank : null;
  const why = rank != null ? rankProvenance(row) : null;
  const id = row.short_id;
  // Its owner's row of a priority its session runs: the title opens the session, so this names the page (web's Open page).
  const items: SheetItem[] = ui.open ? [{ label: row.session_id ? 'Open page' : 'Open', icon: 'arrow-right', onPress: ui.open }] : [];
  if (row.mine && standing) {
    const close: SheetItem = { label: 'Close', icon: 'x', onPress: () => writes.close(id) };
    items.push({ label: 'Rename', icon: 'type', onPress: ui.rename });
    if (standing === 'open') {
      const count = Math.max(own.filter((r) => standingOf(r, now) === 'open').length, rank ?? 0);
      if (rank != null && rank > 1) items.push({ label: 'Move up', icon: 'arrow-up', onPress: () => writes.move(id, 'up') });
      if (rank != null && rank < count) items.push({ label: 'Move down', icon: 'arrow-down', onPress: () => writes.move(id, 'down') });
      if (rank != null && count > 1) items.push({ label: 'Move to #…', icon: 'hash', onPress: ui.moveTo });
      items.push(
        { label: 'Snooze…', icon: 'clock', onPress: ui.snooze },
        { label: 'Stash', icon: 'archive', onPress: () => writes.setAside(id) },
        { label: 'Mark done', icon: 'check', onPress: () => writes.markDone(id) },
        close,
      );
      if (own.some((r) => r.short_id !== id)) items.push({ label: 'Merge into…', icon: 'git-merge', onPress: ui.mergeInto });
    } else if (standing === 'evaluating') {
      items.push({ label: 'Mark done', icon: 'check', onPress: () => writes.markDone(id) }, close);
    } else if (standing === 'done') {
      items.push(
        { label: 'Restore', icon: 'corner-up-left', onPress: () => writes.restore(id) },
        row.archived
          ? { label: 'Show in timeline', icon: 'eye', onPress: () => writes.archive(id, false) }
          : { label: 'Hide from timeline', icon: 'eye-off', onPress: ui.hide },
      );
    } else {
      items.push({ label: standing === 'sleeping' ? 'Wake now' : 'Restore', icon: 'corner-up-left', onPress: () => writes.restore(id) }, close);
    }
    if (ui.clearFinished && ui.clearFinished.count > 0 && standing !== 'stashed') {
      const n = ui.clearFinished.count;
      items.push({ label: 'Clear finished…', detail: n === 1 ? '1 finished session' : `${n} finished sessions`, icon: 'x-square', onPress: ui.clearFinished.press });
    }
    items.push({ label: 'New session', icon: 'edit', onPress: ui.newSession });
  }
  items.push({ label: 'Copy link', icon: 'link', onPress: ui.copyLink });
  return { title: why ? `#${rank} · ${why}` : row.title, items };
}

/** Move to #…: every place in the owner's open order, the current one marked. */
export function moveToItems(row: PriorityRow, own: readonly PriorityRow[], writes: PriorityWrites, now: number = Date.now()): SheetItem[] {
  const rank = standingOf(row, now) === 'open' ? row.rank : null;
  const count = Math.max(own.filter((r) => standingOf(r, now) === 'open').length, rank ?? 0);
  return Array.from({ length: count }, (_, i) => i + 1).map((n) => ({
    label: `#${n}`,
    selected: n === rank,
    onPress: () => { if (n !== rank) writes.move(row.short_id, n); },
  }));
}

/** Snooze…: the shared choices, each a wake time counted from when the sheet opens, then Pick date…. */
export function snoozeItems(row: Pick<PriorityRow, 'short_id'>, writes: PriorityWrites, now: number): SheetItem[] {
  return snoozeSheetItems(now, (until) => writes.snooze(row.short_id, until));
}

/** What a row says under its title, where a count would be: when a sleeping one wakes, else where a past one stands (Idle since, Stashed, Done, Closed); nothing for an open one (active or evaluating: an evaluating row's goal line says when it is checked). */
export function rowBadge(row: Pick<PriorityRow, 'status' | 'snoozed_until' | 'done_at' | 'last_active_at' | 'abandoned'>, now: number): string | null {
  if (isSleeping(row, now) && row.snoozed_until != null) return wakesLabel(row.snoozed_until, now);
  return isOpenPriority(row) ? null : pastBadge(row);
}

/** A priority's screen, beside its title while it is evaluating (web PriorityPage): "Evaluating · check in 2d", "Evaluating · check due", or "Evaluating" with no check set; null otherwise. */
export function evaluatingBadge(row: Pick<PriorityRow, 'status' | 'check_at'>, now: number): string | null {
  if (row.status !== 'evaluating') return null;
  return row.check_at != null ? `Evaluating · ${checkLabel(row.check_at, now).replace(/^in /, 'check in ')}` : 'Evaluating';
}

/**
 * A session's ⋯, for the session's starter or the
 * priority's owner, else null. For the owner of both: off this priority, or
 * to another of their priorities; when one of them is someone else's, off
 * this priority alone.
 */
export function sessionMenu(row: Pick<PriorityRow, 'short_id' | 'mine'>, s: Pick<ItemLine & { kind: 'session' }, 'short_id' | 'mine' | 'started_by_viewer'>, writes: PriorityWrites, ui: { moveTo: () => void }): SheetItem[] | null {
  // As the server takes it (doSessionNotThis, doSessionMove): the session's starter, never a co-owner.
  const started = s.started_by_viewer ?? s.mine;
  if (!row.mine && !started) return null;
  const notThis: SheetItem = { label: 'Not this priority', icon: 'x-circle', onPress: () => writes.sessionNotThis(s.short_id, row.short_id) };
  if (!(row.mine && started)) return [notThis];
  return [notThis, { label: 'Move to…', icon: 'corner-down-right', onPress: ui.moveTo }];
}

/** The store actions an item's ⋯ presses (web ItemActions): the inbox's own session verbs, a task's and a plan's update. Each is undoable and paints at once. */
export type ItemStore = {
  snoozeSession: (id: string, until: number) => void;
  stashSession: (id: string) => void;
  closeSession: (id: string) => unknown;
  closeSessions: (ids: string[]) => unknown;
  updateTask: (shortId: string, fields: { priority?: string }) => unknown;
  /** A task's Done or Drop through the close guard: asks first when it has open subtasks (web closeTaskWithGuard). */
  closeTask: (shortId: string, status: 'done' | 'dropped') => void;
  updatePlan: (shortId: string, fields: { status?: string }) => void;
};

/**
 * An item's own actions (web's hover cluster, ItemActions), for a line
 * itemActionable allows, else none: a session Snooze… (`ui.snooze` opens
 * sessionSnoozeItems), Stash (unless stashed) and Close; a task Done, Drop
 * and, while critical, Low priority; a plan Done and Drop. A task off the
 * critical path, or a session standing for one, adds High priority
 * (raisableTask).
 */
export function itemActions(row: Pick<PriorityRow, 'mine'>, item: ItemLine, store: ItemStore, ui: { snooze: () => void }): SheetItem[] {
  if (!itemActionable(item, row.mine)) return [];
  const raise = raisableTask(item);
  const high: SheetItem[] = raise ? [{ label: 'High priority', icon: 'chevrons-up', onPress: () => { void store.updateTask(raise, { priority: 'high' }); } }] : [];
  if (item.kind === 'session') {
    const id = item.id;
    return [
      { label: 'Snooze…', icon: 'clock', onPress: ui.snooze },
      ...(sessionRowStatus(item).mark !== 'stashed' ? [{ label: 'Stash', icon: 'archive' as const, onPress: () => store.stashSession(id) }] : []),
      { label: 'Close', icon: 'x', onPress: () => { store.closeSession(id); } },
      ...high,
    ];
  }
  const ref = item.short_id;
  if (item.kind === 'plan') {
    return [
      { label: 'Done', icon: 'check', onPress: () => store.updatePlan(ref, { status: 'done' }) },
      { label: 'Drop', icon: 'slash', onPress: () => store.updatePlan(ref, { status: 'abandoned' }) },
    ];
  }
  return [
    { label: 'Done', icon: 'check', onPress: () => store.closeTask(ref, 'done') },
    { label: 'Drop', icon: 'slash', onPress: () => store.closeTask(ref, 'dropped') },
    ...(item.critical ? [{ label: 'Low priority', icon: 'chevrons-down' as const, onPress: () => { void store.updateTask(ref, { priority: 'medium' }); } }] : []),
    ...high,
  ];
}

/** A session's Snooze…: the shared choices, each a wake time counted from when the sheet opens, then Pick date…. */
export function sessionSnoozeItems(id: string, store: Pick<ItemStore, 'snoozeSession'>, now: number): SheetItem[] {
  return snoozeSheetItems(now, (until) => store.snoozeSession(id, until));
}

/** Clear finished's confirm: the sessions it closes by name, and one press that closes them all (closeSessions, one undo). */
export function clearFinishedAlert(sessions: readonly ItemLine[], store: Pick<ItemStore, 'closeSessions'>): { title: string; message: string; buttons: Array<{ text: string; style?: 'cancel'; onPress?: () => void }> } {
  const n = sessions.length;
  return {
    title: n === 1 ? 'Close 1 finished session?' : `Close ${n} finished sessions?`,
    message: sessions.map((s) => itemTitle(s)).join('\n'),
    buttons: [
      { text: 'Cancel', style: 'cancel' },
      { text: `Close ${n}`, onPress: () => { store.closeSessions(sessions.map((s) => s.id)); } },
    ],
  };
}

/** Where a session can move: each of the owner's other active priorities, in their order. */
export function sessionTargets(row: Pick<PriorityRow, 'short_id'>, own: readonly PriorityRow[]): PriorityRow[] {
  return own.filter((r) => r.short_id !== row.short_id);
}

/** A Workspace row's press in the Filter sheet: hide that workspace, or show it again. */
export const toggleHidden = (hidden: readonly string[], key: string): string[] =>
  hidden.includes(key) ? hidden.filter((k) => k !== key) : [...hidden, key];

/** Group by as a picker sheet: the options pageControls offers, the current one checked. */
export function groupBySheet(options: readonly GroupBy[], value: GroupBy, choose: (g: GroupBy) => void): SheetItem[] {
  return options.map((g) => ({ label: GROUP_BY_LABEL[g], selected: g === value, onPress: () => { if (g !== value) choose(g); } }));
}

// ── Filters and sort ────────────────────────────────────────────────────

/** A change to the filters: only the facets named are replaced; `sort` and `hidden` (the workspaces turned off) too. Web's hooks/usePriorities twin. */
export type PriorityFiltersPatch = Partial<PriorityFilters> & { sort?: PrioritySort; hidden?: string[] };

/** Every facet cleared and every workspace shown; the sort stays. */
export const CLEAR_ALL_FILTERS: PriorityFiltersPatch = { ...DEFAULT_FILTERS, hidden: [] };

/** The pref's bag (clientState.ui.priorities_view) as far as the filters read and write it. */
type ViewPref = { [key: string]: unknown; filters?: Record<string, unknown>; sort?: string; hidden?: string[] };

const NO_HIDDEN: string[] = [];

/** The view the pref holds, read with defaults: unknown values dropped, never a search text (the phone has no address; the pref is the truth). Filters never chosen show `own` (web lib/priorityFilters ownByDefault). */
export function viewOfPref(stored: ViewPref | null | undefined, own?: string): FilterState {
  return { filters: storedFilters(stored?.filters, own), sort: storedSort(stored?.sort), hidden: Array.isArray(stored?.hidden) ? stored.hidden : NO_HIDDEN };
}

/**
 * The pref after a change, written whole (one stamped key): the facets the
 * patch names replaced, the rest as `opened` holds them, the other keys of
 * the bag (Group by, Compact, folds) kept. Null when only the search text
 * changed: it is never remembered.
 */
export function prefAfter(current: ViewPref | null | undefined, opened: FilterState, patch: PriorityFiltersPatch): ViewPref | null {
  const { sort = opened.sort, hidden = opened.hidden, q: _q, ...facets } = patch;
  if (Object.keys(patch).every((k) => k === 'q')) return null;
  return { ...current, filters: rememberedFilters({ ...opened.filters, ...facets, q: '' }), sort, hidden };
}

/** One checkbox row of the Filter sheet: its mark, its name, its count, and the change a press makes to the filters. */
export type FilterSheetRow = {
  id: string;
  label: string;
  checked: boolean;
  count: number;
  patch: PriorityFiltersPatch;
  mark?: { person: FilterPerson } | { workspace: string } | { status: StatusFacet } | { item: ItemFacet } | { more: 'critical' | 'plan' };
};
export type FilterSheetSection = { title: string; rows: FilterSheetRow[] };

const toggled = <T,>(list: readonly T[], v: T): T[] => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

/**
 * The Filter sheet (web's FilterMenu): Workspace, Status, Items, More and
 * Person, each option with its faceted count. A person whose count is 0 is left
 * out unless picked, so Person goes last: its length changes with the
 * workspaces picked. Every workspace is listed (hiding one is done here),
 * while the page holds more than one.
 */
export function filterSheetSections({ counts, filters, hidden, people, workspaces, showWorkspaces }: {
  counts: FacetCounts;
  filters: PriorityFilters;
  hidden: readonly string[];
  people: readonly FilterPerson[];
  workspaces: PageControls['workspaces'];
  showWorkspaces: boolean;
}): FilterSheetSection[] {
  const out: FilterSheetSection[] = [];
  if (showWorkspaces) {
    out.push({
      title: 'Workspace',
      rows: workspaces.map((w) => ({ id: `ws:${w.key}`, label: w.name, checked: !hidden.includes(w.key), count: counts.workspaces[w.key] ?? 0, patch: { hidden: toggleHidden(hidden, w.key) }, mark: { workspace: w.key } })),
    });
  }
  out.push({
    title: 'Status',
    rows: STATUS_FACETS.map((s) => ({ id: `status:${s}`, label: STATUS_LABEL[s], checked: filters.statuses.includes(s), count: counts.statuses[s], patch: { statuses: toggled(filters.statuses, s) }, mark: { status: s } })),
  });
  out.push({
    title: 'Items',
    rows: ITEM_FACETS.map((m) => ({ id: `item:${m}`, label: ITEM_LABEL[m], checked: filters.items.includes(m), count: counts.items[m], patch: { items: toggled(filters.items, m) }, mark: { item: m } })),
  });
  out.push({
    title: 'More',
    rows: [
      { id: 'critical', label: 'Open critical tasks', checked: filters.critical, count: counts.critical, patch: { critical: !filters.critical }, mark: { more: 'critical' } },
      { id: 'plan', label: 'Has a plan', checked: filters.plan, count: counts.plan, patch: { plan: !filters.plan }, mark: { more: 'plan' } },
    ],
  });
  const listed = people.filter((p) => (counts.people[p.user_id] ?? 0) > 0 || filters.people.includes(p.user_id));
  if (listed.length) {
    out.push({
      title: 'Person',
      rows: listed.map((p) => ({ id: `person:${p.user_id}`, label: p.name, checked: filters.people.includes(p.user_id), count: counts.people[p.user_id] ?? 0, patch: { people: toggled(filters.people, p.user_id) }, mark: { person: p } })),
    });
  }
  return out;
}

/**
 * Which toolbar faces keep their words in `room` points (web's
 * priorities-toolbar.css, by measure rather than a container query): Group's
 * name goes first, then Sort's; the Filter face truncates last. Each width is
 * a face drawn whole; `groupBare`/`sortBare` the same face with its icon and
 * chevron alone. No Group face: pass 0 for both.
 */
export function faceWords({ room, filter, group, groupBare, sort, sortBare }: {
  room: number; filter: number; group: number; groupBare: number; sort: number; sortBare: number;
}): { group: boolean; sort: boolean } {
  if (filter + group + sort <= room) return { group: true, sort: true };
  if (filter + groupBare + sort <= room) return { group: false, sort: true };
  return { group: false, sort: false };
}

/** View options (web's InboxViewOptions-style menu) as a sheet: one line per priority, checked while on; Collapse all or Expand all while the list draws headings; last, Pin to bottom bar (lib/tabPin), checked while the list holds the bar's slot. */
export function viewOptionsSheet(view: ViewOptionsState, onChange: (patch: { compact?: boolean; show_completed?: boolean; completed_open?: boolean; recent_open?: boolean }) => void, folds?: { allFolded: boolean; onToggle: () => void }, pin?: { on: boolean; onToggle: () => void }): SheetItem[] {
  return [
    { label: 'One line per priority', icon: 'align-justify', selected: view.compact, onPress: () => onChange({ compact: !view.compact }) },
    { label: 'Show completed', icon: 'check-circle', selected: view.showCompleted, onPress: () => onChange({ show_completed: !view.showCompleted }) },
    ...(view.showCompleted ? [
      { label: 'Expand recently completed', icon: 'clock' as const, selected: view.recentOpen, onPress: () => onChange({ recent_open: !view.recentOpen }) },
      { label: 'Expand completed', icon: 'list' as const, selected: view.completedOpen, onPress: () => onChange({ completed_open: !view.completedOpen }) },
    ] : []),
    ...(folds ? [{ label: folds.allFolded ? 'Expand all' : 'Collapse all', icon: folds.allFolded ? 'chevrons-down' as const : 'chevrons-up' as const, onPress: folds.onToggle }] : []),
    ...(pin ? [{ label: 'Pin to bottom bar', icon: 'map-pin' as const, selected: pin.on, onPress: pin.onToggle }] : []),
  ];
}

/** Sort as a picker sheet, like Group by: the five sorts, the current one checked. */
export function sortSheet(value: PrioritySort, choose: (s: PrioritySort) => void): SheetItem[] {
  return SORTS.map((s) => ({ label: SORT_LABEL[s], selected: s === value, onPress: () => { if (s !== value) choose(s); } }));
}

/** "121 more hidden by filters", the "· 3 need you" beside it its own part. `more` is left out where nothing is listed. */
export function hiddenByFiltersText(count: number, needsYou: number, more = true): { hidden: string; needsYou: string | null } {
  return { hidden: `${count} ${more ? 'more ' : ''}hidden by filters`, needsYou: needsYou > 0 ? `${needsYou} ${needsYou === 1 ? 'needs' : 'need'} you` : null };
}
