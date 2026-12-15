// The phone's priorities (app/priorities.tsx, app/priority/[id].tsx) cannot
// load under bun (React Native), so what they show and what their presses do
// are tested here, over the same models the screens build (web
// lib/priorityList buildModels).
import { describe, expect, it } from 'bun:test';
import type { PriorityItem } from '@codecast/shared/contracts/priorities';
import { buildModels, finishedSessions, lastDays, leftoverModel, workModel, type ItemLine } from '@codecast/web/lib/priorityList';
import { withLiveTasks } from '@codecast/web/lib/priorityLive';
import type { PriorityWrites } from '@codecast/web/lib/priorities';
import { buildSections, itemRows, pageControls, sectionItems } from '@codecast/web/lib/prioritySections';
import { DEFAULT_FILTERS, facetCounts, kindsOfModels, pageRows, peopleOf } from '@codecast/web/lib/priorityFilters';
import { completedTimeline } from '@codecast/web/lib/priorityTimeline';
import {
  CLEAR_ALL_FILTERS, completedBar, filterSheetSections, faceWords, hiddenByFiltersText, prefAfter, sortSheet, viewOfPref,
  dayBar, dayLabel, foldCounts, groupBySheet, itemFold, itemLabel, itemMeta, itemRoute, itemTitle, toggleHidden, viewOptionsSheet,
  evaluatingBadge, moveToItems, priorityMenu, rowBadge, sessionMenu, sessionTargets, snoozeItems, standingOf,
  clearFinishedAlert, itemActions, sessionSnoozeItems, type ItemStore,
  priorityTitleRoute, prioritySessionRoute,
} from './prioritiesList';

const NOW = Date.now();
const HOUR = 3_600_000;
type Over = Record<string, unknown>;
const sess = (id: string, state: string, over: Over = {}) => ({
  kind: 'session', id: `conv-${id}`, short_id: id, title: `Session ${id}`, state, session_state: state,
  mine: true, started_by_viewer: true, last_active_at: NOW - HOUR, ...over,
}) as PriorityItem;
const task = (id: string, status: string, over: Over = {}) => ({
  kind: 'task', id: `task-${id}`, short_id: id, title: `Task ${id}`, status, priority: 'high', critical: status !== 'dropped', by: 'pass',
  state: status === 'done' || status === 'dropped' ? 'done' : status === 'in_progress' || status === 'in_review' ? 'idle' : 'unstarted', last_active_at: NOW - 2 * HOUR, created_at: NOW - 7 * 24 * HOUR, ...over,
}) as PriorityItem;
const plan = (id: string, over: Over = {}) => ({
  kind: 'plan', id: `plan-${id}`, short_id: id, title: `Plan ${id}`, status: 'active', done: 1, total: 4, by: 'pass', state: 'idle', last_active_at: NOW - 3 * HOUR, ...over,
}) as PriorityItem;
const ITEMS = [
  sess('a', 'needs_you'),
  sess('w', 'working', { last_active_at: NOW }),
  sess('b', 'idle', { session_state: 'dormant' }),
  task('ct-1', 'open'),
  task('ct-2', 'open', { priority: 'medium', critical: false }),
  plan('pl-60'),
  task('ct-3', 'done'),
  sess('d', 'done'),
];
const row = (over: Over = {}) => ({
  _id: 'p7', short_id: 'pri-7', title: 'Priorities for Union', summary: '', status: 'active', rank: 2, person_pos: 2, ai_rank: 2, rank_source: 'person', serves: null,
  items: ITEMS, counts: { critical_done: 1, critical_total: 2 },
  workspace: 'team:t1', user_id: 'me', owner: 'Jason', mine: true, first_seen_at: NOW - 30 * HOUR, last_active_at: NOW, done_at: null,
  session_count: 4, session_count_more: false, sessions: [], correction_pending: false,
  ...over,
}) as any;
/** `asking`: the conversations the sidebar files under Needs You (the inbox's live verdict); the rest keep the server's state. */
const model = (r: any, asking: string[] = []) => buildModels([r], undefined, (id) => (asking.includes(id) ? { mark: 'needs_you', asks: true, target: id } : undefined), lastDays(10, NOW))[0];

/** Every write a press makes, by name and arguments. */
function recorder() {
  const calls: Array<[string, ...unknown[]]> = [];
  const writes = new Proxy({}, { get: (_t, name: string) => (...args: unknown[]) => { calls.push([name, ...args]); } }) as PriorityWrites;
  return { calls, writes };
}
const noUi = { open: () => {}, rename: () => {}, moveTo: () => {}, snooze: () => {}, mergeInto: () => {}, hide: () => {}, newSession: () => {}, copyLink: () => {} };

