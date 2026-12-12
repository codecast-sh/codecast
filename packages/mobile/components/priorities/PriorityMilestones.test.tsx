// A phone list row's milestones (PriorityParts Milestones), drawn over host
// stand-ins for React Native. Proves: with Show off the row draws its open
// critical milestones alone, with no DONE or POLISH heads; Show on draws
// polish and done milestones inline in web lib/priorityNav listedMilestones'
// order; the priority's own screen (`expand`) still draws every milestone.
import { beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import type { PriorityRow } from '@codecast/shared/contracts/priorities';

const host = (name: string) => name;
mock.module('react-native', () => ({
  View: host('View'), Text: host('Text'), Image: host('Image'), Pressable: host('Pressable'), TouchableOpacity: host('TouchableOpacity'),
  StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1 },
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios ?? o.default },
}));
mock.module('expo-router', () => ({ useRouter: () => ({ push: () => {} }) }));
mock.module('expo-haptics', () => ({ notificationAsync: () => {}, NotificationFeedbackType: {} }));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const palette = new Proxy({}, { get: (_t, k) => `color:${String(k)}` });
mock.module('@/constants/Theme', () => ({ CHROME_FONT_CAP: 1.2, useTheme: () => palette, themedStyles: (build: (t: unknown) => unknown) => build(palette) }));
mock.module('@/constants/fonts', () => ({ codeFont: 'mono' }));
mock.module('@/components/marks', () => ({ SessionStatusMark: host('SessionStatusMark'), TaskStatusMark: host('TaskStatusMark') }));
mock.module('@/components/priorities/MilestoneMark', () => ({ MilestoneMark: host('MilestoneMark'), usePriorityActs: () => ({ openSession: () => {}, start: () => {} }) }));
mock.module('@/lib/popups', () => ({ appAlert: () => {}, appPrompt: () => {}, showActionSheet: () => {} }));
mock.module('@/lib/clipboard', () => ({ copyToClipboard: async () => {} }));

let TestRenderer: typeof import('react-test-renderer');
let Milestones: typeof import('./PriorityParts').Milestones;
let buildModels: typeof import('@codecast/web/lib/priorityList').buildModels;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ Milestones } = await import('./PriorityParts'));
  ({ buildModels } = await import('@codecast/web/lib/priorityList'));
}, 120_000);

const step = (key: string, over: Record<string, unknown> = {}) => ({ key, title: `Step ${key}`, tier: 'critical' as const, tier_set_by: 'pass' as const, refs: [], done: false, ...over });
const ROW = {
  _id: 'p1', short_id: 'pri-1', title: 'Ship it', summary: '', status: 'active', rank: 1, person_pos: null, ai_rank: null, rank_source: 'ai',
  status_set_by: 'pass', serves: null, counts: { critical_done: 1, critical_total: 3 }, workspace: 'team:a', user_id: 'me', owner: 'Jason Benn',
  owner_image: null, mine: true, first_seen_at: 0, last_active_at: 0, done_at: null, session_count: 0, session_count_more: false, sessions: [],
  correction_pending: false,
  steps: [step('d1', { done: true }), step('c1'), step('c2'), step('pd', { tier: 'polish', done: true }), step('po', { tier: 'polish' })],
} as unknown as PriorityRow;
const NO_LOOKUPS = { branchOf: () => null, prState: () => undefined, deploysOf: () => [] };

function drawn(show?: { done: boolean; polish: boolean }, expand = false): { lines: string[]; root: import('react-test-renderer').ReactTestInstance } {
  const model = buildModels([ROW], undefined, () => undefined, [])[0];
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(<Milestones model={model} now={0} lookups={NO_LOOKUPS} own={() => []} show={show} expand={expand} />); });
  const lines = r.root.findAll((n) => typeof n.type === 'string' && String(n.props.testID ?? '').startsWith('priorities-milestone-pri-1-')).map((n) => String(n.props.testID).slice('priorities-milestone-pri-1-'.length));
  return { lines, root: r.root };
}

describe("a list row's milestones on the phone", () => {
  test('Show off: the open critical ones alone, and no DONE or POLISH heads', () => {
    const { lines, root } = drawn();
    expect(lines).toEqual(['c1', 'c2']);
    expect(root.findAll((n) => String(n.props.testID ?? '').startsWith('priorities-section-'))).toHaveLength(0);
    expect(drawn({ done: false, polish: false }).lines).toEqual(['c1', 'c2']);
  });

  test('Show on: polish (open, then done) and the done critical ones inline, in listedMilestones order', () => {
    expect(drawn({ done: false, polish: true }).lines).toEqual(['c1', 'c2', 'po', 'pd']);
    expect(drawn({ done: true, polish: false }).lines).toEqual(['c1', 'c2', 'd1']);
    expect(drawn({ done: true, polish: true }).lines).toEqual(['c1', 'c2', 'po', 'pd', 'd1']);
  });

  test("the priority's own screen draws every milestone whatever Show says", () => {
    expect(drawn(undefined, true).lines.sort()).toEqual(['c1', 'c2', 'd1', 'pd', 'po']);
  });
});
