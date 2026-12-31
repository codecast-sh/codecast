// What a task screen says under its title: the issue it mirrors, in its
// tracker's logo, the priority line and the tracker's own fields. A task of
// codecast's own has no issue and no such fields.
import { beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('react-native', () => ({
  View: host('View'), TouchableOpacity: host('TouchableOpacity'), Text: host('Text'),
  StyleSheet: { create: <T,>(s: T) => s, flatten: (s: unknown) => s, hairlineWidth: 1 },
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios ?? o.default },
}));
mock.module('react-native-svg', () => ({ default: host('Svg'), Path: host('Path') }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const THEME = new Proxy({}, { get: () => '#777' }) as Record<string, string>;
mock.module('@/constants/Theme', () => ({ Theme: THEME, Spacing: { xs: 4 }, useTheme: () => THEME }));
mock.module('@/components/marks', () => ({ WebIcon: host('WebIcon'), useWebColor: (c: string) => c }));
mock.module('@/lib/links', () => ({ openLink: async () => {} }));
mock.module('@/components/CodeText', () => ({ useLinkLongPress: () => () => {} }));
mock.module('./TaskPriorityLine', () => ({ TaskPriorityLine: host('PriorityLine') }));
mock.module('./TrackerFieldRows', () => ({ TrackerFieldRows: host('FieldRows') }));

let TestRenderer: typeof import('react-test-renderer');
let TaskTitleLines: typeof import('./TaskTitleLines').TaskTitleLines;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ TaskTitleLines } = await import('./TaskTitleLines'));
}, 120_000);

function draw(task: unknown) {
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(<TaskTitleLines task={task as never} />); });
  return r.root;
}

describe('TaskTitleLines', () => {
  test('a synced task shows its issue, above the priority line, opening in its tracker, then its fields', () => {
    const root = draw({ short_id: 'ct-1', external: { provider: 'linear', identifier: 'ENG-42', url: 'https://linear.app/a/issue/ENG-42' } });
    const link = root.findByProps({ testID: 'issue-link-linear' });
    expect(link.props.accessibilityLabel).toBe('Linear: ENG-42');
    expect(link.props.style.minHeight).toBeGreaterThanOrEqual(44);
    const order = root.findAll((n) => n.props.testID === 'issue-link-linear' || ['PriorityLine', 'FieldRows'].includes(n.type as never)).map((n) => String(n.props.testID ?? n.type));
    expect(order).toEqual(['issue-link-linear', 'PriorityLine', 'FieldRows']);
  });

  test("a codecast task of its own shows none", () => {
    const root = draw({ short_id: 'ct-2' });
    expect(root.findAll((n) => typeof n.props.testID === 'string' && n.props.testID.startsWith('issue-link'))).toEqual([]);
    expect(root.findAllByType('PriorityLine' as never).length).toBe(1);
    expect(root.findAllByType('FieldRows' as never)).toEqual([]);
  });
});
