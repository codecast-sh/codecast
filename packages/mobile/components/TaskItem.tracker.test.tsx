// A task row on the phone names its tracker only when the list mixes trackers
// (the screen passes `trackerMark`), codecast's own tasks included, and the
// mark carries the tracker's name for a screen reader. Drawn over host
// stand-ins for React Native.
import { beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('react-native', () => ({
  View: host('View'), TouchableOpacity: host('TouchableOpacity'), Text: host('Text'),
  StyleSheet: { create: <T,>(s: T) => s, flatten: (s: unknown) => s, hairlineWidth: 1 },
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios ?? o.default },
}));
mock.module('react-native-svg', () => ({ default: host('Svg'), Path: host('Path') }));
mock.module('@expo/vector-icons/FontAwesome', () => ({ default: host('FontAwesome') }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const THEME = new Proxy({}, { get: () => '#777' }) as Record<string, string>;
mock.module('@/constants/Theme', () => ({
  Theme: THEME, Spacing: { lg: 16, sm: 8, md: 12 }, useTheme: () => THEME, themedStyles: (build: (t: unknown, look: string) => unknown) => build(THEME, 'classic'),
}));
mock.module('@/constants/fonts', () => ({ codeFont: {} }));
mock.module('@/lib/perfProbe', () => ({ PERF_PROBE: false, probeRender: () => {} }));
mock.module('@/lib/popups', () => ({ showActionSheet: () => {} }));
mock.module('./SessionItem', () => ({ formatRelativeTime: () => '1h' }));
mock.module('@/components/marks', () => ({
  PriorityMark: host('PriorityMark'), TaskStatusMark: host('TaskStatusMark'), ROW_MARK: 16,
  WebIcon: host('WebIcon'), useWebColor: () => '#123456', webLook: <T,>(t: T) => t,
}));

let TestRenderer: typeof import('react-test-renderer');
let TaskItemRow: typeof import('./TaskItem').TaskItemRow;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ TaskItemRow } = await import('./TaskItem'));
}, 120_000);

const task = (external?: { provider: string }) => ({
  _id: 't1', short_id: 'T-1', title: 'Fix it', status: 'open', priority: 'medium', updated_at: 1, labels: [], external,
}) as never;

function marks(props: { external?: { provider: string }; trackerMark?: boolean }) {
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(<TaskItemRow task={task(props.external)} onPress={() => {}} trackerMark={props.trackerMark} />); });
  return r.root.findAll((n) => typeof n.props.testID === 'string' && n.props.testID.startsWith('tracker-mark-') && typeof n.type === 'string');
}

describe('a task row', () => {
  test('names its tracker when the list mixes trackers, with the name for a screen reader', () => {
    const gh = marks({ external: { provider: 'github' }, trackerMark: true });
    expect(gh.map((n) => [n.props.testID, n.props.accessibilityLabel])).toEqual([['tracker-mark-github', 'GitHub']]);
  });

  test("names codecast's own task too", () => {
    const own = marks({ trackerMark: true });
    expect(own.map((n) => [n.props.testID, n.props.accessibilityLabel])).toEqual([['tracker-mark-codecast', 'codecast']]);
  });

  test('draws no mark when the list is one tracker, grouped by tracker, or unset', () => {
    expect(marks({ external: { provider: 'linear' }, trackerMark: false })).toEqual([]);
    expect(marks({ external: { provider: 'linear' } })).toEqual([]);
    expect(marks({})).toEqual([]);
  });

  test('a provider this build has not met gets a mark named by its id', () => {
    expect(marks({ external: { provider: 'mystery' }, trackerMark: true }).map((n) => n.props.accessibilityLabel)).toEqual(['mystery']);
  });
});

test('beside its written name the mark says nothing to a screen reader', async () => {
  const { TrackerMark } = await import('./tasks/TrackerMark');
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(<TrackerMark id="github" silent />); });
  const mark = r.root.find((n) => n.props.testID === 'tracker-mark-github' && typeof n.type === 'string');
  expect([mark.props.accessibilityLabel, mark.props.accessibilityElementsHidden, mark.props.importantForAccessibility]).toEqual([undefined, true, 'no-hide-descendants']);
});