describe("a priority's items", () => {
  it('lists the open ones best first (needs you, working, idle, not started), the low-priority tasks and the done ones apart', () => {
    const m = model(row(), ['conv-a']);
    expect(m.open.map((i) => i.short_id)).toEqual(['a', 'w', 'b', 'pl-60', 'ct-1']);
    expect(m.low.map((i) => i.short_id)).toEqual(['ct-2']);
    expect(m.done.map((i) => i.short_id)).toEqual(['d', 'ct-3']);
  });

  it('the list draws every open one, best first: the critical path is never cut; low and done ones fold apart', () => {
    const extra = [sess('x', 'working'), task('ct-8', 'open', { priority: 'low', critical: false })];
    const m = model(row({ items: [...ITEMS, ...extra] }), ['conv-a']);
    const listed = itemFold(m);
    expect(listed.open.map((i) => i.short_id)).toEqual(['a', 'w', 'x', 'b', 'pl-60', 'ct-1']);
    expect([listed.low.length, listed.done.length, listed.cut, listed.empty]).toEqual([2, 2, false, null]);
  });

  it('the fold line reads "N done, M low priority", each count its own press; a zero one is left out', () => {
    const m = model(row({ items: [...ITEMS, task('ct-8', 'open', { priority: 'low', critical: false })] }));
    expect(foldCounts(itemFold(m))).toEqual([{ key: 'done', label: '2 done' }, { key: 'low', label: '2 low priority' }]);
    expect(foldCounts(itemFold(model(row({ items: [sess('w', 'working'), task('ct-3', 'done')] }))))).toEqual([{ key: 'done', label: '1 done' }]);
    expect(foldCounts(itemFold(model(row({ items: [task('ct-2', 'open', { priority: 'medium', critical: false })] }))))).toEqual([{ key: 'low', label: '1 low priority' }]);
  });

  it('a session is never folded as low priority, even standing for a non-critical task', () => {
    const m = model(row({ items: [sess('s', 'idle', { task: 'ct-5', task_status: 'open', task_priority: 'low' })] }));
    expect([m.open.length, m.low.length]).toEqual([1, 0]);
  });

  it('a row with only low-priority tasks is not empty', () => {
    expect(itemFold(model(row({ items: [task('ct-2', 'open', { priority: 'medium', critical: false })] }))).empty).toBeNull();
  });

  it('a row the list read only in part says its screen has the rest; with nothing read, that its items are there', () => {
    expect(itemFold(model(row({ items_cut: true }))).cut).toBe(true);
    expect(itemFold(model(row({ items: [], items_partial: true }))).empty).toBe('on_page');
    expect(itemFold(model(row({ items: [] }))).empty).toBe('nothing');
  });

  it('a task a session stands for is that session\'s line, with no task id: only its age', () => {
    const standIn = sess('s9', 'working', { task: 'ct-9', task_status: 'in_progress', task_priority: 'urgent' });
    const m = model(row({ items: [standIn, task('ct-1', 'open')] }));
    expect(m.open.map((i) => `${i.kind}:${i.short_id}`)).toEqual(['session:s9', 'task:ct-1']);
    expect(itemMeta(m.open[0], NOW)).toBe('1h');
    // VoiceOver still hears the state the mark draws.
    expect(itemLabel(m.open[0], 'Session s9', NOW)).toBe('Session s9 · Working · 1h');
  });

  it('a session line says no state word, only its age; the mark carries Needs you', () => {
    const asked = model(row(), ['conv-a']).open[0];
    expect(itemMeta(asked, NOW)).toBe('1h');
    expect(itemLabel(asked, 'Session a', NOW)).toBe('Session a · Needs you · 1h');
    expect(itemMeta(model(row()).open.find((i) => i.short_id === 'w')!, NOW)).toBe('now');
  });

  it('a task line says when it was made, never its status or Critical; a plan its progress', () => {
    const m = model(row());
    const line = (id: string) => [...m.open, ...m.low, ...m.done].find((i) => i.short_id === id)!;
    expect(itemMeta(line('ct-1'), NOW)).toBe('7d');
    expect(itemMeta(line('ct-2'), NOW)).toBe('7d');
    expect(itemMeta(line('ct-3'), NOW)).toBe('7d');
    expect(itemMeta(line('pl-60'), NOW)).toBe('1/4');
    expect(itemLabel(line('ct-1'), 'Task ct-1', NOW)).toBe('Task ct-1 · Open · 7d');
    // A task from before created_at existed says nothing after its title.
    expect(itemMeta(model(row({ items: [task('ct-4', 'open', { created_at: undefined })] })).open[0], NOW)).toBeNull();
  });

  it('every line opens its native screen, never a web page: a session at its target, a task, a plan', () => {
    const m = model(row());
    const line = (id: string) => [...m.open, ...m.done].find((i) => i.short_id === id)!;
    expect(itemRoute(line('w'))).toBe('/session/conv-w');
    expect(itemRoute(line('ct-1'))).toBe('/task/ct-1');
    expect(itemRoute(line('pl-60'))).toBe('/plan/pl-60');
    // A session riding its role's lead opens the lead, where the answer is.
    const rides = buildModels([row()], undefined, (id) => (id === 'conv-a' ? { mark: 'needs_you', asks: true, target: 'conv-lead' } : undefined), [])[0].open[0];
    expect(itemRoute(rides)).toBe('/session/conv-lead');
  });

  it('a closed critical task in the store repaints the line and the count at once', () => {
    const live = withLiveTasks(row(), { t1: { _id: 't1', short_id: 'ct-1', title: 'Task ct-1', status: 'done', priority: 'high', updated_at: NOW } });
    expect(live.counts).toEqual({ critical_done: 2, critical_total: 2 });
    expect(model(live).done.map((i) => i.short_id)).toContain('ct-1');
  });

  it("an item reads as its own title: a session with none is untitled, a task or plan its id", () => {
    expect(itemTitle({ kind: 'session', title: 'Eval case scoping', short_id: 'x' })).toBe('Eval case scoping');
    expect(itemTitle({ kind: 'session', title: '', short_id: 'x' })).toBe('Untitled session');
    expect(itemTitle({ kind: 'task', title: '', short_id: 'ct-4' })).toBe('ct-4');
  });
});

describe('ten days', () => {
  it('an empty day is a thin line; a busier one is taller and darker, capped at the shared peak', () => {
    expect(dayBar(0, 10, 20)).toEqual({ height: 2, opacity: 1 });
    const some = dayBar(2, 10, 20);
    const peak = dayBar(10, 10, 20);
    expect(some.height).toBeLessThan(peak.height);
    expect(some.opacity).toBeLessThan(peak.opacity);
    expect(peak).toEqual({ height: 20, opacity: 1 });
    expect(dayBar(40, 10, 20)).toEqual(peak);
  });

  it('labels a day by its date, today as Today', () => {
    expect(dayLabel('2026-11-07', false)).toBe('7');
    expect(dayLabel('2026-11-26', true)).toBe('Today');
  });
});

