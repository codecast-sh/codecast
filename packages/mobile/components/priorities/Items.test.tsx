// A priority's items on the phone (components/priorities/Items, and the
// Completed timeline that draws them), over host stand-ins for React Native
// and web's real model (lib/priorityList buildModels). Proves: done items
// and low-priority tasks fold into one "N done, M low priority" line whose
// counts each open their own items in place, the low ones quiet, an open
// count drawn pressed and its items under a rule; the list draws every open
// item; a
// priority's screen folds nothing: open items, then quiet low-priority ones,
// then the done ones on the Completed timeline; a line says only its age (a
// plan its progress) on a one-line title; a task a session stands for is
// that session's line, with no task id; a session whose change ships says
// where it is; a line's press opens the native session, task or plan screen;
// a session's ⋯ is there for its starter; a session off the critical path
// is quiet; a Completed entry is one line ending in its days, with what it
// left open drawn quiet under it (none in compact).
import { beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import type { PriorityItem, PriorityRow } from '@codecast/shared/contracts/priorities';

const host = (name: string) => name;
const pushed: string[] = [];
const sheets: Array<{ title: string; labels: string[] }> = [];
const sheetItems: Array<Array<{ label: string; onPress: () => void }>> = [];
/** Every store action an item's ⋯ pressed (PriorityParts itemStore). */
const stored: Array<[string, ...unknown[]]> = [];
mock.module('react-native', () => ({
  View: host('View'), Text: host('Text'), Image: host('Image'), Pressable: host('Pressable'), TouchableOpacity: host('TouchableOpacity'),
  StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1 },
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios ?? o.default },
}));
mock.module('expo-router', () => ({ useRouter: () => ({ push: (route: string) => pushed.push(route) }) }));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const THEME = { text: '#111', textMuted: '#555', textDim: '#999', bg: '#fff', bgAlt: '#eee', yellow: '#b58900', violet: '#6c71c4', border: '#ccc', borderLight: '#ddd', green: '#859900' };
mock.module('@/constants/Theme', () => ({ CHROME_FONT_CAP: 1.2, useTheme: () => THEME, themedStyles: (build: (t: typeof THEME) => unknown) => build(THEME) }));
mock.module('@/constants/fonts', () => ({ codeFont: { fontFamily: 'mono' } }));
mock.module('@/components/marks', () => ({ SessionStatusMark: host('SessionStatusMark'), TaskStatusMark: host('TaskStatusMark') }));
mock.module('@/lib/popups', () => ({
  appAlert: () => {},
  appPickDate: () => {},
  showActionSheet: (title: string, items: Array<{ label: string; onPress: () => void }>) => { sheetItems.push(items); sheets.push({ title, labels: items.map((i) => i.label) }); },
}));
mock.module('./PriorityParts', () => ({
  More: host('More'),
  writes: new Proxy({}, { get: () => () => {} }),
  itemStore: new Proxy({}, { get: (_t, name: string) => (...args: unknown[]) => { stored.push([name, ...args]); } }),
  priorityMenuSheet: () => ({ title: '', items: [] }),
}));
mock.module('./PrioritiesToolbar', () => ({ OwnerFace: host('OwnerFace'), WorkspaceMark: host('WorkspaceMark') }));
mock.module('@/lib/solColor', () => ({ solColor: () => '#859900', mixColor: (a: string) => a }));
mock.module('@/components/inbox/ActivityLine', () => ({ ActivityLine: host('ActivityLine') }));
const shipping: Record<string, unknown> = {};
mock.module('@/lib/inboxActivity', () => ({ shippingOf: (_st: unknown, item: { id: string }) => shipping[item.id] ?? null }));

type Instance = import('react-test-renderer').ReactTestInstance;
let TestRenderer: typeof import('react-test-renderer');
let ItemList: typeof import('./Items').ItemList;
let CompletedTimeline: typeof import('./CompletedTimeline').CompletedTimeline;
let priorityList: typeof import('@codecast/web/lib/priorityList');
let timeline: typeof import('@codecast/web/lib/priorityTimeline');
let filters: typeof import('@codecast/web/lib/priorityFilters');

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ ItemList } = await import('./Items'));
  ({ CompletedTimeline } = await import('./CompletedTimeline'));
  priorityList = await import('@codecast/web/lib/priorityList');
  timeline = await import('@codecast/web/lib/priorityTimeline');
  filters = await import('@codecast/web/lib/priorityFilters');
});

