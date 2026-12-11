// The phone Priorities toolbar: one row, as web's. With nothing narrowing
// the list the Filter face reads "Filter"; with anything on it names the
// terms in web's order (lib/priorityFilters filterTerms) and its one × clears
// them all, Show included. No chip row, pill or edge fade is drawn; hiding a
// workspace lives in the Filter sheet. Search opens a field across the row
// and closes on submit or blur, its text staying on the Filter face. View
// options is a sheet holding one line per priority (its dot while on) and
// Collapse all while the list has headings. Group's words go before Sort's
// when the row runs short. The Filter sheet opens on Show: Done and Polish
// milestones, each with what it would add, whose presses write the view pref
// (show_done, show_polish); its Clear all clears the filters and turns Show
// off, and is offered while Show alone is on.
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('react-native', () => ({
  View: host('View'), Text: host('Text'), TextInput: host('TextInput'), Image: host('Image'), ScrollView: host('ScrollView'),
  TouchableOpacity: host('TouchableOpacity'), Pressable: host('Pressable'),
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios ?? o.default },
  useWindowDimensions: () => ({ width: 402, height: 874 }),
  StyleSheet: { create: <T,>(s: T) => s, flatten: (s: unknown) => s, hairlineWidth: 1, absoluteFillObject: {} },
}));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));
mock.module('react-native-svg', () => ({ default: host('Svg'), Path: host('Path') }));
mock.module('@/components/Themed', () => ({ Text: host('Text'), TextInput: host('TextInput') }));
const palette = new Proxy({}, { get: (_t, k) => `color:${String(k)}` });
mock.module('@/constants/Theme', () => ({ CHROME_FONT_CAP: 1.2, mixHex: (a: string) => `mix:${a}`, themedStyles: (build: (t: unknown, look: string) => unknown) => build(palette, 'classic'), useTheme: () => palette }));
type Item = { label: string; selected?: boolean; icon?: string; onPress: () => void };
const sheets: { title: string; items: Item[] }[] = [];
mock.module('@/lib/popups', () => ({
  showActionSheet: (title: string, items: Item[]) => sheets.push({ title, items }),
  usePopups: (select: (s: { queue: unknown[]; held: boolean }) => unknown) => select({ queue: [], held: false }),
  shownPopup: (s: { queue: unknown[] }) => s.queue[0],
}));
mock.module('@/components/BottomSheet', () => ({ BottomSheet: host('BottomSheet') }));
mock.module('@/components/marks', () => ({ SessionStatusMark: host('SessionStatusMark') }));

type Instance = import('react-test-renderer').ReactTestInstance;
let TestRenderer: typeof import('react-test-renderer');
let toolbar: typeof import('./PrioritiesToolbar');
let filtersLib: typeof import('@codecast/web/lib/priorityFilters');

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  toolbar = await import('./PrioritiesToolbar');
  filtersLib = await import('@codecast/web/lib/priorityFilters');
}, 120_000);
beforeEach(() => { sheets.length = 0; });

const A = 'team:alpha';
const B = 'team:beta';
const COUNTS = { listed: 0, total: 0, people: {}, workspaces: {}, statuses: {}, milestones: {}, critical: 0, plan: 0 } as any;
const ASHOT = { user_id: 'u-ashot', name: 'Ashot', image: null, mine: false };

type Opts = {
  workspaces?: string[]; hidden?: string[]; off?: string[]; text?: string; filters?: Record<string, unknown>;
  show?: { showDone: boolean; showPolish: boolean }; compact?: boolean; folds?: { allFolded: boolean; onToggle: () => void }; groupBy?: boolean;
};
function render({ workspaces = [A], hidden = [], off = [], text = '', filters = {}, show = { showDone: false, showPolish: false }, compact = false, folds, groupBy = false }: Opts = {}) {
  const patches: unknown[] = [];
  const viewPatches: unknown[] = [];
  const controls = { workspaces: workspaces.map((key) => ({ key, name: key.slice(5), count: 1 })), showChips: workspaces.length > 1, showGroupBy: groupBy, groupByOptions: ['workspace_person', 'workspace', 'none'], showSectionHeadings: workspaces.length > 1 } as any;
  const filtering = { filters: { ...filtersLib.DEFAULT_FILTERS, ...filters }, text, sort: 'rank', hidden, set: (p: unknown) => patches.push(p) } as any;
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => {
    r = TestRenderer.create(
      <toolbar.PrioritiesToolbar controls={controls} view={{ groupBy: 'workspace_person', compact, collapsed: [], ...show }} groupBy="workspace_person" onChange={(p) => viewPatches.push(p)} filtering={filtering} off={off} counts={COUNTS} showCounts={{ done: 5, polish: 2 }} people={[ASHOT]} folds={folds} />,
    );
  });
  return { root: r.root, patches, viewPatches };
}