describe('the menus press web\'s writes', () => {
  const own = [row({ short_id: 'pri-1', rank: 1 }), row(), row({ short_id: 'pri-9', rank: 3 })];

  const labels = (r: any) => priorityMenu(r, own, recorder().writes, noUi, NOW).items.map((i) => i.label);
  const DAY = 24 * HOUR;

  it("an open priority's ⋯: the moves (the phone has no drag), then web's verbs in web's order, each pressing the same write", () => {
    const { calls, writes } = recorder();
    let snoozed = false;
    let started = false;
    let movedTo = false;
    const { title, items } = priorityMenu(row(), own, writes, { ...noUi, moveTo: () => { movedTo = true; }, snooze: () => { snoozed = true; }, newSession: () => { started = true; } }, NOW);
    expect(title).toBe('#2 · you placed it');
    expect(items.map((i) => i.label)).toEqual(['Open', 'Rename', 'Move up', 'Move down', 'Move to #…', 'Snooze…', 'Stash', 'Mark done', 'Close', 'Merge into…', 'New session', 'Copy link']);
    for (const label of ['Move up', 'Move down', 'Move to #…', 'Snooze…', 'Stash', 'Mark done', 'Close', 'New session']) items.find((i) => i.label === label)!.onPress();
    expect(snoozed && started && movedTo).toBe(true);
    expect(calls).toEqual([['move', 'pri-7', 'up'], ['move', 'pri-7', 'down'], ['setAside', 'pri-7'], ['markDone', 'pri-7'], ['close', 'pri-7']]);
    // The first has no Move up, the last no Move down; Move to #… lists every open place, its own marked.
    expect(labels(own[0])).not.toContain('Move up');
    expect(labels(own[2])).not.toContain('Move down');
    const places = moveToItems(row(), own, writes, NOW);
    expect(places.map((p) => [p.label, !!p.selected])).toEqual([['#1', false], ['#2', true], ['#3', false]]);
    places[0].onPress();
    expect(calls.at(-1)).toEqual(['move', 'pri-7', 1]);
  });

  it('only an open priority moves; no menu offers Set aside or Correct…', () => {
    const states = [row({ snoozed_until: NOW + DAY }), row({ status: 'set_aside', rank: null }), row({ status: 'quiet', rank: null }), row({ status: 'done', rank: null })];
    for (const r of states) {
      for (const l of labels(r)) expect(['Move up', 'Move down', 'Move to #…', 'Set aside', 'Correct…']).not.toContain(l);
    }
    for (const l of labels(row())) expect(['Set aside', 'Correct…']).not.toContain(l);
  });

  it('a sleeping priority wakes now or closes; a stashed or quiet one restores or closes', () => {
    const { calls, writes } = recorder();
    const sleeping = row({ snoozed_until: NOW + DAY });
    expect(standingOf(sleeping, NOW)).toBe('sleeping');
    const items = priorityMenu(sleeping, own, writes, noUi, NOW).items;
    expect(items.map((i) => i.label)).toEqual(['Open', 'Rename', 'Wake now', 'Close', 'New session', 'Copy link']);
    items.find((i) => i.label === 'Wake now')!.onPress();
    expect(calls).toEqual([['restore', 'pri-7']]);
    // A snooze that has passed is open again.
    expect(standingOf(row({ snoozed_until: NOW - 1 }), NOW)).toBe('open');
    for (const status of ['set_aside', 'quiet']) {
      expect(labels(row({ status, rank: null }))).toEqual(['Open', 'Rename', 'Restore', 'Close', 'New session', 'Copy link']);
    }
  });

  it('an evaluating priority is marked done or closes, and never moves (it left the ranking)', () => {
    const { calls, writes } = recorder();
    const evaluating = row({ status: 'evaluating', rank: null, check_at: NOW + DAY });
    expect(standingOf(evaluating, NOW)).toBe('evaluating');
    const { title, items } = priorityMenu(evaluating, own, writes, noUi, NOW);
    expect(title).toBe('Priorities for Union');
    expect(items.map((i) => i.label)).toEqual(['Open', 'Rename', 'Mark done', 'Close', 'New session', 'Copy link']);
    items.find((i) => i.label === 'Mark done')!.onPress();
    items.find((i) => i.label === 'Close')!.onPress();
    expect(calls).toEqual([['markDone', 'pri-7'], ['close', 'pri-7']]);
    // A stale rank on the row (the live overlay moved it before the server renumbered) still offers no move.
    expect(labels(row({ status: 'evaluating', rank: 2 }))).not.toContain('Move up');
  });

  it('a done or closed priority restores or hides from the timeline; a hidden one shows again', () => {
    const { calls, writes } = recorder();
    let hidden = false;
    const done = row({ status: 'done', rank: null, done_at: NOW });
    const items = priorityMenu(done, own, writes, { ...noUi, hide: () => { hidden = true; } }, NOW).items;
    expect(items.map((i) => i.label)).toEqual(['Open', 'Rename', 'Restore', 'Hide from timeline', 'New session', 'Copy link']);
    items.find((i) => i.label === 'Hide from timeline')!.onPress();
    items.find((i) => i.label === 'Restore')!.onPress();
    expect(hidden).toBe(true);
    expect(labels(row({ status: 'done', abandoned: true, rank: null }))).toContain('Hide from timeline');
    const shown = priorityMenu(row({ status: 'done', archived: true, rank: null }), own, writes, noUi, NOW).items.find((i) => i.label === 'Show in timeline')!;
    shown.onPress();
    expect(calls).toEqual([['restore', 'pri-7'], ['archive', 'pri-7', false]]);
  });

  it("on the priority's own screen there is no Open", () => {
    const { writes } = recorder();
    const { open: _open, ...screenUi } = noUi;
    expect(priorityMenu(row(), own, writes, screenUi).items.map((i) => i.label)).not.toContain('Open');
  });

  it("a teammate's priority ⋯ holds Open and Copy link alone, in every state", () => {
    const { writes } = recorder();
    for (const over of [{}, { snoozed_until: NOW + DAY }, { status: 'set_aside' }, { status: 'done' }]) {
      expect(priorityMenu(row({ mine: false, rank: null, ...over }), [], writes, noUi, NOW).items.map((i) => i.label)).toEqual(['Open', 'Copy link']);
    }
  });

  it("Merge into… only while the owner has another active priority", () => {
    expect(priorityMenu(row(), [row()], recorder().writes, noUi, NOW).items.map((i) => i.label)).not.toContain('Merge into…');
  });

  it("Snooze… offers the shared choices, each snoozing until its time", () => {
    const { calls, writes } = recorder();
    const at = new Date(2026, 11, 12, 15, 0).getTime(); // a Saturday afternoon
    const items = snoozeItems(row(), writes, at);
    expect(items.map((i) => i.label)).toEqual(['1 day', '3 days', '1 week', '1 month', 'Pick date…']);
    items[0].onPress();
    expect(calls).toEqual([['snooze', 'pri-7', new Date(2026, 11, 13, 15, 0).getTime()]]);
  });

  it('a row says when a sleeping one wakes, and where a past one stands; an open one says nothing', () => {
    const at = new Date(2026, 11, 12, 15, 0).getTime();
    expect(rowBadge(row(), at)).toBeNull();
    expect(rowBadge(row({ snoozed_until: new Date(2026, 11, 15, 9, 0).getTime() }), at)).toBe('Wakes Tue Dec 15');
    expect(rowBadge(row({ snoozed_until: new Date(2026, 11, 13, 9, 0).getTime() }), at)).toBe('Wakes tomorrow 9 AM');
    expect(rowBadge(row({ snoozed_until: at - 1 }), at)).toBeNull();
    expect(rowBadge(row({ status: 'set_aside' }), at)).toBe('Stashed');
    expect(rowBadge(row({ status: 'quiet', last_active_at: new Date(2026, 10, 30).getTime() }), at)).toBe('Idle since Nov 30');
    expect(rowBadge(row({ status: 'done', abandoned: true, done_at: at }), at)).toBe('✕ Closed Dec 12');
    expect(rowBadge(row({ status: 'done', done_at: at }), at)).toBe('✓ Done Dec 12');
    // Evaluating is still open work: no past badge (never "Stashed"); its goal line says when it is checked.
    expect(rowBadge(row({ status: 'evaluating', rank: null }), at)).toBeNull();
  });

  it("an evaluating priority's screen says when its session next checks the goal", () => {
    expect(evaluatingBadge(row({ status: 'evaluating', check_at: NOW + 2 * DAY }), NOW)).toBe('Evaluating · check in 2d');
    expect(evaluatingBadge(row({ status: 'evaluating', check_at: NOW + 40 * 60_000 }), NOW)).toBe('Evaluating · check in 40m');
    expect(evaluatingBadge(row({ status: 'evaluating', check_at: NOW - 1 }), NOW)).toBe('Evaluating · check due');
    expect(evaluatingBadge(row({ status: 'evaluating', check_at: null }), NOW)).toBe('Evaluating');
    expect(evaluatingBadge(row(), NOW)).toBeNull();
  });

  it('the moves count only open priorities: a completed one has no place to move past', () => {
    const { writes } = recorder();
    // pri-9 is done: it is the Completed timeline's, so pri-7 (#2) is last of two.
    const completed = row({ short_id: 'pri-9', rank: null, status: 'done', done_at: NOW, counts: { critical_done: 2, critical_total: 2 } });
    const mixed = [row({ short_id: 'pri-1', rank: 1 }), row(), completed];
    expect(moveToItems(row(), mixed, writes).map((i) => i.label)).toEqual(['#1', '#2']);
    expect(priorityMenu(row(), mixed, writes, noUi).items.map((i) => i.label)).not.toContain('Move down');
  });

  it("a session's ⋯ takes it off the priority, or moves it to another", () => {
    const { calls, writes } = recorder();
    let moving = false;
    const items = sessionMenu(row(), { short_id: 'b', mine: true }, writes, { moveTo: () => { moving = true; } })!;
    expect(items.map((i) => i.label)).toEqual(['Not this priority', 'Move to…']);
    items[0].onPress();
    items[1].onPress();
    expect(calls).toEqual([['sessionNotThis', 'b', 'pri-7']]);
    expect(moving).toBe(true);
  });

  it("either owner may unlink a session from a priority; only the owner of both moves it; nobody else gets a menu", () => {
    const { writes } = recorder();
    const noMove = { moveTo: () => {} };
    expect(sessionMenu(row({ mine: false }), { short_id: 'b', mine: true }, writes, noMove)!.map((i) => i.label)).toEqual(['Not this priority']);
    expect(sessionMenu(row(), { short_id: 'b', mine: false }, writes, noMove)!.map((i) => i.label)).toEqual(['Not this priority']);
    expect(sessionMenu(row({ mine: false }), { short_id: 'b', mine: false }, writes, noMove)).toBeNull();
    // A co-owned session (mine, started by someone else): the server refuses its unlink on a teammate's priority, so no menu.
    expect(sessionMenu(row({ mine: false }), { short_id: 'b', mine: true, started_by_viewer: false }, writes, noMove)).toBeNull();
    expect(sessionMenu(row(), { short_id: 'b', mine: true, started_by_viewer: false }, writes, noMove)!.map((i) => i.label)).toEqual(['Not this priority']);
  });

  it("a session moves to the owner's other active priorities, in their order, as a flat list", () => {
    expect(sessionTargets(row(), own).map((r) => r.short_id)).toEqual(['pri-1', 'pri-9']);
  });
});