// A fixed local noon: the timeline groups by local day, so a wall-clock NOW just after midnight split "today" in two.
const NOW = new Date(2026, 11, 10, 12).getTime();
const HOUR = 3_600_000;
type Over = Record<string, unknown>;
const sess = (id: string, state: string, over: Over = {}) => ({
  kind: 'session', id: `conv-${id}`, short_id: id, title: `Session ${id}`, state, session_state: state, mine: true, started_by_viewer: true, last_active_at: NOW - HOUR, ...over,
}) as PriorityItem;
const task = (id: string, status: string, over: Over = {}) => ({
  kind: 'task', id: `task-${id}`, short_id: id, title: `Task ${id}`, status, priority: 'high', critical: true, by: 'pass',
  state: status === 'done' ? 'done' : 'unstarted', last_active_at: NOW - 2 * HOUR, created_at: NOW - 3 * 24 * HOUR, ...over,
}) as PriorityItem;
const plan = (id: string) => ({ kind: 'plan', id: `plan-${id}`, short_id: id, title: `Plan ${id}`, status: 'active', done: 2, total: 5, by: 'pass', state: 'idle', last_active_at: NOW - 3 * HOUR }) as PriorityItem;
function row(items: PriorityItem[], over: Over = {}): PriorityRow {
  return {
    _id: 'p1', short_id: 'pri-1', title: 'Ship it', summary: '', status: 'active', rank: 1, person_pos: 1, ai_rank: 1, rank_source: 'person', status_set_by: 'pass', serves: null,
    items, counts: { critical_done: 0, critical_total: 0 }, workspace: 'team:a', user_id: 'me', owner: 'Jason', owner_image: null, mine: true,
    first_seen_at: NOW - 48 * HOUR, last_active_at: NOW, done_at: null, session_count: 0, session_count_more: false, sessions: [], correction_pending: false, ...over,
  } as PriorityRow;
}
const modelOf = (r: PriorityRow) => priorityList.buildModels([r], undefined, () => undefined, [])[0];
const own = () => [] as PriorityRow[];

function render(node: React.ReactElement) {
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(node); });
  return r.root;
}
const byId = (root: Instance, id: string) => root.findAll((n) => n.props.testID === id && typeof n.type === 'string');
const one = (root: Instance, id: string) => byId(root, id)[0]!;
const textOf = (n: Instance): string => n.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');
const low = (id: string, over: Over = {}) => task(id, 'open', { priority: 'low', critical: false, ...over });
const lines = (root: Instance) => root.findAll((n) => typeof n.type === 'string' && /^priorities-item-(?!open|meta|menu|title|shipping)/.test(String(n.props.testID ?? ''))).map((n) => String(n.props.testID).slice('priorities-item-'.length));