const byTestID = (root: Instance, id: string) => root.findAll((n) => n.props.testID === id && typeof n.type === 'string');
const one = (root: Instance, id: string) => byTestID(root, id)[0]!;
const textOf = (n: Instance): string => n.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');
const press = (root: Instance, id: string) => TestRenderer.act(() => { one(root, id).props.onPress(); });

test('one row with nothing narrowing it: Filter, Group, Sort, Search and View options; no chips, pills or fades', () => {
  const { root } = render({ workspaces: [A, B], groupBy: true });
  expect(textOf(one(root, 'priorities-filter-face-text'))).toBe('Filter');
  expect(byTestID(root, 'priorities-clear-filter')).toHaveLength(0);
  for (const id of ['priorities-group-by', 'priorities-sort', 'priorities-search-open', 'priorities-view-options']) expect(byTestID(root, id)).toHaveLength(1);
  expect(root.findAll((n) => typeof n.type === 'string' && /priorities-(chip|pill|clear-all)/.test(String(n.props.testID ?? '')))).toEqual([]);
  // No Compact or Collapse all buttons in the row.
  expect(byTestID(root, 'priorities-compact')).toHaveLength(0);
  expect(byTestID(root, 'priorities-collapse-all')).toHaveLength(0);
});

test("the Filter face names every term in web's order, and its × clears them all, Show included", () => {
  const { root, patches, viewPatches } = render({
    workspaces: [A, B], hidden: [B], off: [B], text: ' eval ', filters: { people: ['u-ashot'], critical: true }, show: { showDone: true, showPolish: true },
  });
  expect(textOf(one(root, 'priorities-filter-face-text'))).toBe('‘eval’, Ashot, Open critical, Not beta, Done, Polish');
  expect(one(root, 'priorities-filter').props.accessibilityLabel).toBe('Filter: ‘eval’, Ashot, Open critical, Not beta, Done, Polish');
  press(root, 'priorities-clear-filter');
  expect(patches).toEqual([{ people: [], statuses: [], milestones: [], critical: false, plan: false, q: '', hidden: [] }]);
  expect(viewPatches).toEqual([{ show_done: false, show_polish: false }]);
});

test('a one-workspace page whose workspace is remembered as hidden is not narrowed', () => {
  const { root } = render({ workspaces: [A], hidden: [A], off: [] });
  expect(textOf(one(root, 'priorities-filter-face-text'))).toBe('Filter');
  expect(byTestID(root, 'priorities-clear-filter')).toHaveLength(0);
});

test('Search opens a field across the row; submit or blur closes it, and its text stays on the Filter face', () => {
  const { root, patches } = render({ groupBy: true });
  press(root, 'priorities-search-open');
  const field = one(root, 'priorities-search');
  expect(field.props.autoFocus).toBe(true);
  // The faces give the row to the field while it is open.
  for (const id of ['priorities-filter', 'priorities-group-by', 'priorities-sort', 'priorities-view-options']) expect(byTestID(root, id)).toHaveLength(0);
  TestRenderer.act(() => { field.props.onChangeText('ev'); });
  expect(patches).toEqual([{ q: 'ev' }]);
  TestRenderer.act(() => { field.props.onSubmitEditing(); });
  expect(byTestID(root, 'priorities-search')).toHaveLength(0);
  press(root, 'priorities-search-open');
  TestRenderer.act(() => { one(root, 'priorities-search').props.onBlur(); });
  expect(byTestID(root, 'priorities-filter')).toHaveLength(1);
  // The text is the screen's: drawn with it, the closed face names it.
  expect(textOf(one(render({ text: 'ev' }).root, 'priorities-filter-face-text'))).toBe('‘ev’');
});

test("the search field's × clears the text and closes it", () => {
  const { root, patches } = render({ text: 'ev' });
  press(root, 'priorities-search-open');
  press(root, 'priorities-search-clear');
  expect(patches).toEqual([{ q: '' }]);
  expect(byTestID(root, 'priorities-search')).toHaveLength(0);
});

test('View options: one line per priority (its dot while on), and Collapse all only with headings', () => {
  let toggled = 0;
  const off = render({ folds: { allFolded: false, onToggle: () => toggled++ } });
  expect(byTestID(off.root, 'priorities-view-options-dot')).toHaveLength(0);
  press(off.root, 'priorities-view-options');
  expect(sheets.at(-1)!.title).toBe('View options');
  expect(sheets.at(-1)!.items.map((i) => [i.label, !!i.selected])).toEqual([['One line per priority', false], ['Collapse all', false]]);
  sheets.at(-1)!.items[0]!.onPress();
  expect(off.viewPatches).toEqual([{ compact: true }]);
  sheets.at(-1)!.items[1]!.onPress();
  expect(toggled).toBe(1);

  const on = render({ compact: true, folds: { allFolded: true, onToggle: () => {} } });
  expect(byTestID(on.root, 'priorities-view-options-dot')).toHaveLength(1);
  press(on.root, 'priorities-view-options');
  expect(sheets.at(-1)!.items.map((i) => [i.label, !!i.selected])).toEqual([['One line per priority', true], ['Expand all', false]]);
  sheets.at(-1)!.items[0]!.onPress();
  expect(on.viewPatches).toEqual([{ compact: false }]);

  const flat = render();
  press(flat.root, 'priorities-view-options');
  expect(sheets.at(-1)!.items.map((i) => i.label)).toEqual(['One line per priority']);
});