describe('the list across workspaces', () => {
  // The viewer in Codecast (active) and Union, a teammate in both; one done priority of the viewer's in Codecast, which is the
  // Completed timeline's (lib/priorityTimeline), never a section's.
  const p = (short_id: string, workspace: string, user: 'me' | 'ashot', rank: number | null, over: Record<string, unknown> = {}) =>
    row({ _id: short_id, short_id, title: short_id, workspace, user_id: user, owner: user === 'me' ? 'Jason' : 'Ashot', mine: user === 'me', rank, person_pos: user === 'me' ? rank : null, ai_rank: rank, owner_image: user === 'ashot' ? 'https://x/ashot.png' : null, ...over });
  const rows = [
    p('u-me-1', 'team:union', 'me', 1),
    p('c-me-1', 'team:codecast', 'me', 1),
    p('c-me-2', 'team:codecast', 'me', 2),
    p('c-me-done', 'team:codecast', 'me', null, { status: 'done', done_at: NOW }),
    p('c-ash-1', 'team:codecast', 'ashot', 1),
    p('c-ash-2', 'team:codecast', 'ashot', 2),
    p('u-ash-1', 'team:union', 'ashot', 1),
  ];
  const workspaceNames = { 'team:codecast': 'Codecast', 'team:union': 'Union' };
  const opts = { activeWorkspace: 'team:union', hidden: [] as string[], workspaceNames };
  const layout = (groupBy: string, over: Partial<typeof opts> = {}, list = rows) => {
    const o = { ...opts, ...over };
    const controls = pageControls(list, o);
    return sectionItems(buildSections(list, { ...o, groupBy }), { headings: controls.showSectionHeadings, people: controls.showGroupBy });
  };
  const said = (items: ReturnType<typeof sectionItems>) => items.map((i) =>
    i.kind === 'heading' ? `${i.level === 'section' ? '#' : '-'} ${i.name}${i.count != null ? ` ${i.count}` : ''}` : i.kind === 'past' ? `fold ${i.rows.length}` : `${i.row.short_id}${i.face ? ' @' : ''}`);

  it('by default: the active workspace first, each person labelled inside it, the fold last in its group', () => {
    expect(said(layout('workspace_person'))).toEqual([
      '# Union 2', '- You', 'u-me-1', '- Ashot', 'u-ash-1',
      '# Codecast 4', '- You', 'c-me-1', 'c-me-2', '- Ashot', 'c-ash-1', 'c-ash-2',
    ]);
  });

  it("Workspace grouping interleaves by rank, the viewer first within one, each with its owner's face", () => {
    expect(said(layout('workspace'))).toEqual([
      '# Union 2', 'u-me-1 @', 'u-ash-1 @',
      '# Codecast 4', 'c-me-1 @', 'c-ash-1 @', 'c-me-2 @', 'c-ash-2 @',
    ]);
  });

  it('Person then workspace: a heading per person with their face, a label per workspace', () => {
    const items = layout('person_workspace');
    expect(said(items)).toEqual([
      '# You 3', '- Union', 'u-me-1', '- Codecast', 'c-me-1', 'c-me-2',
      '# Ashot 3', '- Union', 'u-ash-1', '- Codecast', 'c-ash-1', 'c-ash-2',
    ]);
    const ashot = items.find((i) => i.kind === 'heading' && i.name === 'Ashot');
    expect(ashot).toMatchObject({ mark: { face: { owner_image: 'https://x/ashot.png' } } });
  });

  it('a hidden workspace leaves its section out; one workspace left draws no heading', () => {
    expect(said(layout('workspace_person', { hidden: ['team:union'] }))).toEqual(['- You', 'c-me-1', 'c-me-2', '- Ashot', 'c-ash-1', 'c-ash-2']);
  });

  it('the viewer alone in one workspace: no heading, no person label', () => {
    expect(said(layout('workspace_person', {}, rows.filter((r) => r.mine && r.workspace === 'team:codecast')))).toEqual(['c-me-1', 'c-me-2']);
  });

  it("a teammate's ranks read 1..n as the server numbered them", () => {
    const items = layout('workspace_person', { hidden: ['team:union'] }).filter((i) => i.kind === 'row' && !i.row.mine);
    expect(items.map((i) => (i.kind === 'row' ? i.row.rank : null))).toEqual([1, 2]);
  });

  it('every row the list draws, folded ones included, gets a model', () => {
    expect(itemRows(layout('workspace')).map((r) => r.short_id).sort()).toEqual(rows.filter((r) => r.status !== 'done').map((r) => r.short_id).sort());
  });

  it("a Workspace row's press hides its workspace, and shows it again", () => {
    expect(toggleHidden([], 'team:union')).toEqual(['team:union']);
    expect(toggleHidden(['team:union', 'user:me'], 'team:union')).toEqual(['user:me']);
  });

  it('Group by offers what the page allows, the current one checked, and a press on it changes nothing', () => {
    const chosen: string[] = [];
    const items = groupBySheet(pageControls(rows, opts).groupByOptions, 'workspace', (g) => chosen.push(g));
    expect(items.map((i) => `${i.label}${i.selected ? ' ✓' : ''}`)).toEqual(['Workspace, then person', 'Person, then workspace', 'Workspace ✓', 'None']);
    items[2].onPress();
    items[1].onPress();
    expect(chosen).toEqual(['person_workspace']);
  });
});

