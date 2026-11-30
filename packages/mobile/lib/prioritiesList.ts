// What the phone's priorities (the list, app/priorities.tsx, and a priority's
// screen, app/priority/[id].tsx) say and offer, as pure functions over web's
// models (lib/priorityList), so they are tested without React Native: each
// milestone's mark, the list's DONE and POLISH sections (the priority's screen
// lists every milestone by state instead: milestonesByState), an open milestone's
// connected groups, the ten-day bars, the owner's ⋯ menus as sheet rows
// whose presses are web's writes (lib/priorityWrites), the list's
// sections per workspace and person as the rows it draws in order, and its
// filters and sort (web lib/priorityFilters) as the pref keeps them and the
// Filter and Sort sheets offer them, and the Completed timeline's entries and
// bars (web lib/priorityTimeline completedTimeline holds the rest).
import type { PriorityPlanRef, PriorityRow, PriorityStep } from '@codecast/shared/contracts/priorities';
import type { MilestoneStateKind } from '@codecast/shared/contracts/priorityDerive';
import { MILESTONE_STATE_WORD, ago, sessionRows, type MilestoneModel, type PriorityModel, type SessionLine } from '@codecast/web/lib/priorityList';
import { milestoneStart, rankProvenance, type PriorityWrites } from '@codecast/web/lib/priorities';
import { polishInOrder } from '@codecast/web/lib/priorityNav';
import { GROUP_BY_LABEL, type GroupBy, type PageControls, type Sections } from '@codecast/web/lib/prioritySections';
import {
  DEFAULT_FILTERS, MILESTONE_FACETS, MILESTONE_LABEL, SORTS, SORT_LABEL, STATUS_FACETS, STATUS_LABEL, isOpen, rememberedFilters, storedFilters, storedSort,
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

const QUIET_STATUS: Record<Exclude<MilestoneStateKind, 'needs_you' | 'start' | 'none'>, SessionStatus> = { working: 'working', dormant: 'dormant', idle: 'idle', done: 'done' };

export function milestoneMark(m: Pick<MilestoneModel, 'state'>): MilestoneMark {
  const { kind, session } = m.state;
  if (kind === 'needs_you') return session ? { kind: 'needs_you', session, label: `Needs you: ${sessionLabel(session)}` } : { kind: 'none' };
  if (kind === 'start') return { kind: 'start', label: 'New session on this milestone' };
  if (kind === 'none') return { kind: 'none' };
  return { kind: 'quiet', status: QUIET_STATUS[kind], label: MILESTONE_STATE_WORD[kind] };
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

// ── Sections ────────────────────────────────────────────────────────────

export type SectionKind = 'done' | 'polish';
export type MilestoneSection = { kind: SectionKind; label: string; count: string; rows: MilestoneModel[] };

/**
 * A priority's milestones: its open critical ones and any that need you, then DONE n and POLISH x/y, Done first, each
 * only when its fold holds any. A milestone that reads Needs you, whatever its tier and whether done, sits with the open
 * ones, never folded. DONE n counts its fold; POLISH x/y counts every polish milestone (x the done ones), asking or not.
 */
export function milestoneSections(model: Pick<PriorityModel, 'milestones'>): { open: MilestoneModel[]; sections: MilestoneSection[] } {
  const unfolded = (m: MilestoneModel) => m.state.kind === 'needs_you' || (m.tier === 'critical' && !m.done);
  const polish = model.milestones.filter((m) => m.tier === 'polish');
  const done = model.milestones.filter((m) => m.tier === 'critical' && !unfolded(m));
  const polishFolded = polish.filter((m) => !unfolded(m));
  const sections: MilestoneSection[] = [];
  if (done.length) sections.push({ kind: 'done', label: 'Done', count: `${done.length}`, rows: done });
  if (polishFolded.length) sections.push({ kind: 'polish', label: 'Polish', count: `${polish.filter((m) => m.done).length}/${polish.length}`, rows: polishFolded });
  return { open: model.milestones.filter(unfolded), sections };
}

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

/** Sections in order: closed ones side by side share a line; an open one is its head over its milestones. */
export function sectionRuns(sections: readonly MilestoneSection[], open: ReadonlySet<SectionKind>): Array<{ open: boolean; sections: MilestoneSection[] }> {
  const runs: Array<{ open: boolean; sections: MilestoneSection[] }> = [];
  for (const s of sections) {
    const isOpen = open.has(s.kind);
    const last = runs[runs.length - 1];
    if (!isOpen && last && !last.open) last.sections.push(s);
    else runs.push({ open: isOpen, sections: [s] });
  }
  return runs;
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

/** What a sheet row asks the screen to open next: a second sheet, a prompt, or a confirm. `open` is left out on the priority's own screen. */
export type MenuUi = {
  open?: () => void;
  rename: () => void;
  moveTo: () => void;
  mergeInto: () => void;
  correct: () => void;
  copyLink: () => void;
};

/**
 * The priority's ⋯ (web's PriorityMenu): who placed it, then for the owner
 * Rename, the moves, done, set aside or restore, merge and Correct…; Open
 * and Copy link for anyone. `own` is the owner's active priorities in order;
 * the moves count only the open ones (a completed one has no rank).
 */
export function priorityMenu(row: PriorityRow, own: readonly PriorityRow[], writes: PriorityWrites, ui: MenuUi): { title: string; items: SheetItem[] } {
  const rank = row.status === 'active' ? row.rank : null;
  const why = rank != null ? rankProvenance(row) : null;
  const items: SheetItem[] = ui.open ? [{ label: 'Open', icon: 'arrow-right', onPress: ui.open }] : [];
  if (row.mine) {
    const count = Math.max(own.filter(isOpen).length, rank ?? 0);
    items.push({ label: 'Rename', icon: 'type', onPress: ui.rename });
    if (rank != null && rank > 1) items.push({ label: 'Move up', icon: 'arrow-up', onPress: () => writes.move(row.short_id, 'up') });
    if (rank != null && rank < count) items.push({ label: 'Move down', icon: 'arrow-down', onPress: () => writes.move(row.short_id, 'down') });
    if (rank != null && count > 1) items.push({ label: 'Move to #…', icon: 'hash', onPress: ui.moveTo });
    if (row.status !== 'done') items.push({ label: 'Mark done', icon: 'check-square', onPress: () => writes.markDone(row.short_id) });
    if (row.status === 'active') items.push({ label: 'Set aside', icon: 'archive', onPress: () => writes.setAside(row.short_id) });
    if (row.status === 'set_aside' || row.status === 'done') items.push({ label: 'Restore', icon: 'rotate-ccw', onPress: () => writes.restore(row.short_id) });
    if (row.status === 'active' && own.some((r) => r.short_id !== row.short_id)) items.push({ label: 'Merge into…', icon: 'git-merge', onPress: ui.mergeInto });
    items.push({ label: 'Correct…', icon: 'edit-3', onPress: ui.correct });
  }
  items.push({ label: 'Copy link', icon: 'link', onPress: ui.copyLink });
  return { title: why ? `#${rank} · ${why}` : row.title, items };
}

/** Move to #…: every place in the owner's order, the current one marked. */
export function moveToItems(row: PriorityRow, own: readonly PriorityRow[], writes: PriorityWrites): SheetItem[] {
  const rank = row.status === 'active' ? row.rank : null;
  const count = Math.max(own.filter(isOpen).length, rank ?? 0);
  return Array.from({ length: count }, (_, i) => i + 1).map((n) => ({
    label: `#${n}`,
    selected: n === rank,
    onPress: () => { if (n !== rank) writes.move(row.short_id, n); },
  }));
}

/** The milestone's ⋯ (web's MilestoneMenu), for the owner: Done or Undone, Rename, its tier, Drop, Correct…. */
export function milestoneMenu(row: PriorityRow, step: PriorityStep, writes: PriorityWrites, ui: { rename: () => void; drop: () => void; correct: () => void }): SheetItem[] {
  const polish = step.tier === 'polish';
  return [
    { label: step.done ? 'Undone' : 'Done', icon: step.done ? 'square' : 'check-square', onPress: () => writes.setStepDone(row.short_id, step.key, !step.done) },
    { label: 'Rename', icon: 'type', onPress: ui.rename },
    { label: polish ? 'Move to critical' : 'Move to polish', icon: polish ? 'arrow-up-circle' : 'arrow-down-circle', onPress: () => writes.setStepTier(row.short_id, step.key, polish ? 'critical' : 'polish') },
    { label: 'Drop…', icon: 'trash-2', destructive: true, onPress: ui.drop },
    { label: 'Correct…', icon: 'edit-3', onPress: ui.correct },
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

/** A workspace chip's press: turn it off, or back on. */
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

/** One checkbox row of the Filter sheet: its mark, its name, its faceted count, and the change a press makes. */
export type FilterSheetRow = {
  id: string;
  label: string;
  checked: boolean;
  count: number;
  patch: PriorityFiltersPatch;
  mark?: { person: FilterPerson } | { workspace: string } | { milestone: MilestoneFacet };
};
export type FilterSheetSection = { title: string; rows: FilterSheetRow[] };

const toggled = <T,>(list: readonly T[], v: T): T[] => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

/**
 * The Filter sheet (web's FilterMenu): Person, Workspace, Status, Milestones
 * and More, each option with its faceted count. A person whose count is 0 is
 * left out unless picked; every workspace is listed (they are the chips),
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

/** How many filters are on (the Filter control's badge): search text and workspaces aside. */
export const filtersOn = (f: PriorityFilters) => f.people.length + f.statuses.length + f.milestones.length + Number(f.critical) + Number(f.plan);

/** Sort as a picker sheet, like Group by: the five sorts, the current one checked. */
export function sortSheet(value: PrioritySort, choose: (s: PrioritySort) => void): SheetItem[] {
  return SORTS.map((s) => ({ label: SORT_LABEL[s], selected: s === value, onPress: () => { if (s !== value) choose(s); } }));
}

/** "121 more hidden by filters", the "· 3 need you" beside it its own part. `more` is left out where nothing is listed. */
export function hiddenByFiltersText(count: number, needsYou: number, more = true): { hidden: string; needsYou: string | null } {
  return { hidden: `${count} ${more ? 'more ' : ''}hidden by filters`, needsYou: needsYou > 0 ? `${needsYou} ${needsYou === 1 ? 'needs' : 'need'} you` : null };
}
