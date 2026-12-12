// A priority's items on the phone (components/priorities/Items, and the
// Completed timeline that draws them), over host stand-ins for React Native
// and web's real model (lib/priorityList buildModels). Proves: done items
// fold under one "N done" line that opens and closes; the list draws the
// first five open items and "N more" to the priority's screen; a task a
// session stands for is that session's line, naming the task; a line's press
// opens the native session, task or plan screen; a session's ⋯ is there for
// its starter; a Completed entry's "N critical tasks" opens to those tasks
// alone, and one with none has no toggle.
import { beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import type { PriorityItem, PriorityRow } from '@codecast/shared/contracts/priorities';

const host = (name: string) => name;
const pushed: string[] = [];
const sheets: Array<{ title: string; labels: string[] }> = [];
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
  showActionSheet: (title: string, items: Array<{ label: string }>) => sheets.push({ title, labels: items.map((i) => i.label) }),
}));
mock.module('./PriorityParts', () => ({
  More: host('More'),
  writes: new Proxy({}, { get: () => () => {} }),
  priorityMenuSheet: () => ({ title: '', items: [] }),
}));
mock.module('./PrioritiesToolbar', () => ({ OwnerFace: host('OwnerFace'), WorkspaceMark: host('WorkspaceMark') }));
mock.module('@/lib/solColor', () => ({ solColor: () => '#859900', mixColor: (a: string) => a }));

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

const NOW = Date.now();
const HOUR = 3_600_000;
type Over = Record<string, unknown>;
const sess = (id: string, state: string, over: Over = {}) => ({
  kind: 'session', id: `conv-${id}`, short_id: id, title: `Session ${id}`, state, session_state: state, mine: true, started_by_viewer: true, last_active_at: NOW - HOUR, ...over,
}) as PriorityItem;
const task = (id: string, status: string, over: Over = {}) => ({
  kind: 'task', id: `task-${id}`, short_id: id, title: `Task ${id}`, status, priority: 'high', critical: true, by: 'pass',
  state: status === 'done' ? 'done' : 'unstarted', last_active_at: NOW - 2 * HOUR, ...over,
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
const lines = (root: Instance) => root.findAll((n) => typeof n.type === 'string' && /^priorities-item-(?!open|meta|menu)/.test(String(n.props.testID ?? ''))).map((n) => String(n.props.testID).slice('priorities-item-'.length));

describe('ItemList', () => {
  test('done items fold under one "N done" line that opens and closes in place', () => {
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

  test('the list draws the first five open items, then "N more" to the priority\'s screen', () => {
    pushed.length = 0;
    const items = [1, 2, 3, 4, 5, 6, 7].map((n) => task(`ct-${n}`, 'open', { last_active_at: NOW - n * HOUR }));
    const root = render(<ItemList model={modelOf(row(items))} now={NOW} own={own} limit={5} />);
    expect(lines(root)).toEqual(['ct-1', 'ct-2', 'ct-3', 'ct-4', 'ct-5']);
    const more = one(root, 'priorities-items-more-pri-1');
    expect(textOf(more)).toBe('2 more');
    TestRenderer.act(() => { more.props.onPress(); });
    expect(pushed).toEqual(['/priority/pri-1']);
  });

  test('a row the list read none of says its items are on its screen; an empty one says nothing is linked', () => {
    expect(textOf(one(render(<ItemList model={modelOf(row([], { items_cut: true }))} now={NOW} own={own} limit={5} />), 'priorities-items-more-pri-1'))).toBe('Its items are on its screen');
    expect(textOf(one(render(<ItemList model={modelOf(row([]))} now={NOW} own={own} limit={5} />), 'priorities-items-empty-pri-1'))).toBe('Nothing linked yet');
  });

  test('a task a session stands for is that session\'s line: its mark, the task\'s id, its state and age', () => {
    const root = render(<ItemList model={modelOf(row([sess('s9', 'working', { task: 'ct-9', task_status: 'in_progress', task_priority: 'high' }), task('ct-1', 'open')]))} now={NOW} own={own} />);
    expect(lines(root)).toEqual(['s9', 'ct-1']);
    expect(byId(root, 'priorities-item-ct-9')).toHaveLength(0);
    expect(textOf(one(root, 'priorities-item-meta-s9'))).toBe('ct-9  Working · 1h ago');
    expect(one(root, 'priorities-item-s9').findByType('SessionStatusMark' as any).props.status).toBe('working');
    expect(textOf(one(root, 'priorities-item-meta-ct-1'))).toBe('Critical  Open');
    expect(one(root, 'priorities-item-open-ct-1').props.accessibilityLabel).toBe('Task ct-1 · Critical · Open');
  });

  test('every line is one press that opens its native screen; a session\'s starter gets its ⋯', () => {
    pushed.length = 0;
    sheets.length = 0;
    const root = render(<ItemList model={modelOf(row([sess('w', 'working'), task('ct-1', 'open'), plan('pl-3')]))} now={NOW} own={own} />);
    for (const id of ['w', 'ct-1', 'pl-3']) TestRenderer.act(() => { one(root, `priorities-item-open-${id}`).props.onPress(); });
    expect(pushed).toEqual(['/session/conv-w', '/task/ct-1', '/plan/pl-3']);
    expect(textOf(one(root, 'priorities-item-meta-pl-3'))).toBe('2/5');
    // Only a session has a ⋯: Not this priority, and Move to… another.
    expect(byId(root, 'priorities-item-menu-ct-1')).toHaveLength(0);
    TestRenderer.act(() => { root.find((n) => n.props.testID === 'priorities-item-menu-w').props.onPress(); });
    expect(sheets).toEqual([{ title: 'Session w', labels: ['Not this priority', 'Move to…'] }]);
  });
});

describe('the Completed timeline', () => {
  const draw = (rows: PriorityRow[]) => {
    const t = timeline.completedTimeline(rows, filters.DEFAULT_FILTERS, [], undefined, NOW);
    const models = new Map(priorityList.buildModels(rows, undefined, () => undefined, []).map((m) => [m.row.short_id, m]));
    return render(<CompletedTimeline timeline={t} models={models} now={NOW} own={own} compact={false} faces={false} workspaces={false} workspaceNames={{}} />);
  };

  test('"N critical tasks" opens to those tasks alone, a session standing for one included', () => {
    const done = row([
      task('ct-1', 'done'), task('ct-2', 'done'), task('ct-5', 'open', { priority: 'low', critical: false }),
      sess('s', 'done', { task: 'ct-6', task_status: 'done', task_priority: 'urgent' }), sess('o', 'done'),
    ], { status: 'done', rank: null, done_at: NOW - HOUR, counts: { critical_done: 3, critical_total: 3 } });
    const root = draw([done]);
    const toggle = one(root, 'priorities-completed-critical-pri-1');
    expect(textOf(toggle)).toBe('3 critical tasks');
    expect(byId(root, 'priorities-completed-critical-list-pri-1')).toHaveLength(0);
    TestRenderer.act(() => { toggle.props.onPress(); });
    expect(lines(one(root, 'priorities-completed-critical-list-pri-1')).sort()).toEqual(['ct-1', 'ct-2', 's']);
  });

  test('a completed priority with no critical task has no toggle', () => {
    const root = draw([row([sess('o', 'done')], { status: 'done', rank: null, done_at: NOW - HOUR })]);
    expect(byId(root, 'priorities-completed-critical-pri-1')).toHaveLength(0);
  });
});
