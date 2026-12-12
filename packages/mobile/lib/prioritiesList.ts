// What the phone's priorities (the list, app/priorities.tsx, and a priority's
// screen, app/priority/[id].tsx) say and offer, as pure functions over web's
// models (lib/priorityList), so they are tested without React Native: each
// milestone's mark, what the Filter sheet's Show rows would add to the list
// (web lib/priorityNav listedMilestones decides which milestones a list row
// draws; the priority's screen lists every one by state: milestonesByState), an open milestone's
// connected groups, the ten-day bars, the owner's ⋯ menus as sheet rows
// whose presses are web's writes (lib/priorityWrites), what a row says under
// its title (when a sleeping one wakes, where a past one stands), the list's
// sections per workspace and person as the rows it draws in order, and its
// filters and sort (web lib/priorityFilters) as the pref keeps them and the
// Filter and Sort sheets offer them, and the Completed timeline's entries and
// bars (web lib/priorityTimeline completedTimeline holds the rest).
import type { PriorityPlanRef, PriorityRow, PriorityStep } from '@codecast/shared/contracts/priorities';
import { MILESTONE_MARK, MILESTONE_STATE_WORD, ago, sessionRows, type MilestoneModel, type PriorityModel, type SessionLine } from '@codecast/web/lib/priorityList';
import { milestoneStart, pastBadge, rankProvenance, snoozePresets, wakesLabel, type PriorityWrites } from '@codecast/web/lib/priorities';
import { listedMilestones, polishInOrder, type MilestoneShow, type ShowCounts } from '@codecast/web/lib/priorityNav';
import { GROUP_BY_LABEL, type GroupBy, type PageControls, type Sections } from '@codecast/web/lib/prioritySections';
import {
  DEFAULT_FILTERS, MILESTONE_FACETS, MILESTONE_LABEL, SORTS, SORT_LABEL, STATUS_FACETS, STATUS_LABEL, isSleeping, rememberedFilters, storedFilters, storedSort,
  type FacetCounts, type FilterPerson, type FilterState, type MilestoneFacet, type PriorityFilters, type PrioritySort,
} from '@codecast/web/lib/priorityFilters';
import type { SessionStatus } from '@codecast/web/lib/sessionStatus';
import type { SessionStart } from '@codecast/web/store/composeSlice';
import type { ComposeTask } from './compose';
import type { SheetItem } from './popups';

// ── A milestone's mark ──────────────────────────────────────────────────

/**
 * What a milestone's first column draws. Only two marks are actions: Needs
 * you opens the session to answer, New session opens the composer seeded
 * with the milestone's brief. The rest are a session state's mark alone.
 */
export type MilestoneMark =
  | { kind: 'needs_you'; session: SessionLine; label: string }
  | { kind: 'start'; label: string }
  | { kind: 'quiet'; status: SessionStatus; label: string }
  /** Nobody on it and nothing to start (a teammate's, a past priority's): an empty box. */
  | { kind: 'none' };

export function milestoneMark(m: Pick<MilestoneModel, 'state'>): MilestoneMark {
  const { kind, session } = m.state;
  if (kind === 'needs_you') return session ? { kind: 'needs_you', session, label: `Needs you: ${sessionLabel(session)}` } : { kind: 'none' };
  if (kind === 'start') return { kind: 'start', label: 'New session on this milestone' };
  if (kind === 'none') return { kind: 'none' };
  return { kind: 'quiet', status: MILESTONE_MARK[kind], label: MILESTONE_STATE_WORD[kind] };
}

type TaskRow = { _id?: string; short_id?: string; title?: string; status?: string };

/**
 * New session on a milestone, as web starts it: the composer seeded with the
 * same brief (milestones, open tasks and plan as live references) and the
 * session linked at creation to the priority, the milestone and its plan,
 * and bound to the milestone's first open task (the store's row, by its id).
 */
export function startCompose(
  row: Parameters<typeof milestoneStart>[0],
  m: Parameters<typeof milestoneStart>[1],
  task: (shortId: string) => TaskRow | undefined,
): { seed: string; start: SessionStart; task: ComposeTask | null } {
  const { draft, start, task: first } = milestoneStart(row, m, task);
  const t = first ? task(first) : undefined;
  return { seed: draft, start, task: first && t?._id ? { _id: String(t._id), short_id: first, title: t.title, status: t.status } : null };
}

// ── A row's milestones ──────────────────────────────────────────────

/**
 * A Completed timeline entry's milestones (web CompletedTimeline): its critical ones, folded behind "N critical
 * milestones", and its polish, open by default under POLISH x/y, the open ones first and the done ones after.
 */