describe('filters and sort (the pref is the truth on the phone)', () => {
  const p = (short_id: string, workspace: string, user: 'me' | 'ashot', over: Record<string, unknown> = {}) =>
    row({ _id: short_id, short_id, title: short_id, workspace, user_id: user, owner: user === 'me' ? 'Jason' : 'Ashot', mine: user === 'me', ...over });
  const rows = [
    p('c-me-1', 'team:codecast', 'me'),
    p('c-me-2', 'team:codecast', 'me', { items: [task('ct-8', 'done')], counts: { critical_done: 1, critical_total: 1 } }),
    p('c-me-done', 'team:codecast', 'me', { status: 'done', done_at: NOW }),
    p('c-ash-1', 'team:codecast', 'ashot', { items: [sess('q', 'working', { mine: false })], counts: { critical_done: 0, critical_total: 0 } }),
    p('u-ash-1', 'team:union', 'ashot', { items: [task('ct-7', 'open')], counts: { critical_done: 0, critical_total: 1 } }),
  ];
  const workspaces = [{ key: 'team:codecast', name: 'Codecast', count: 3 }, { key: 'team:union', name: 'Union', count: 1 }];
  const kindsOf = kindsOfModels(buildModels(rows, undefined, () => undefined, lastDays(10, NOW)));
  const sheet = (filters = DEFAULT_FILTERS, hidden: string[] = []) =>
    filterSheetSections({ counts: facetCounts(rows, filters, hidden, kindsOf), filters, hidden, people: peopleOf(rows), workspaces, showWorkspaces: true });
  const said = (sections: ReturnType<typeof sheet>) => Object.fromEntries(sections.map((s) => [s.title, s.rows.map((r) => `${r.label}${r.checked ? ' ✓' : ''} ${r.count}`)]));

  it('reads the pref with defaults: unknown values dropped, never a search text', () => {
    expect(viewOfPref(undefined)).toEqual({ filters: DEFAULT_FILTERS, sort: 'rank', hidden: [] });
    // A pref from before Completed names `done`: it reads as Completed.
    expect(viewOfPref({ filters: { people: ['me', 3], statuses: ['done', 'bogus'], critical: true, q: 'stale' }, sort: 'recent', hidden: ['team:union'], compact: true }))
      .toEqual({ filters: { ...DEFAULT_FILTERS, people: ['me'], statuses: ['completed'], critical: true }, sort: 'recent', hidden: ['team:union'] });
    expect(viewOfPref({ sort: 'sideways' }).sort).toBe('rank');
    // Filters never chosen show the viewer's own; a chosen everyone stays.
    expect(viewOfPref({ compact: true }, 'me').filters.people).toEqual(['me']);
    expect(viewOfPref({ filters: { people: [] } }, 'me').filters.people).toEqual([]);
  });

  it('a change replaces only the facets it names and keeps the rest of the bag; the search text is never written', () => {
    const current = { group_by: 'workspace', compact: true, collapsed: ['ws:team:x'], filters: { people: ['me'], statuses: [], items: [], critical: false, plan: false }, sort: 'newest', hidden: ['team:union'] };
    const opened = viewOfPref(current);
    expect(prefAfter(current, opened, { items: ['needs_you'] })).toEqual({
      ...current,
      filters: { people: ['me'], statuses: [], items: ['needs_you'], critical: false, plan: false },
    });
    expect(prefAfter(current, opened, { q: 'flag' })).toBeNull();
    const written = prefAfter(current, opened, { q: 'flag', sort: 'rank' })!;
    expect(written.sort).toBe('rank');
    expect(written.filters).not.toHaveProperty('q');
    expect(prefAfter(current, opened, CLEAR_ALL_FILTERS)).toEqual({ ...current, filters: { people: [], statuses: [], items: [], critical: false, plan: false }, hidden: [] });
  });

  it('the sheet lists every facet with faceted counts, no Show', () => {
    expect(said(sheet())).toEqual({
      // c-me-done is Completed, never Active; c-me-2 has nothing open, so no item state counts it.
      Person: ['You 2', 'Ashot 2'],
      Workspace: ['Codecast ✓ 3', 'Union ✓ 1'],
      Status: ['Active 4', 'Completed 1', 'Stashed 0', 'Idle 0'],
      // The viewer's own needs_you their inbox does not draw reads idle (lib/priorityList lineOf).
      Items: ['Needs you 0', 'Working 2', 'Idle 1', 'Not started 2'],
      More: ['Open critical tasks 2', 'Has a plan 1'],
    });
  });

  it('Person goes last, since its length changes with the workspaces picked; Status and More rows carry marks like Items', () => {
    const s = sheet();
    expect(s.map((x) => x.title)).toEqual(['Workspace', 'Status', 'Items', 'More', 'Person']);
    for (const title of ['Status', 'More']) expect(s.find((x) => x.title === title)!.rows.every((r) => r.mark)).toBe(true);
  });

  it("an option's count ignores its own facet, follows the others, and a person with none is left out unless picked", () => {
    const union = sheet({ ...DEFAULT_FILTERS, plan: true }, ['team:union']);
    expect(said(union).Person).toEqual(['You 1']);
    expect(said(union).Workspace).toEqual(['Codecast ✓ 1', 'Union 0']);
    expect(said(sheet({ ...DEFAULT_FILTERS, people: ['ashot'], plan: true })).Person).toEqual(['You 1', 'Ashot ✓ 0']);
  });

  it("a row's press is the change it names", () => {
    const s = sheet({ ...DEFAULT_FILTERS, statuses: ['completed'] }, ['team:union']);
    const press = (title: string, label: string) => s.find((x) => x.title === title)!.rows.find((r) => r.label === label)!.patch;
    expect(press('Status', 'Completed')).toEqual({ statuses: [] });
    expect(press('Status', 'Idle')).toEqual({ statuses: ['completed', 'quiet'] });
    expect(press('Workspace', 'Union')).toEqual({ hidden: [] });
    expect(press('More', 'Has a plan')).toEqual({ plan: true });
  });

  it('an Items row filters on an open item in that state', () => {
    const s = sheet();
    expect(s.find((x) => x.title === 'Items')!.rows.find((r) => r.label === 'Working')!.patch).toEqual({ items: ['working'] });
  });

  it("the toolbar's faces lose Group's words first, then Sort's; Filter truncates last", () => {
    const faces = { filter: 100, group: 186, groupBare: 48, sort: 84, sortBare: 48 };
    expect(faceWords({ room: 370, ...faces })).toEqual({ group: true, sort: true });
    expect(faceWords({ room: 369, ...faces })).toEqual({ group: false, sort: true });
    expect(faceWords({ room: 232, ...faces })).toEqual({ group: false, sort: true });
    expect(faceWords({ room: 231, ...faces })).toEqual({ group: false, sort: false });
    // No Group face: Sort keeps its words while it fits beside Filter.
    expect(faceWords({ room: 184, ...faces, group: 0, groupBare: 0 }).sort).toBe(true);
    expect(faceWords({ room: 183, ...faces, group: 0, groupBare: 0 }).sort).toBe(false);
  });

  it('View options holds one line per priority, Show completed, Expand recently completed and Expand completed only while completed shows, and Collapse all or Expand all only with headings', () => {
    const patches: object[] = [];
    let folded = 0;
    const DEFAULT = { compact: false, showCompleted: true, completedOpen: false, recentOpen: true };
    const items = viewOptionsSheet(DEFAULT, (p) => patches.push(p), { allFolded: false, onToggle: () => folded++ });
    expect(items.map((i) => [i.label, !!i.selected, i.icon])).toEqual([
      ['One line per priority', false, 'align-justify'], ['Show completed', true, 'check-circle'], ['Expand recently completed', true, 'clock'], ['Expand completed', false, 'list'], ['Collapse all', false, 'chevrons-up'],
    ]);
    items.forEach((i) => i.onPress());
    expect([patches, folded]).toEqual([[{ compact: true }, { show_completed: false }, { recent_open: false }, { completed_open: true }], 1]);
    expect(viewOptionsSheet({ compact: true, showCompleted: true, completedOpen: true, recentOpen: false }, () => {}, { allFolded: true, onToggle: () => {} }).map((i) => [i.label, !!i.selected]))
      .toEqual([['One line per priority', true], ['Show completed', true], ['Expand recently completed', false], ['Expand completed', true], ['Expand all', false]]);
    expect(viewOptionsSheet({ ...DEFAULT, showCompleted: false }, () => {}).map((i) => i.label)).toEqual(['One line per priority', 'Show completed']);
  });

  it('View options ends in Pin to bottom bar, checked while the list holds the slot', () => {
    const DEFAULT = { compact: false, showCompleted: false, completedOpen: false, recentOpen: true };
    let toggled = 0;
    const last = (on: boolean) => viewOptionsSheet(DEFAULT, () => {}, undefined, { on, onToggle: () => toggled++ }).at(-1)!;
    expect([last(false).label, !!last(false).selected, !!last(true).selected]).toEqual(['Pin to bottom bar', false, true]);
    last(true).onPress();
    expect(toggled).toBe(1);
  });

  it('Sort offers the five sorts, the current one checked, and a press on it changes nothing', () => {
    const chosen: string[] = [];
    const items = sortSheet('recent', (x) => chosen.push(x));
    expect(items.map((i) => `${i.label}${i.selected ? ' ✓' : ''}`)).toEqual(['Rank', 'Recent activity ✓', 'Needs you first', 'Most open critical', 'Newest']);
    items[1].onPress();
    items[4].onPress();
    expect(chosen).toEqual(['newest']);
  });

  it('the foot says what is hidden, and how many of those need you', () => {
    expect(hiddenByFiltersText(12, 0)).toEqual({ hidden: '12 more hidden by filters', needsYou: null });
    expect(hiddenByFiltersText(3, 1, false)).toEqual({ hidden: '3 hidden by filters', needsYou: '1 needs you' });
    expect(hiddenByFiltersText(3, 2).needsYou).toBe('2 need you');
  });
});

