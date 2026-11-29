// The phone Priorities toolbar's chip row: a workspace chip turned off
// narrows the list, so it reads as off without colour (dashed, struck through,
// eye-off) and carries an × as a filter pill does; pressing it shows the
// workspace. A one-workspace page whose workspace is remembered as hidden
// hides nothing (web lib/priorityFilters effectiveHidden), so it is not
// narrowed and offers no Clear all.
import { beforeAll, expect, mock, test } from 'bun:test';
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
mock.module('@expo/vector-icons/MaterialCommunityIcons', () => ({ default: host('MaterialCommunityIcons') }));
mock.module('react-native-svg', () => ({ default: host('Svg'), Defs: host('Defs'), LinearGradient: host('LinearGradient'), Rect: host('Rect'), Stop: host('Stop') }));
mock.module('@/components/Themed', () => ({ Text: host('Text'), TextInput: host('TextInput') }));
const palette = new Proxy({}, { get: (_t, k) => `color:${String(k)}` });
mock.module('@/constants/Theme', () => ({ CHROME_FONT_CAP: 1.2, themedStyles: (build: (t: unknown, look: string) => unknown) => build(palette, 'classic'), useTheme: () => palette }));
mock.module('@/lib/popups', () => ({ showActionSheet: () => {} }));
mock.module('@/components/BottomSheet', () => ({ BottomSheet: host('BottomSheet') }));
mock.module('@/components/marks', () => ({ SessionStatusMark: host('SessionStatusMark') }));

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

const A = 'team:alpha';
const B = 'team:beta';
const COUNTS = { listed: 0, total: 0, people: {}, workspaces: {}, statuses: {}, milestones: {}, critical: 0, plan: 0 } as any;

function render(workspaces: string[], hidden: string[], off: string[]) {
  const patches: unknown[] = [];
  const controls = { workspaces: workspaces.map((key) => ({ key, name: key.slice(5), count: 1 })), showChips: workspaces.length > 1, showGroupBy: false, groupByOptions: [], showSectionHeadings: workspaces.length > 1 } as any;
  const filtering = { filters: filtersLib.DEFAULT_FILTERS, text: '', sort: 'rank', hidden, set: (p: unknown) => patches.push(p) } as any;
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => {
    r = TestRenderer.create(
      <toolbar.PrioritiesToolbar controls={controls} view={{ groupBy: 'workspace_person', compact: false } as any} groupBy="workspace_person" onChange={() => {}} filtering={filtering} off={off} counts={COUNTS} people={[]} />,
    );
  });
  return { root: r.root, patches };
}

const byTestID = (root: import('react-test-renderer').ReactTestInstance, id: string) => root.findAll((n) => n.props.testID === id && typeof n.type === 'string');
const flat = (style: unknown): Record<string, unknown> => (Array.isArray(style) ? Object.assign({}, ...style.map(flat)) : (style as Record<string, unknown>) || {});

test('a workspace chip turned off is dashed, struck through and carries an ×; pressing it shows the workspace', () => {
  const { root, patches } = render([A, B], [B], [B]);
  const off = byTestID(root, `priorities-chip-${B}`)[0]!;
  const on = byTestID(root, `priorities-chip-${A}`)[0]!;
  expect(byTestID(off, `priorities-chip-x-${B}`)).toHaveLength(1);
  expect(byTestID(on, `priorities-chip-x-${A}`)).toHaveLength(0);
  const box = off.findByType('View' as any);
  expect(flat(box.props.style)).toMatchObject({ borderStyle: 'dashed' });
  expect(flat(off.findAll((n) => n.type === 'Text')[0]!.props.style)).toMatchObject({ textDecorationLine: 'line-through' });
  expect(off.findAll((n) => n.type === 'Feather' && n.props.name === 'eye-off')).toHaveLength(1);
  TestRenderer.act(() => { off.props.onPress(); });
  expect(patches).toEqual([{ hidden: [] }]);
  // Narrowed by the hidden workspace: Clear all is offered.
  expect(byTestID(root, 'priorities-clear-all')).toHaveLength(1);
});

test('a one-workspace page whose workspace is remembered as hidden is not narrowed', () => {
  const { root } = render([A], [A], []);
  expect(byTestID(root, 'priorities-clear-all')).toHaveLength(0);
  expect(byTestID(root, 'priorities-chips')).toHaveLength(0);
});