export function timelineMilestones(model: Pick<PriorityModel, 'milestones'>): { critical: MilestoneModel[]; polish: MilestoneModel[]; polishCount: string } {
  const polish = polishInOrder(model.milestones);
  return { critical: model.milestones.filter((m) => m.tier === 'critical'), polish, polishCount: `${polish.filter((m) => m.done).length}/${polish.length}` };
}

/** A day's bar in the Completed header, against the busiest of the seven: an empty day is a 2pt line, else its height and its green's strength (%). */
export function completedBar(n: number, peak: number, max = 18): { height: number; green: number | null } {
  if (n <= 0) return { height: 2, green: null };
  const share = n / Math.max(1, peak);
  return { height: Math.max(4, Math.round(max * share)), green: Math.round(35 + 65 * share) };
}

// ── An open milestone ───────────────────────────────────────────────────

const WORKFLOW_TITLE = /^([A-Z][A-Za-z]+) · ((?:ct|pl)-\d+)\s*(.*)$/;

/** The task or plan a workflow step's session works on ("Review · ct-9 tidy" → "ct-9"), or null for any other title. */
export const workflowRef = (title: string): string | null => WORKFLOW_TITLE.exec(title)?.[2] ?? null;

/** A session's title; a workflow step's ("Review · ct-9 tidy") reads as what it works on, "Review: <task title>", never its id. */
export function sessionLabel(s: Pick<SessionLine, 'title'>, titleOf: (shortId: string) => string | undefined = () => undefined): string {
  const m = WORKFLOW_TITLE.exec(s.title);
  if (!m) return s.title || 'Untitled session';
  return `${m[1]}: ${titleOf(m[2]) || m[3] || 'work'}`;
}

/** "6m ago", "just now". */
export const age = (ts: number, now: number) => { const a = ago(ts, now); return a === 'just now' ? a : `${a} ago`; };

export type Connected = {
  /** Live sessions, sorted the way the sidebar files them: needs you, working, sleeping, idle, then the most recent. */
  live: SessionLine[];
  /** Finished or closed, the shipped first (web lib/priorityList sessionRows): folded under "› n closed" on the list, listed after the live on the priority's screen. */
  closed: SessionLine[];
  /** Linked sessions the row does not carry. */
  more: number;
  tasks: string[];
  prs: string[];
  plans: Array<{ plan: PriorityPlanRef; partOf: boolean }>;
};

/**
 * Everything an open milestone is connected to, grouped by kind. Its plans
 * are its own and the big plans it is part of: the priority's plan is never
 * repeated under a milestone, on the list or the screen (web Connected).
 */
export function connectedOf(m: MilestoneModel): Connected {
  const { live, closed } = sessionRows(m.sessions);
  const own = m.plan;
  return {
    live: live.map((r) => r.s),
    closed: closed.map((r) => r.s),
    more: m.more,
    tasks: m.tasks,
    prs: m.prs,
    plans: [...(own ? [{ plan: own, partOf: false }] : []), ...m.partOf.map((plan) => ({ plan, partOf: true }))],
  };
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
  brainstorm: () => void;
  copyLink: () => void;
};

/** Where a priority stands for its controls (web components/priorities/controls): open (ranked), sleeping, stashed (or quiet), done (or closed). */
export type Standing = 'open' | 'sleeping' | 'stashed' | 'done' | null;
export function standingOf(row: Pick<PriorityRow, 'status' | 'snoozed_until'>, now: number = Date.now()): Standing {
  if (row.status === 'active') return isSleeping(row, now) ? 'sleeping' : 'open';
  if (row.status === 'set_aside' || row.status === 'quiet') return 'stashed';
  return row.status === 'done' ? 'done' : null;
}

/**
 * The priority's ⋯ (web's PriorityMenu): who placed it, then for the owner
 * Rename and the verbs for where it stands (open: the moves, which stand in
 * for web's drag, Snooze…, Defer, Stash, Mark done, Close, Merge into…; sleeping: Wake now, Close; stashed or
 * quiet: Restore, Close; done or closed: Restore, Hide from timeline) and
 * Brainstorm; Open and Copy link for anyone. `own` is the owner's active
 * priorities in order.
 */