describe('the Completed timeline (web lib/priorityTimeline, drawn by components/priorities/CompletedTimeline)', () => {
  const DAY = 24 * HOUR;
  // Two completed (by the critical path, and by hand), one open, one set aside with its critical tasks done.
  const rows = [
    row({ _id: 'a', short_id: 'pri-a', title: 'Critical path done', status: 'done', rank: null, first_seen_at: NOW - 3 * DAY, done_at: NOW - HOUR,
      items: [task('ct-1', 'done'), task('ct-2', 'done'), task('ct-5', 'open', { priority: 'low', critical: false }), sess('s', 'done', { task: 'ct-6', task_status: 'done', task_priority: 'urgent' }), sess('o', 'done')],
      counts: { critical_done: 3, critical_total: 3 } }),
    row({ _id: 'b', short_id: 'pri-b', title: 'Marked done', status: 'done', rank: null, done_at: NOW - DAY - HOUR, items: [sess('n', 'done')], counts: { critical_done: 0, critical_total: 0 } }),
    row({ _id: 'c', short_id: 'pri-c', title: 'Still open', rank: 1 }),
    row({ _id: 'd', short_id: 'pri-d', title: 'Set aside', status: 'set_aside', rank: null, counts: { critical_done: 2, critical_total: 2 } }),
  ];

  it('holds the completed priorities newest first, and every entry has a model the phone draws it from', () => {
    const t = completedTimeline(rows, DEFAULT_FILTERS, [], undefined, NOW);
    const entries = t.weeks.flatMap((w) => w.entries);
    expect(entries.map((e) => e.row.short_id)).toEqual(['pri-a', 'pri-b']);
    const models = new Map(buildModels(pageRows(rows), undefined, () => undefined, lastDays(10, NOW)).map((m) => [m.row.short_id, m]));
    expect(entries.every((e) => models.has(e.row.short_id))).toBe(true);
  });

  it('a status filter shows it only with Completed picked', () => {
    expect(completedTimeline(rows, { ...DEFAULT_FILTERS, statuses: ['active'] }, [], undefined, NOW).count).toBe(0);
    expect(completedTimeline(rows, { ...DEFAULT_FILTERS, statuses: ['active', 'completed'] }, [], undefined, NOW).count).toBe(2);
  });

  it('an entry draws what it left open: its open items off the critical path and its open low tasks, nothing done', () => {
    const [a, b] = completedTimeline(rows, DEFAULT_FILTERS, [], undefined, NOW).weeks.flatMap((w) => w.entries);
    const left = leftoverModel(model(a.row));
    expect([...left.open, ...left.low, ...left.done].map((i) => i.short_id)).toEqual(['ct-5']);
    const none = leftoverModel(model(b.row));
    expect([...none.open, ...none.low, ...none.done]).toEqual([]);
  });

  it("a day's bar: a 2pt line when empty, else height and green by its share of the busiest day", () => {
    expect(completedBar(0, 3)).toEqual({ height: 2, green: null });
    expect(completedBar(3, 3)).toEqual({ height: 18, green: 100 });
    expect(completedBar(1, 4)).toEqual({ height: 5, green: 51 });
  });
});

