// Needs you's stacked decisions (DecisionStackRow), drawn over host stand-ins
// for React Native. Proves: the line reads how many there are and the one to
// answer first, a tap opens the queue, and a lead-held run reads as such.
import { beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import type { QueueItem } from '@codecast/web/lib/decisionQueue';

const host = (name: string) => name;
mock.module('react-native', () => ({
  View: host('View'), Text: host('Text'), TouchableOpacity: host('TouchableOpacity'),
  StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1 },
}));
mock.module('expo-haptics', () => ({ selectionAsync: async () => {} }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const THEME = { text: '#111', textMuted: '#555', textMuted0: '#777', orange: '#cb4b16', borderLight: '#ccc' };
mock.module('@/constants/Theme', () => ({ Spacing: { lg: 16 }, CHROME_FONT_CAP: 1.2, useTheme: () => THEME, themedStyles: (build: (t: typeof THEME) => unknown) => build(THEME) }));
mock.module('@/components/marks', () => ({ SessionStatusMark: host('SessionStatusMark') }));
mock.module('@/components/decisions/QueueMeta', () => ({ askingSessionLine: () => 'Rebuild Changes' }));
mock.module('@/components/PriorityRankTag', () => ({ PriorityRankTag: host('PriorityRankTag') }));
// The store's current session rows, where a decision's asking session's priority link is read.
const sessions: Record<string, { priority_id?: string }> = {};
mock.module('@codecast/web/store/inboxStore', () => ({ useInboxStore: { getState: () => ({ sessions }) } }));

let TestRenderer: typeof import('react-test-renderer');
let DecisionStackRow: typeof import('./DecisionRow').DecisionStackRow;
let DecisionRow: typeof import('./DecisionRow').DecisionRow;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ DecisionStackRow, DecisionRow } = await import('./DecisionRow'));
});

const next = { key: 'd1', conversationId: 'a', question: 'Should we send 351 first cold emails?', source: 'decide', options: [], blocking: true, createdAt: 1 } as unknown as QueueItem;
const textOf = (n: import('react-test-renderer').ReactTestInstance): string => n.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');

function render(node: React.ReactElement) {
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(node); });
  return r;
}

describe('DecisionStackRow', () => {
  test('reads the count and the next question, and a tap opens the queue', () => {
    let opened = 0;
    const r = render(<DecisionStackRow count={52} next={next} onOpen={() => { opened++; }} />);
    const button = r.root.findByType('TouchableOpacity' as never);
    expect(textOf(button)).toContain('Should we send 351 first cold emails?');
    expect(textOf(button)).toContain('52 to decide');
    TestRenderer.act(() => { button.props.onPress(); });
    expect(opened).toBe(1);
  });

  test('a run a lead holds says so', () => {
    const r = render(<DecisionStackRow count={3} next={next} withLead onOpen={() => {}} />);
    expect(textOf(r.root.findByType('TouchableOpacity' as never))).toContain('3 with a lead');
  });
});

describe('DecisionRow', () => {
  const rank = { shortId: 'pri-9', rank: 2, title: 'Priorities for Union' } as any;
  const rankOf = (s: { priority_id?: string | null }) => (s.priority_id === 'p9' ? rank : null);

  test("the asking session leads with the rank of the viewer's priority it serves, read off its current row (web InboxDecisionQueue)", () => {
    sessions.a = { priority_id: 'p9' };
    const r = render(<DecisionRow item={next} now={2} onOpen={() => {}} rankOf={rankOf} />);
    expect(r.root.findByType('PriorityRankTag' as never).props.rank).toBe(rank);
    expect(textOf(r.root.findByType('TouchableOpacity' as never))).toContain('Rebuild Changes');
  });

  test('a session on no priority, or priorities off everywhere, shows no rank', () => {
    sessions.a = {};
    expect(render(<DecisionRow item={next} now={2} onOpen={() => {}} rankOf={rankOf} />).root.findAllByType('PriorityRankTag' as never)).toHaveLength(0);
    sessions.a = { priority_id: 'p9' };
    expect(render(<DecisionRow item={next} now={2} onOpen={() => {}} />).root.findAllByType('PriorityRankTag' as never)).toHaveLength(0);
  });
});