export function priorityMenu(row: PriorityRow, own: readonly PriorityRow[], writes: PriorityWrites, ui: MenuUi, now: number = Date.now()): { title: string; items: SheetItem[] } {
  const standing = standingOf(row, now);
  const rank = standing === 'open' ? row.rank : null;
  const why = rank != null ? rankProvenance(row) : null;
  const id = row.short_id;
  const items: SheetItem[] = ui.open ? [{ label: 'Open', icon: 'arrow-right', onPress: ui.open }] : [];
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
        { label: 'Defer', icon: 'chevrons-down', onPress: () => writes.defer(id) },
        { label: 'Stash', icon: 'archive', onPress: () => writes.setAside(id) },
        { label: 'Mark done', icon: 'check', onPress: () => writes.markDone(id) },
        close,
      );
      if (own.some((r) => r.short_id !== id)) items.push({ label: 'Merge into…', icon: 'git-merge', onPress: ui.mergeInto });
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
    items.push({ label: 'Brainstorm', icon: 'edit', onPress: ui.brainstorm });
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

/** Snooze…: web's presets, each a wake time counted from when the sheet opens. */
export function snoozeItems(row: Pick<PriorityRow, 'short_id'>, writes: PriorityWrites, now: number): SheetItem[] {
  return snoozePresets(now).map((p) => ({ label: p.label, icon: 'clock', onPress: () => writes.snooze(row.short_id, p.until) }));
}

/** What a row says under its title, where a count would be: when a sleeping one wakes, else where a past one stands (Idle since, Stashed, Done, Closed); nothing for an open one. */
export function rowBadge(row: Pick<PriorityRow, 'status' | 'snoozed_until' | 'done_at' | 'last_active_at' | 'abandoned'>, now: number): string | null {
  if (isSleeping(row, now) && row.snoozed_until != null) return wakesLabel(row.snoozed_until, now);
  return row.status === 'active' ? null : pastBadge(row);
}

/** The milestone's ⋯ (web's MilestoneMenu), for the owner: Done or Undone, Rename, its tier, Drop, Brainstorm (on `pri-N/sK`). */
export function milestoneMenu(row: PriorityRow, step: PriorityStep, writes: PriorityWrites, ui: { rename: () => void; drop: () => void; brainstorm: () => void }): SheetItem[] {
  const polish = step.tier === 'polish';
  return [
    { label: step.done ? 'Undone' : 'Done', icon: step.done ? 'square' : 'check-square', onPress: () => writes.setStepDone(row.short_id, step.key, !step.done) },
    { label: 'Rename', icon: 'type', onPress: ui.rename },
    { label: polish ? 'Move to critical' : 'Move to polish', icon: polish ? 'arrow-up-circle' : 'arrow-down-circle', onPress: () => writes.setStepTier(row.short_id, step.key, polish ? 'critical' : 'polish') },
    { label: 'Drop…', icon: 'trash-2', destructive: true, onPress: ui.drop },
    { label: 'Brainstorm', icon: 'edit', onPress: ui.brainstorm },
  ];
}

/**
 * A session's ⋯ under a milestone (web's SessionMenu), for the session's
 * owner or the priority's, else null. For the owner of both: off this
 * milestone, off this priority, or to another milestone; when one of them is
 * someone else's, off this priority alone.
 */
export function sessionMenu(row: Pick<PriorityRow, 'short_id' | 'mine'>, s: Pick<SessionLine, 'short_id' | 'mine' | 'started_by_viewer'>, stepKey: string | null, writes: PriorityWrites, ui: { moveTo: () => void }): SheetItem[] | null {
  // As the server takes it (doSessionNotThis, doSessionMove): the session's starter, never a co-owner.
  const started = s.started_by_viewer ?? s.mine;
  if (!row.mine && !started) return null;
  const notThis: SheetItem = { label: 'Not this priority', icon: 'x-circle', onPress: () => writes.sessionNotThis(s.short_id, row.short_id) };
  if (!(row.mine && started)) return [notThis];
  return [
    ...(stepKey ? [{ label: 'Not this milestone', icon: 'minus-circle' as const, onPress: () => writes.moveSession(s.short_id, row.short_id, row.short_id, null) }] : []),
    notThis,
    { label: 'Move to…', icon: 'corner-down-right', onPress: ui.moveTo },
  ];
}

