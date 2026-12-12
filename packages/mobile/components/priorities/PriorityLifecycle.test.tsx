// A priority's lifecycle on the phone, drawn over host stand-ins for React
// Native: the Sleeping and Stashed folds (PriorityFold) with the sessions'
// dormant and stashed marks, the Completed timeline's ✕ and Closed for a
// priority closed unfinished (a hidden one is not drawn), its ⋯'s Restore
// and Hide, and Brainstorm on a priority or a milestone opening the phone's
// new-session composer prefilled with web's prompt.
import { beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import type { PriorityRow } from '@codecast/shared/contracts/priorities';
import type { SheetItem } from '@/lib/popups';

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
const palette = new Proxy({}, { get: (_t, k) => (k === 'green' ? '#859900' : `color:${String(k)}`) });
mock.module('@/constants/Theme', () => ({ CHROME_FONT_CAP: 1.2, useTheme: () => palette, themedStyles: (build: (t: unknown) => unknown) => build(palette) }));
mock.module('@/constants/fonts', () => ({ codeFont: 'mono' }));
mock.module('@/components/marks', () => ({ SessionStatusMark: host('SessionStatusMark'), TaskStatusMark: host('TaskStatusMark') }));
mock.module('@/components/priorities/MilestoneMark', () => ({ MilestoneMark: host('MilestoneMark'), usePriorityActs: () => ({ openSession: () => {}, start: () => {} }) }));
mock.module('@/components/priorities/PrioritiesToolbar', () => ({ OwnerFace: host('OwnerFace'), WorkspaceMark: host('WorkspaceMark') }));
mock.module('./PrioritiesToolbar', () => ({ OwnerFace: host('OwnerFace'), WorkspaceMark: host('WorkspaceMark') }));
mock.module('@/lib/solColor', () => ({ solColor: () => '#859900', mixColor: (c: string) => c }));
const sheets: Array<{ title?: string; items: SheetItem[] }> = [];
mock.module('@/lib/popups', () => ({ appAlert: () => {}, appPrompt: () => {}, showActionSheet: (title: string | undefined, items: SheetItem[]) => { sheets.push({ title, items }); } }));
mock.module('@/lib/clipboard', () => ({ copyToClipboard: async () => {} }));

let TestRenderer: typeof import('react-test-renderer');
let PriorityFold: typeof import('./PriorityFold').PriorityFold;
let CompletedTimeline: typeof import('./CompletedTimeline').CompletedTimeline;
let parts: typeof import('./PriorityParts');
let lib: { buildModels: typeof import('@codecast/web/lib/priorityList').buildModels; completedTimeline: typeof import('@codecast/web/lib/priorityTimeline').completedTimeline; brainstormPrompt: typeof import('@codecast/web/lib/priorityBrainstorm').brainstormPrompt; DEFAULT_FILTERS: typeof import('@codecast/web/lib/priorityFilters').DEFAULT_FILTERS };
let useCompose: typeof import('@/lib/compose').useCompose;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ PriorityFold } = await import('./PriorityFold'));
  ({ CompletedTimeline } = await import('./CompletedTimeline'));
  parts = await import('./PriorityParts');
  lib = {
    ...(await import('@codecast/web/lib/priorityList')),
    ...(await import('@codecast/web/lib/priorityTimeline')),
    ...(await import('@codecast/web/lib/priorityBrainstorm')),
    ...(await import('@codecast/web/lib/priorityFilters')),
  };
  ({ useCompose } = await import('@/lib/compose'));
}, 120_000);

beforeEach(() => { sheets.length = 0; });

const NOW = new Date(2026, 11, 12, 15, 0).getTime();
const step = (key: string, over: Record<string, unknown> = {}) => ({ key, title: `Step ${key}`, tier: 'critical' as const, tier_set_by: 'pass' as const, refs: [], done: false, ...over });
function row(short_id: string, over: Record<string, unknown> = {}): PriorityRow {
  return {
    _id: `id-${short_id}`, short_id, title: `Title ${short_id}`, summary: '', status: 'active', rank: 1, person_pos: null, ai_rank: null, rank_source: 'ai',
    status_set_by: 'pass', serves: null, steps: [step('s1')], counts: { critical_done: 0, critical_total: 1 }, workspace: 'team:a', user_id: 'me', owner: 'Jason Benn',
    owner_image: null, mine: true, first_seen_at: NOW - 86_400_000, last_active_at: NOW, done_at: null, session_count: 0, session_count_more: false, sessions: [],
    correction_pending: false, ...over,
  } as PriorityRow;
}
const NO_LOOKUPS = { branchOf: () => null, prState: () => undefined, deploysOf: () => [] };
const textOf = (n: import('react-test-renderer').ReactTestInstance): string => n.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');
function render(node: React.ReactElement) {
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(node); });
  return r.root;
}