test('Group and Sort faces show the short name and open their picker sheets', () => {
  const { root } = render({ groupBy: true });
  expect(textOf(one(root, 'priorities-group-by-words'))).toBe('Workspace, person');
  expect(textOf(one(root, 'priorities-sort-words'))).toBe('Rank');
  press(root, 'priorities-group-by');
  press(root, 'priorities-sort');
  expect(sheets.map((s) => s.title)).toEqual(['Group by', 'Sort']);
});

test("when the row runs short, Group's words go first, then Sort's; icons and chevrons stay", () => {
  const { root } = render({ groupBy: true });
  const layout = (n: Instance, width: number) => TestRenderer.act(() => { n.props.onLayout({ nativeEvent: { layout: { width, height: 20, x: 0, y: 0 } } }); });
  const bar = root.find((n) => n.type === 'View' && typeof n.props.onLayout === 'function');
  const [filter, group, sort] = root.findAll((n) => n.type === 'Text' && typeof n.props.onLayout === 'function');
  layout(filter!, 47); layout(group!, 133); layout(sort!, 31);
  layout(bar, 600);
  expect(byTestID(root, 'priorities-group-by-words')).toHaveLength(1);
  layout(bar, 370);
  expect(byTestID(root, 'priorities-group-by-words')).toHaveLength(0);
  expect(byTestID(root, 'priorities-sort-words')).toHaveLength(1);
  layout(bar, 240);
  expect(byTestID(root, 'priorities-sort-words')).toHaveLength(0);
  expect(one(root, 'priorities-group-by').findAll((n) => n.type === 'Feather').map((n) => n.props.name)).toEqual(['layers', 'chevron-down']);
});

function openSheet(root: Instance) {
  press(root, 'priorities-filter');
  return one(root, 'priorities-filter-sheet');
}

test("the Filter sheet opens on Show: Done and Polish milestones, off, each with what it would add; a press writes the view pref", () => {
  const { root, patches, viewPatches } = render();
  const sheet = openSheet(root);
  const options = sheet.findAll((n) => typeof n.type === 'string' && String(n.props.testID ?? '').startsWith('priorities-filter-option-'));
  expect(options.slice(0, 2).map((o) => [o.props.testID, o.props.accessibilityLabel, o.props.accessibilityState.checked])).toEqual([
    ['priorities-filter-option-show:done', 'Done milestones, 5', false],
    ['priorities-filter-option-show:polish', 'Polish milestones, 2', false],
  ]);
  expect(textOf(sheet).startsWith('SHOW')).toBe(true);
  TestRenderer.act(() => { options[0]!.props.onPress(); options[1]!.props.onPress(); });
  expect(viewPatches).toEqual([{ show_done: true }, { show_polish: true }]);
  expect(patches).toEqual([]);
  // Nothing narrows and nothing shows: no Clear all.
  expect(byTestID(root, 'priorities-filter-clear-all')).toHaveLength(0);
});

test('the Filter sheet lists Workspace only while the page holds several', () => {
  expect(byTestID(openSheet(render({ workspaces: [A, B] }).root), `priorities-filter-option-ws:${B}`)).toHaveLength(1);
  expect(byTestID(openSheet(render({ workspaces: [A] }).root), `priorities-filter-option-ws:${A}`)).toHaveLength(0);
});

test('with Show on, the rows are checked, the face names them, and Clear all clears the filters and turns Show off', () => {
  const { root, patches, viewPatches } = render({ show: { showDone: true, showPolish: true } });
  expect(textOf(one(root, 'priorities-filter-face-text'))).toBe('Done, Polish');
  openSheet(root);
  expect(one(root, 'priorities-filter-option-show:done').props.accessibilityState.checked).toBe(true);
  press(root, 'priorities-filter-option-show:done');
  expect(viewPatches).toEqual([{ show_done: false }]);
  press(root, 'priorities-filter-clear-all');
  expect(patches).toEqual([{ people: [], statuses: [], milestones: [], critical: false, plan: false, q: '', hidden: [] }]);
  expect(viewPatches).toEqual([{ show_done: false }, { show_done: false, show_polish: false }]);
});