describe('ItemList', () => {
  test('done items fold into the fold line\'s "N done", which opens and closes in place', () => {
    const root = render(<ItemList model={modelOf(row([sess('w', 'working'), task('ct-1', 'done'), sess('d', 'done')]))} now={NOW} own={own} />);
    expect(lines(root)).toEqual(['w']);
    const fold = one(root, 'priorities-items-done-pri-1');
    expect(textOf(fold)).toBe('2 done');
    expect(fold.props.accessibilityState.expanded).toBe(false);
    TestRenderer.act(() => { fold.props.onPress(); });
    expect(one(root, 'priorities-items-done-pri-1').props.accessibilityState.expanded).toBe(true);
    expect(lines(root)).toEqual(['w', 'd', 'ct-1']);
    TestRenderer.act(() => { one(root, 'priorities-items-done-pri-1').props.onPress(); });
    expect(lines(root)).toEqual(['w']);
  });

  test('the list draws every open item: the critical path is never cut; every count carries its chevron, an open one pressed', () => {
    const items = [1, 2, 3, 4, 5, 6, 7].map((n) => task(`ct-${n}`, 'open', { last_active_at: NOW - n * HOUR }));
    const root = render(<ItemList model={modelOf(row([...items, task('ct-9', 'done'), low('ct-8')]))} now={NOW} own={own} />);
    expect(lines(root)).toEqual(['ct-1', 'ct-2', 'ct-3', 'ct-4', 'ct-5', 'ct-6', 'ct-7']);
    expect(byId(root, 'priorities-items-more-pri-1')).toHaveLength(0);
    expect(one(root, 'priorities-items-fold-pri-1').findAll((n) => n.type === 'Feather')).toHaveLength(2);
    const pressed = (key: string) => JSON.stringify(one(root, `priorities-items-${key}-pri-1`).props.style).includes('backgroundColor');
    expect([pressed('done'), pressed('low')]).toEqual([false, false]);
    TestRenderer.act(() => { one(root, 'priorities-items-low-pri-1').props.onPress(); });
    expect([pressed('done'), pressed('low')]).toEqual([false, true]);
    expect(JSON.stringify(one(root, 'priorities-items-low-list-pri-1').props.style)).not.toContain('borderLeftWidth');
    expect(one(root, 'priorities-items-done-pri-1').props.accessibilityLabel).toBe('1 done');
  });

  test('a row the list read none of says its items are on its screen; an empty one says nothing is linked', () => {
    expect(textOf(one(render(<ItemList model={modelOf(row([], { items_cut: true }))} now={NOW} own={own} />), 'priorities-items-more-pri-1'))).toBe('Its items are on its screen');
    expect(textOf(one(render(<ItemList model={modelOf(row([]))} now={NOW} own={own} />), 'priorities-items-empty-pri-1'))).toBe('Nothing linked yet');
    // A priority its session runs never says so: its session lines above stand for it.
    expect(render(<ItemList model={modelOf(row([], { session_run: true }))} now={NOW} own={own} />).findAll((n) => typeof n.type === 'string')).toEqual([]);
    // On the priority's own screen a cut row is still loading: it draws nothing, never a way to the screen it is on.
    expect(render(<ItemList model={modelOf(row([], { items_cut: true }))} now={NOW} own={own} page />).findAll((n) => typeof n.type === 'string')).toEqual([]);
  });

  test('a task a session stands for is that session\'s line: its mark and its age, no task id, no state word', () => {
    const root = render(<ItemList model={modelOf(row([sess('s9', 'working', { task: 'ct-9', task_status: 'in_progress', task_priority: 'high' }), task('ct-1', 'open')]))} now={NOW} own={own} />);
    expect(lines(root)).toEqual(['s9', 'ct-1']);
    expect(byId(root, 'priorities-item-ct-9')).toHaveLength(0);
    expect(textOf(one(root, 'priorities-item-meta-s9'))).toBe('1h');
    expect(one(root, 'priorities-item-s9').findByType('SessionStatusMark' as any).props.status).toBe('working');
    // A task says when it was made: no status, no "Critical". VoiceOver hears the status its disc draws.
    expect(textOf(one(root, 'priorities-item-meta-ct-1'))).toBe('3d');
    expect(one(root, 'priorities-item-open-ct-1').props.accessibilityLabel).toBe('Task ct-1 · Open · 3d');
    // Titles are whole: never cut to a line count, so a long one wraps.
    expect(one(root, 'priorities-item-title-s9').props.numberOfLines).toBeUndefined();
    expect(one(root, 'priorities-item-title-ct-1').props.numberOfLines).toBeUndefined();
    // A line with actions has its ⋯; one without (a task on a teammate's priority) holds its 44pt empty, so every age ends at one edge.
    expect(byId(root, 'priorities-item-menu-ct-1')).toHaveLength(1);
    expect(byId(root, 'priorities-item-menu-space-s9')).toHaveLength(0);
    const theirs = render(<ItemList model={modelOf(row([task('ct-1', 'open')], { mine: false }))} now={NOW} own={own} />);
    expect(byId(theirs, 'priorities-item-menu-space-ct-1')).toHaveLength(1);
    expect(byId(theirs, 'priorities-item-menu-ct-1')).toHaveLength(0);
  });

  test('a session whose change is shipping says where it is, with the inbox\'s Shipping line, and keeps its age', () => {
    const activity = { state: 'shipping', stage: 'review', failed: false, words: 'In review' };
    shipping['conv-sh'] = activity;
    try {
      const root = render(<ItemList model={modelOf(row([sess('sh', 'working', { task: 'ct-4' }), sess('w', 'working')]))} now={NOW} own={own} />);
      const line = one(root, 'priorities-item-shipping-sh');
      expect(line.findByType('ActivityLine' as any).props.activity).toEqual(activity);
      // Its age stays at the right of the title's first line; the shipping line sits under the title.
      expect(textOf(one(root, 'priorities-item-meta-sh'))).toBe('1h');
      expect(byId(root, 'priorities-item-shipping-w')).toHaveLength(0);
    } finally {
      delete shipping['conv-sh'];
    }
  });

  test('low-priority tasks fold beside the done ones: "2 done, 3 low priority", each count opening its own items', () => {
    const root = render(<ItemList model={modelOf(row([sess('w', 'working'), task('ct-1', 'open'), low('ct-5'), low('ct-6'), low('ct-7'), task('ct-2', 'done'), sess('d', 'done')]))} now={NOW} own={own} />);
    expect(lines(root)).toEqual(['w', 'ct-1']);
    expect(textOf(one(root, 'priorities-items-fold-pri-1'))).toBe('2 done3 low priority');
    const lowFold = one(root, 'priorities-items-low-pri-1');
    TestRenderer.act(() => { lowFold.props.onPress(); });
    expect(one(root, 'priorities-items-low-pri-1').props.accessibilityState.expanded).toBe(true);
    expect(one(root, 'priorities-items-done-pri-1').props.accessibilityState.expanded).toBe(false);
    expect(lines(one(root, 'priorities-items-low-list-pri-1'))).toEqual(['ct-5', 'ct-6', 'ct-7']);
    expect(byId(root, 'priorities-items-done-list-pri-1')).toHaveLength(0);
    // Quiet: the title dims, the disc keeps its strength.
    const title = one(root, 'priorities-item-title-ct-5');
    expect(title.props.style.flat().filter(Boolean)).toContainEqual({ color: THEME.textDim });
    expect(one(root, 'priorities-item-title-ct-1').props.style.flat().filter(Boolean)).not.toContainEqual({ color: THEME.textDim });
    expect(one(root, 'priorities-item-ct-5').findByType('TaskStatusMark' as any).props.status).toBe('open');
    TestRenderer.act(() => { one(root, 'priorities-items-done-pri-1').props.onPress(); });
    expect(lines(one(root, 'priorities-items-done-list-pri-1'))).toEqual(['d', 'ct-2']);
  });

  test('a session that needs you is never folded, whatever task it stands for', () => {
    const root = render(<ItemList model={modelOf(row([sess('n', 'needs_you', { task: 'ct-9', task_priority: 'low', task_status: 'open' }), low('ct-5')]))} now={NOW} own={own} />);
    expect(lines(root)).toEqual(['n']);
    expect(textOf(one(root, 'priorities-items-fold-pri-1'))).toBe('1 low priority');
  });

  test('a priority\'s screen folds nothing: open items, then quiet low-priority ones, then the done ones on the Completed timeline', () => {
    const items = [
      sess('w', 'working'), task('ct-1', 'open'), low('ct-5'),
      task('ct-2', 'done', { last_active_at: NOW - 2 * 60_000 }), sess('d', 'done', { last_active_at: NOW - 60_000 }),
      task('ct-3', 'done', { last_active_at: NOW - 3 * 24 * HOUR }), task('ct-4', 'dropped', { state: 'done', last_active_at: NOW - 3 * 24 * HOUR - 60_000 }),
    ];
    const root = render(<ItemList model={modelOf(row(items))} now={NOW} own={own} page />);
    expect(byId(root, 'priorities-items-fold-pri-1')).toHaveLength(0);
    expect(byId(root, 'priorities-items-more-pri-1')).toHaveLength(0);
    // Every group drawn, in order.
    expect(lines(root)).toEqual(['w', 'ct-1', 'ct-5', 'd', 'ct-2', 'ct-3', 'ct-4']);
    expect(lines(one(root, 'priorities-items-low-list-pri-1'))).toEqual(['ct-5']);
    expect(one(root, 'priorities-item-title-ct-5').props.style.flat().filter(Boolean)).toContainEqual({ color: THEME.textDim });
    // The timeline: its header with the last seven days' bars (the screen draws a day strip), a day per local day (newest first), a node per item, the newest haloed, a dropped one an ✕.
    const t = one(root, 'priorities-items-done-list-pri-1');
    expect(byId(t, 'priorities-items-timeline-pri-1-bars')).toHaveLength(1);
    const days = t.findAll((n) => typeof n.type === 'string' && String(n.props.testID ?? '').startsWith('priorities-items-day-'));
    expect(days).toHaveLength(2);
    expect(lines(days[0])).toEqual(['d', 'ct-2']);
    expect(lines(days[1])).toEqual(['ct-3', 'ct-4']);
    expect(byId(t, 'priorities-items-node-d-newest')).toHaveLength(1);
    expect(one(t, 'priorities-items-node-ct-4').findByType('Feather' as any).props.name).toBe('x');
    expect(one(t, 'priorities-items-node-ct-3').findByType('Feather' as any).props.name).toBe('check');
  });

  test('History draws the pushes: under the session that finished that day, else a "Shipped from" entry; a chip opens its deploy\'s screen', () => {
    pushed.length = 0;
    const ship = (key: string, session: string, at: number, targets: unknown[]) => ({ key, session: { id: `conv-${session}`, short_id: session, title: `Session ${session}` }, at, subject: `Change ${key}`, commits: 1, repository: 'acme/app', targets });
    const ships = [
      ship('a', 'd', NOW - 2 * 60_000, [{ target: 'web', state: 'live', deploy: { short_id: 'dp-7', at: NOW - 60_000 } }]),
      ship('b', 'x', NOW - 3 * 24 * HOUR, [{ target: 'cli', state: 'failed', deploy: { short_id: 'dp-8', at: NOW - 3 * 24 * HOUR } }]),
    ] as any;
    const root = render(<ItemList model={modelOf(row([sess('d', 'done', { last_active_at: NOW - 60_000 })]))} now={NOW} own={own} page ships={ships} shipsCut />);
    const days = one(root, 'priorities-items-done-list-pri-1').findAll((n) => typeof n.type === 'string' && String(n.props.testID ?? '').startsWith('priorities-items-day-'));
    expect(days).toHaveLength(2);
    expect(byId(days[0], 'priorities-ship-a')).toHaveLength(1);
    expect(byId(days[0], 'priorities-ship-entry-conv-x:' + timeline.dayKeyIn(NOW - 3 * 24 * HOUR))).toHaveLength(0);
    const entry = days[1].findAll((n) => typeof n.type === 'string' && String(n.props.testID ?? '').startsWith('priorities-ship-entry-'));
    expect(entry).toHaveLength(1);
    expect(textOf(one(entry[0], 'priorities-ship-session'))).toContain('Shipped from Session x');
    expect(textOf(one(entry[0], 'priorities-ship-chip-cli'))).toBe('cli failed');
    TestRenderer.act(() => one(days[0], 'priorities-ship-chip-web').props.onPress());
    expect(pushed).toEqual(['/deploy/dp-7']);
    expect(byId(root, 'priorities-ships-cut-pri-1')).toHaveLength(1);
  });

  test('every line is one press that opens its native screen; each open line\'s ⋯ holds its own actions, then a session\'s place', () => {
    pushed.length = 0;
    sheets.length = 0;
    sheetItems.length = 0;
    stored.length = 0;
    const root = render(<ItemList model={modelOf(row([sess('w', 'working'), task('ct-1', 'open'), plan('pl-3')]))} now={NOW} own={own} />);
    for (const id of ['w', 'ct-1', 'pl-3']) TestRenderer.act(() => { one(root, `priorities-item-open-${id}`).props.onPress(); });
    expect(pushed).toEqual(['/session/conv-w', '/task/ct-1', '/plan/pl-3']);
    expect(textOf(one(root, 'priorities-item-meta-pl-3'))).toBe('2/5');
    const press = (id: string) => TestRenderer.act(() => { one(root, `priorities-item-menu-${id}`).props.onPress(); });
    for (const id of ['w', 'ct-1', 'pl-3']) press(id);
    expect(sheets).toEqual([
      { title: 'Session w', labels: ['Snooze…', 'Close', 'Not this priority', 'Move to…'] },
      { title: 'Task ct-1', labels: ['Done', 'Drop', 'Low priority'] },
      { title: 'Plan pl-3', labels: ['Done', 'Drop'] },
    ]);
    // Snooze… opens the presets as a second sheet; a preset snoozes the session's conversation.
    sheetItems[0][0].onPress();
    expect(sheets[3].labels).toEqual(['1 day', '3 days', '1 week', '1 month', 'Pick date…']);
    sheetItems[3][0].onPress();
    sheetItems[1][0].onPress();
    expect(stored.map((c) => c.slice(0, 2))).toEqual([['snoozeSession', 'conv-w'], ['closeTask', 'ct-1']]);
  });
});