describe("an item's own actions (web's hover cluster) and Clear finished", () => {
  /** Every store action a press makes, by name and arguments. */
  function store() {
    const calls: Array<[string, ...unknown[]]> = [];
    const s = new Proxy({}, { get: (_t, name: string) => (...args: unknown[]) => { calls.push([name, ...args]); } }) as ItemStore;
    return { calls, store: s };
  }
  const line = (item: PriorityItem, over: Over = {}) => ({ ...item, href: '/x', ...over }) as ItemLine;
  const labels = (r: any, item: ItemLine) => itemActions(r, item, store().store, { snooze: () => {} }).map((i) => i.label);

  it("the viewer's session snoozes, stashes or closes, each pressing the inbox's own action on its conversation", () => {
    const { calls, store: st } = store();
    let snoozing = false;
    const items = itemActions(row(), line(sess('b', 'idle')), st, { snooze: () => { snoozing = true; } });
    expect(items.map((i) => i.label)).toEqual(['Snooze…', 'Stash', 'Close']);
    for (const i of items) i.onPress();
    expect(snoozing).toBe(true);
    expect(calls).toEqual([['stashSession', 'conv-b'], ['closeSession', 'conv-b']]);
    const at = new Date(2026, 11, 12, 15, 0).getTime();
    const presets = sessionSnoozeItems('conv-b', st, at);
    expect(presets.map((i) => i.label)).toEqual(['1 day', '3 days', '1 week', '1 month', 'Pick date…']);
    presets[0].onPress();
    expect(calls.at(-1)).toEqual(['snoozeSession', 'conv-b', new Date(2026, 11, 13, 15, 0).getTime()]);
  });

  it("a stashed session has no Stash; a teammate's session has no actions, even on the viewer's priority", () => {
    expect(labels(row(), line(sess('b', 'idle'), { mark: 'stashed' }))).toEqual(['Snooze…', 'Close']);
    // One the inbox does not draw reads stashed from its own server state.
    expect(labels(row(), line(sess('b', 'stashed')))).toEqual(['Snooze…', 'Close']);
    expect(labels(row(), line(sess('b', 'idle', { mine: false })))).toEqual([]);
    // The viewer's own session on a teammate's priority still takes its actions.
    expect(labels(row({ mine: false }), line(sess('b', 'idle')))).toEqual(['Snooze…', 'Stash', 'Close']);
  });

  it("a task on the viewer's priority is done, dropped, and lowered (critical) or raised (not); a plan is done or dropped", () => {
    const { calls, store: st } = store();
    const t = itemActions(row(), line(task('ct-1', 'open')), st, { snooze: () => {} });
    expect(t.map((i) => i.label)).toEqual(['Done', 'Drop', 'Low priority']);
    for (const i of t) i.onPress();
    const low = itemActions(row(), line(task('ct-2', 'open', { priority: 'medium', critical: false })), st, { snooze: () => {} });
    expect(low.map((i) => i.label)).toEqual(['Done', 'Drop', 'High priority']);
    low[2].onPress();
    const p = itemActions(row(), line(plan('pl-60')), st, { snooze: () => {} });
    expect(p.map((i) => i.label)).toEqual(['Done', 'Drop']);
    for (const i of p) i.onPress();
    expect(calls).toEqual([
      ['closeTask', 'ct-1', 'done'], ['closeTask', 'ct-1', 'dropped'], ['updateTask', 'ct-1', { priority: 'medium' }],
      ['updateTask', 'ct-2', { priority: 'high' }],
      ['updatePlan', 'pl-60', { status: 'done' }], ['updatePlan', 'pl-60', { status: 'abandoned' }],
    ]);
  });

  it("a session standing for an open task off the critical path raises that task; one for a critical, closed or no task does not", () => {
    const { calls, store: st } = store();
    const s = itemActions(row(), line(sess('b', 'idle', { task: 'ct-9', task_status: 'open', task_priority: 'low' })), st, { snooze: () => {} });
    expect(s.map((i) => i.label)).toEqual(['Snooze…', 'Stash', 'Close', 'High priority']);
    s[3].onPress();
    expect(calls).toEqual([['updateTask', 'ct-9', { priority: 'high' }]]);
    expect(labels(row(), line(sess('b', 'idle', { task: 'ct-9', task_status: 'open', task_priority: 'high' })))).toEqual(['Snooze…', 'Stash', 'Close']);
    expect(labels(row(), line(sess('b', 'idle', { task: 'ct-9', task_status: 'done', task_priority: 'medium' })))).toEqual(['Snooze…', 'Stash', 'Close']);
    expect(labels(row(), line(sess('b', 'idle')))).toEqual(['Snooze…', 'Stash', 'Close']);
  });

  it("a teammate's priority's tasks and plans take no actions, and no done item does", () => {
    expect(labels(row({ mine: false }), line(task('ct-1', 'open')))).toEqual([]);
    expect(labels(row({ mine: false }), line(plan('pl-60')))).toEqual([]);
    expect(labels(row(), line(task('ct-3', 'done')))).toEqual([]);
    expect(labels(row(), line(plan('pl-61', { state: 'done', status: 'done' })))).toEqual([]);
    expect(labels(row(), line(sess('d', 'done', { state: 'done' })))).toEqual([]);
  });

  it("Clear finished picks the viewer's done and idle sessions, never working, dormant, stashed, asking or a teammate's, nor a task", () => {
    const items = [
      sess('idle', 'idle'), sess('fin', 'idle', { session_state: 'done' }), sess('work', 'working'), sess('dorm', 'idle', { session_state: 'dormant' }),
      sess('stash', 'idle', { session_state: 'stashed' }), sess('ask', 'needs_you'), sess('mate', 'idle', { mine: false }), task('ct-1', 'open'),
      sess('gone', 'done'),
    ];
    const m = model(row({ items }), ['conv-ask']);
    expect(finishedSessions(m).map((i) => i.short_id).sort()).toEqual(['fin', 'idle']);
    // A Completed entry clears only what it left open: a session on its critical path is not a leftover.
    const crit = sess('crit', 'idle', { task_priority: 'urgent', task_status: 'open' });
    expect(finishedSessions(leftoverModel(model(row({ items: [crit, sess('idle', 'idle')] })))).map((i) => i.short_id)).toEqual(['idle']);
  });

  it("Clear finished never lists the priority's own session, however finished it reads", () => {
    const m = model(row({ items: [sess('own', 'idle', { session_state: 'done' }), sess('idle', 'idle')], session_id: 'conv-own' }));
    expect(finishedSessions(m).map((i) => i.short_id)).toEqual(['idle']);
    expect(finishedSessions(leftoverModel(m)).map((i) => i.short_id)).toEqual(['idle']);
  });

  it("Clear finished… sits in the owner's menu with its count when there is one, and its confirm closes them all at once", () => {
    const { calls, store: st } = store();
    let asked = false;
    const clear = { count: 2, press: () => { asked = true; } };
    const items = priorityMenu(row(), [row()], recorder().writes, { ...noUi, clearFinished: clear }, NOW).items;
    const item = items.find((i) => i.label === 'Clear finished…')!;
    expect(item.detail).toBe('2 finished sessions');
    item.onPress();
    expect(asked).toBe(true);
    // Absent without one, on a stashed priority, and on a teammate's.
    expect(priorityMenu(row(), [row()], recorder().writes, noUi, NOW).items.map((i) => i.label)).not.toContain('Clear finished…');
    expect(priorityMenu(row(), [row()], recorder().writes, { ...noUi, clearFinished: { count: 0, press: () => {} } }, NOW).items.map((i) => i.label)).not.toContain('Clear finished…');
    expect(priorityMenu(row({ status: 'set_aside', rank: null }), [], recorder().writes, { ...noUi, clearFinished: clear }, NOW).items.map((i) => i.label)).not.toContain('Clear finished…');
    expect(priorityMenu(row({ mine: false }), [], recorder().writes, { ...noUi, clearFinished: clear }, NOW).items.map((i) => i.label)).not.toContain('Clear finished…');
    // A done priority (a Completed entry) offers it for its leftovers.
    expect(priorityMenu(row({ status: 'done', rank: null }), [], recorder().writes, { ...noUi, clearFinished: clear }, NOW).items.map((i) => i.label)).toContain('Clear finished…');

    const sessions = [line(sess('a', 'idle')), line(sess('b', 'idle', { title: '' }))];
    const alert = clearFinishedAlert(sessions, st);
    expect(alert.title).toBe('Close 2 finished sessions?');
    expect(alert.message).toBe('Session a\nUntitled session');
    expect(alert.buttons.map((b) => b.text)).toEqual(['Cancel', 'Close 2']);
    alert.buttons[1].onPress!();
    expect(calls).toEqual([['closeSessions', ['conv-a', 'conv-b']]]);
  });
});

