// The inbox row's priority tag (PriorityRankTag), drawn over host stand-ins
// for React Native. Proves: a rank whose workspace carries a handicap, which
// a mod publishes, reads "#1 +3" as web's chip does, and its label says so;
// a rank with none reads "#1" alone.
import { beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('react-native', () => ({
  Pressable: host('Pressable'),
  StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1 },
}));
mock.module('expo-router', () => ({ router: { push: () => {} } }));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const THEME = { cyan: '#2aa198', textMuted: '#555', textMuted0: '#777', border: '#ccc' };
mock.module('@/constants/Theme', () => ({ useTheme: () => THEME, themedStyles: (build: (t: typeof THEME) => unknown) => build(THEME) }));
mock.module('@codecast/web/store/inboxStore', () => ({ useInboxStore: (sel: (s: unknown) => unknown) => sel({ teams: [], currentUser: { _id: 'me' } }) }));

let TestRenderer: typeof import('react-test-renderer');
let PriorityRankTag: typeof import('./PriorityRankTag').PriorityRankTag;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ PriorityRankTag } = await import('./PriorityRankTag'));
});

const textOf = (n: import('react-test-renderer').ReactTestInstance): string => n.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');

function render(node: React.ReactElement) {
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(node); });
  return r.root.findByType('Pressable' as never);
}

describe('PriorityRankTag', () => {
  const rank = { rank: 1, workspace: null, shortId: 'pri-1', title: 'Ship it', own: false };

  test("a handicapped rank reads its +N after the rank, and its label says it's for the hour", () => {
    const tag = render(<PriorityRankTag rank={{ ...rank, handicap: 3 }} />);
    expect(textOf(tag)).toBe('#1+3');
    expect(tag.findAll((n) => n.props.testID === 'priority-rank-handicap')).toHaveLength(1);
    expect(tag.props.accessibilityLabel).toBe('Your priority #1: Ship it, +3 for the hour');
  });

  test('a rank with no handicap reads as it always did', () => {
    const tag = render(<PriorityRankTag rank={rank} />);
    expect(textOf(tag)).toBe('#1');
    expect(tag.props.accessibilityLabel).toBe('Your priority #1: Ship it');
  });
});