describe('the Completed timeline', () => {
  const draw = (rows: PriorityRow[], expanded = { completedOpen: false, recentOpen: false }) => {
    const t = timeline.completedTimeline(rows, filters.DEFAULT_FILTERS, [], undefined, NOW);
    const models = new Map(priorityList.buildModels(rows, undefined, () => undefined, []).map((m) => [m.row.short_id, m]));
    return render(<CompletedTimeline timeline={t} models={models} now={NOW} own={own} compact={false} expanded={expanded} faces={false} workspaces={false} workspaceNames={{}} />);
  };

  const done = () => row([
    task('ct-1', 'done'), task('ct-5', 'open', { priority: 'low', critical: false }),
    sess('s', 'done', { task: 'ct-6', task_status: 'done', task_priority: 'urgent' }), sess('o', 'idle'),
  ], { status: 'done', rank: null, done_at: NOW - HOUR, counts: { critical_done: 2, critical_total: 2 } });

  test('an entry is one line ending in its days, no Done pill; folded, then its chevron opens what it left open, quiet, and nothing done or critical', () => {
    const root = draw([done()]);
    const entry = timeline.completedTimeline([done()], filters.DEFAULT_FILTERS, [], undefined, NOW).weeks[0].entries[0];
    expect(textOf(one(root, 'priorities-completed-days-pri-1'))).toBe(timeline.durationLabel(entry.days));
    expect(byId(root, 'priorities-completed-done-pri-1')).toHaveLength(0);
    expect(byId(root, 'priorities-completed-leftovers-pri-1')).toHaveLength(0);
    TestRenderer.act(() => { one(root, 'priorities-completed-toggle-pri-1').props.onPress(); });
    const left = one(root, 'priorities-completed-leftovers-pri-1');
    expect(lines(left)).toEqual(['o', 'ct-5']);
    for (const id of ['o', 'ct-5']) expect(one(left, `priorities-item-title-${id}`).props.style.flat().filter(Boolean)).toContainEqual({ color: THEME.textDim });
  });

  test('with Expand recent history on, the last week\'s entry starts open (its chevron folds it) and an older one folded; Expand history opens both', () => {
    const old = { ...done(), short_id: 'pri-2', done_at: NOW - 10 * 24 * HOUR } as PriorityRow;
    const root = draw([done(), old], { completedOpen: false, recentOpen: true });
    expect(lines(one(root, 'priorities-completed-leftovers-pri-1'))).toEqual(['o', 'ct-5']);
    expect(byId(root, 'priorities-completed-leftovers-pri-2')).toHaveLength(0);
    TestRenderer.act(() => { one(root, 'priorities-completed-toggle-pri-1').props.onPress(); });
    expect(byId(root, 'priorities-completed-leftovers-pri-1')).toHaveLength(0);
    const all = draw([done(), old], { completedOpen: true, recentOpen: false });
    expect([byId(all, 'priorities-completed-leftovers-pri-1').length, byId(all, 'priorities-completed-leftovers-pri-2').length]).toEqual([1, 1]);
  });

  test('its header draws no bars: the list\'s rows draw no day strip', () => {
    const root = draw([row([sess('o', 'done')], { status: 'done', rank: null, done_at: NOW - HOUR })]);
    expect(byId(root, 'priorities-completed-bars')).toHaveLength(0);
  });

  test('one closed unfinished draws no Closed pill; compact draws the head alone, no chevron; one that left nothing open draws no chevron', () => {
    const closed = { ...done(), abandoned: true } as PriorityRow;
    const t = timeline.completedTimeline([closed], filters.DEFAULT_FILTERS, [], undefined, NOW);
    const models = new Map(priorityList.buildModels([closed], undefined, () => undefined, []).map((m) => [m.row.short_id, m]));
    const compact = render(<CompletedTimeline timeline={t} models={models} now={NOW} own={own} compact expanded={{ completedOpen: false, recentOpen: false }} faces={false} workspaces={false} workspaceNames={{}} />);
    expect(byId(compact, 'priorities-completed-closed-pri-1')).toHaveLength(0);
    expect(byId(compact, 'priorities-completed-toggle-pri-1')).toHaveLength(0);
    const finished = draw([row([task('ct-1', 'done')], { status: 'done', rank: null, done_at: NOW - HOUR })]);
    expect(byId(finished, 'priorities-completed-toggle-pri-1')).toHaveLength(0);
  });
});