describe('a priority its own session runs (design doc pl-1202, ct-110189)', () => {
  // pri-7's own session is conv-b (dormant on the server), filed among its items as it is on the server.
  const own = row({ session_run: true, session_id: 'conv-b', done_when: 'Every eval runs on prod code' });

  it("its owner's title opens the session's native screen; any other row's opens the priority's screen", () => {
    expect(priorityTitleRoute(model(own))).toBe('/session/conv-b');
    expect(priorityTitleRoute(model(row()))).toBe('/priority/pri-7');
    // A teammate's row a session runs: told no session, so its title opens the priority.
    expect(priorityTitleRoute(model(row({ mine: false, session_run: true, done_when: 'x' })))).toBe('/priority/pri-7');
  });

  it("opens the session the inbox's verdict names (a role's session riding its lead), never a web page", () => {
    const m = buildModels([own], undefined, (id) => (id === 'conv-b' ? { mark: 'needs_you', asks: true, target: 'conv-lead' } : undefined), lastDays(10, NOW))[0];
    expect(m.session).toEqual({ id: 'conv-b', mark: 'needs_you', href: '/conversation/conv-lead' });
    expect(prioritySessionRoute(m.session!)).toBe('/session/conv-lead');
    expect(priorityTitleRoute(m)).toBe('/session/conv-lead');
  });

  it('its own session is listed among the work only while it needs you; the rest of the work is unchanged', () => {
    const m = model(own);
    expect(m.open.map((i) => i.short_id)).toContain('b');
    expect(workModel(m).open.map((i) => i.short_id)).not.toContain('b');
    // Needs you: the same line and mark any session under a priority draws.
    const asks = model(own, ['conv-b']);
    expect(asks.session!.mark).toBe('needs_you');
    expect(workModel(asks).open.find((i) => i.short_id === 'b')).toMatchObject({ kind: 'session', state: 'needs_you' });
    const plain = model(row());
    expect(workModel(plain)).toBe(plain);
  });

  it("its ⋯ names Open page, since the title opens the session; an ordinary row's keeps Open", () => {
    const { writes } = recorder();
    expect(priorityMenu(own, [own], writes, noUi).items[0].label).toBe('Open page');
    expect(priorityMenu(row(), [row()], writes, noUi).items[0].label).toBe('Open');
  });
});