describe('the Sleeping and Stashed folds', () => {
  test("Sleeping wears the sessions' dormant mark, Stashed their stashed mark, each with its count, a 44pt press", () => {
    let toggled = 0;
    const sleeping = render(<PriorityFold item={{ kind: 'past', key: 'all/sleeping', under: [], rows: [row('a'), row('b')], fold: 'sleeping' }} open={false} onToggle={() => { toggled += 1; }} />);
    const press = sleeping.findByProps({ testID: 'priorities-fold-all/sleeping' });
    expect(press.findByType('SessionStatusMark' as any).props.status).toBe('dormant');
    expect(textOf(press)).toBe('SLEEPING2');
    expect(press.props.accessibilityLabel).toBe('Sleeping, 2');
    expect(press.props.style.minHeight).toBeGreaterThanOrEqual(44);
    TestRenderer.act(() => { press.props.onPress(); });
    expect(toggled).toBe(1);
    const stashed = render(<PriorityFold item={{ kind: 'past', key: 'all/past', under: [], rows: [row('c')], fold: 'stashed' }} open onToggle={() => {}} />);
    const head = stashed.findByProps({ testID: 'priorities-fold-all/past' });
    expect(head.findByType('SessionStatusMark' as any).props.status).toBe('stashed');
    expect(textOf(head)).toBe('STASHED1');
    expect(head.props.accessibilityState).toEqual({ expanded: true });
  });
});

describe('the Completed timeline', () => {
  const draw = (rows: PriorityRow[]) => {
    const timeline = lib.completedTimeline(rows, lib.DEFAULT_FILTERS, [], undefined, NOW);
    const models = new Map(lib.buildModels(rows, undefined, () => undefined, []).map((m) => [m.row.short_id, m]));
    return render(<CompletedTimeline timeline={timeline} models={models} now={NOW} lookups={NO_LOOKUPS} own={() => []} compact faces={false} workspaces={false} workspaceNames={{}} />);
  };
  const done = (id: string, over: Record<string, unknown> = {}) => row(id, { status: 'done', status_set_by: 'person', rank: null, done_at: NOW - 1000, ...over });

  test('a closed priority draws an ✕ and Closed; a done one keeps the green check and Done; a hidden one is left out', () => {
    const root = draw([done('pri-1'), done('pri-2', { abandoned: true }), done('pri-3', { archived: true })]);
    const node = (id: string) => root.findByProps({ testID: `priorities-completed-node-${id}` });
    expect(node('pri-1').findByType('Feather' as any).props.name).toBe('check');
    expect(node('pri-1').props.style[1].backgroundColor).toBe('#859900');
    expect(node('pri-2').findByType('Feather' as any).props.name).toBe('x');
    expect(node('pri-2').props.style[1].backgroundColor).toBe('color:textDim');
    expect(textOf(root.findByProps({ testID: 'priorities-completed-done-pri-1' }))).toBe('Done');
    expect(textOf(root.findByProps({ testID: 'priorities-completed-closed-pri-2' }))).toBe('Closed');
    expect(root.findAllByProps({ testID: 'priorities-completed-pri-3' })).toHaveLength(0);
  });

  test("an entry's ⋯ restores it or hides it from the timeline", () => {
    const root = draw([done('pri-2', { abandoned: true })]);
    TestRenderer.act(() => { root.findByProps({ testID: 'priorities-completed-menu-pri-2' }).props.onPress(); });
    expect(sheets.at(-1)!.items.map((i) => i.label)).toEqual(['Open', 'Rename', 'Restore', 'Hide from timeline', 'Brainstorm', 'Copy link']);
  });
});

describe('Brainstorm', () => {
  test("a priority's ⋯ opens the phone's new-session composer, prefilled with web's prompt", () => {
    const r = row('pri-7');
    const before = useCompose.getState().opens;
    parts.priorityMenuSheet(r, () => [r]).items.find((i) => i.label === 'Brainstorm')!.onPress();
    expect(useCompose.getState()).toMatchObject({ open: true, seed: lib.brainstormPrompt(r), opens: before + 1 });
    expect(useCompose.getState().seed).toContain('pri-7');
  });

  test("a milestone's ⋯ brainstorms on pri-N/sK", () => {
    const r = row('pri-7', { steps: [step('s2')] });
    const model = lib.buildModels([r], undefined, () => undefined, [])[0];
    const root = render(<parts.MilestoneLine model={model} m={model.milestones[0]} now={NOW} lookups={NO_LOOKUPS} own={() => [r]} defaultOpen={false} />);
    const more = root.findAll((n) => typeof n.type === 'string' && String(n.props.accessibilityLabel ?? '').startsWith('More for Step s2'))[0];
    TestRenderer.act(() => { more.props.onPress(); });
    const items = sheets.at(-1)!.items;
    expect(items.map((i) => i.label)).toEqual(['Done', 'Rename', 'Move to polish', 'Drop…', 'Brainstorm']);
    items.find((i) => i.label === 'Brainstorm')!.onPress();
    expect(useCompose.getState().seed).toBe(lib.brainstormPrompt(r, 's2'));
    expect(useCompose.getState().seed).toContain('pri-7/s2');
  });
});