/** An open milestone a session can move to: this priority's other ones first, then each of the owner's other active priorities'. */
export function sessionTargets(row: PriorityRow, own: readonly PriorityRow[], stepKey: string | null): Array<{ priority: PriorityRow; step: PriorityStep }> {
  const open = (r: PriorityRow) => r.steps.filter((st) => !st.done && !st.dropped);
  const here = open(row).filter((st) => st.key !== stepKey).sort((a, b) => Number(a.tier === 'polish') - Number(b.tier === 'polish'));
  return [
    ...here.map((step) => ({ priority: row, step })),
    ...own.filter((r) => r.short_id !== row.short_id).flatMap((r) => open(r).map((step) => ({ priority: r, step }))),
  ];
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

/** The view the pref holds, read with defaults: unknown values dropped, never a search text (the phone has no address; the pref is the truth). */
export function viewOfPref(stored: ViewPref | null | undefined): FilterState {
  return { filters: storedFilters(stored?.filters), sort: storedSort(stored?.sort), hidden: Array.isArray(stored?.hidden) ? stored.hidden : NO_HIDDEN };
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

/** A Show row's write to the view pref (clientState.ui.priorities_view). */
export type ShowPatch = { show_done: boolean } | { show_polish: boolean };

/** One checkbox row of the Filter sheet: its mark, its name, its count, and the change a press makes: to the filters (`patch`), or to the view (`show`). */
export type FilterSheetRow = {
  id: string;
  label: string;
  checked: boolean;
  count: number;
  mark?: { person: FilterPerson } | { workspace: string } | { milestone: MilestoneFacet };
} & ({ patch: PriorityFiltersPatch; show?: undefined } | { show: ShowPatch; patch?: undefined });
export type FilterSheetSection = { title: string; rows: FilterSheetRow[] };

const toggled = <T,>(list: readonly T[], v: T): T[] => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

/**
 * The Filter sheet (web's FilterMenu): Show first (Done and Polish
 * milestones, which widen the list, each with what it would add), then
 * Person, Workspace, Status, Milestones and More, each option with its
 * faceted count. A person whose count is 0 is left out unless picked; every
 * workspace is listed (hiding one is done here), while the page holds more than one.
 */
export function filterSheetSections({ show, showCounts, counts, filters, hidden, people, workspaces, showWorkspaces }: {
  show: MilestoneShow;
  showCounts: ShowCounts;
  counts: FacetCounts;
  filters: PriorityFilters;
  hidden: readonly string[];
  people: readonly FilterPerson[];
  workspaces: PageControls['workspaces'];
  showWorkspaces: boolean;
}): FilterSheetSection[] {
  const out: FilterSheetSection[] = [{
    title: 'Show',
    rows: [
      { id: 'show:done', label: 'Done milestones', checked: show.done, count: showCounts.done, show: { show_done: !show.done } },
      { id: 'show:polish', label: 'Polish milestones', checked: show.polish, count: showCounts.polish, show: { show_polish: !show.polish } },
    ],
  }];
  const listed = people.filter((p) => (counts.people[p.user_id] ?? 0) > 0 || filters.people.includes(p.user_id));
  if (listed.length) {
    out.push({
      title: 'Person',
      rows: listed.map((p) => ({ id: `person:${p.user_id}`, label: p.name, checked: filters.people.includes(p.user_id), count: counts.people[p.user_id] ?? 0, patch: { people: toggled(filters.people, p.user_id) }, mark: { person: p } })),
    });
  }
  if (showWorkspaces) {
    out.push({
      title: 'Workspace',
      rows: workspaces.map((w) => ({ id: `ws:${w.key}`, label: w.name, checked: !hidden.includes(w.key), count: counts.workspaces[w.key] ?? 0, patch: { hidden: toggleHidden(hidden, w.key) }, mark: { workspace: w.key } })),
    });
  }
  out.push({
    title: 'Status',
    rows: STATUS_FACETS.map((s) => ({ id: `status:${s}`, label: STATUS_LABEL[s], checked: filters.statuses.includes(s), count: counts.statuses[s], patch: { statuses: toggled(filters.statuses, s) } })),
  });
  out.push({
    title: 'Milestones',
    rows: MILESTONE_FACETS.map((m) => ({ id: `ms:${m}`, label: MILESTONE_LABEL[m], checked: filters.milestones.includes(m), count: counts.milestones[m], patch: { milestones: toggled(filters.milestones, m) }, mark: { milestone: m } })),
  });
  out.push({
    title: 'More',
    rows: [
      { id: 'critical', label: 'Open critical milestones', checked: filters.critical, count: counts.critical, patch: { critical: !filters.critical } },
      { id: 'plan', label: 'Has a plan', checked: filters.plan, count: counts.plan, patch: { plan: !filters.plan } },
    ],
  });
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

/** View options (web's InboxViewOptions-style menu) as a sheet: one line per priority, checked while on; Collapse all or Expand all while the list draws headings. */
export function viewOptionsSheet(compact: boolean, onCompact: (on: boolean) => void, folds?: { allFolded: boolean; onToggle: () => void }): SheetItem[] {
  return [
    { label: 'One line per priority', icon: 'align-justify', selected: compact, onPress: () => onCompact(!compact) },
    ...(folds ? [{ label: folds.allFolded ? 'Expand all' : 'Collapse all', icon: folds.allFolded ? 'chevrons-down' as const : 'chevrons-up' as const, onPress: folds.onToggle }] : []),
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
