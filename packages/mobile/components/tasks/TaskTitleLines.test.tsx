// What a task screen says under its title: the issue it mirrors, in its
// tracker's logo, the priority line and the tracker's own fields. A task of
// codecast's own has no issue and no such fields.
import { beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('react-native', () => ({
  View: host('View'), Pressable: host('Pressable'), TouchableOpacity: host('TouchableOpacity'), Text: host('Text'),
  StyleSheet: { create: <T,>(s: T) => s, flatten: (s: unknown) => s, hairlineWidth: 1 },
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios ?? o.default },
}));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));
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
let usePopups: typeof import('@/lib/popups').usePopups;
let TaskTitleLines: typeof import('./TaskTitleLines').TaskTitleLines;
let CommentNotSent: typeof import('./TaskRestrictedMarks').CommentNotSent;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ TaskTitleLines } = await import('./TaskTitleLines'));
  ({ CommentNotSent } = await import('./TaskRestrictedMarks'));
  ({ usePopups } = await import('@/lib/popups'));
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

  test('a restricted task shows a quiet lock that says so on a press, an unrestricted one none', () => {
    const presses = (root: import('react-test-renderer').ReactTestInstance, testID: string) => root.findAll((n) => n.type === ('Pressable' as never) && n.props.testID === testID);
    const [lock] = presses(draw({ short_id: 'ct-3', external: { provider: 'jira', identifier: 'PAY-1', url: 'https://x.test/browse/PAY-1', restricted: true } }), 'task-restricted');
    expect(lock.props.accessibilityLabel).toContain('Edits stay in Codecast');
    // A touch target of 44 pt around the 12 pt icon, whose reach to the left ends before the issue link 12 pt away.
    const slop = lock.props.hitSlop;
    expect([slop.left + 12 + slop.right, slop.top + 12 + slop.bottom]).toEqual([44, 44]);
    expect(slop.left).toBeLessThan(12);
    usePopups.setState({ queue: [] });
    TestRenderer.act(() => lock.props.onPress());
    expect(usePopups.getState().queue).toMatchObject([{ kind: 'alert', title: 'Edits stay in Codecast', message: 'Restricted in Jira' }]);
    expect(presses(draw({ short_id: 'ct-4', external: { provider: 'jira', identifier: 'PAY-2', url: 'https://x.test/browse/PAY-2' } }), 'task-restricted')).toEqual([]);
  });

  test('a comment that was not sent shows a quiet mark with the reason on a press, and a sent one none', () => {
    const mark = (external: unknown) => {
      let r!: import('react-test-renderer').ReactTestRenderer;
      TestRenderer.act(() => { r = TestRenderer.create(<CommentNotSent external={external as never} />); });
      return r.root.findAll((n) => n.type === ('Pressable' as never) && n.props.testID === 'comment-not-sent');
    };
    const [one] = mark({ provider: 'jira', not_sent: true, not_sent_why: 'failed' });
    expect(one.props.hitSlop).toBe(16);
    usePopups.setState({ queue: [] });
    TestRenderer.act(() => one.props.onPress());
    expect(usePopups.getState().queue).toMatchObject([{ kind: 'alert', title: 'Not sent to Jira', message: 'Jira did not accept it' }]);
    expect(mark({ provider: 'jira', ours: true })).toEqual([]);
  });
});
