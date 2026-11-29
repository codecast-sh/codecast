// The phone's Priorities folds, person counts and Helping on, wired as
// app/priorities.tsx wires them (the screen itself cannot load under bun): the
// real PriorityHeading, CollapseAllButton and HelpingOn over web's
// usePriorityFolds and lib/priorityGlance, drawn over host stand-ins for
// React Native. Proves: a tap on a heading hides the rows under it and shows
// its count and summary on one line; Collapse all folds every heading and
// Expand all opens them; a count press filters and does not fold; a nested
// heading with no count shows its active rows'; Helping on shows the
// viewer's sessions on teammates' priorities, caps at five with "+n more",
// and is absent when there are none.
import { beforeAll, describe, expect, mock, test } from 'bun:test';
import React, { useMemo, useState } from 'react';
import type { PriorityRow } from '@codecast/shared/contracts/priorities';
import type { SectionItem } from '@codecast/web/lib/prioritySections';
import type { StateCountKind } from '@codecast/web/lib/priorityGlance';

const host = (name: string) => name;
mock.module('react-native', () => ({
  View: host('View'), Text: host('Text'), Image: host('Image'), Pressable: host('Pressable'), TouchableOpacity: host('TouchableOpacity'),
  StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1 },
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios ?? o.default },
}));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const THEME = { text: '#111', textMuted: '#555', textDim: '#999', bgAlt: '#eee', yellow: '#b58900', border: '#ccc' };
mock.module('@/constants/Theme', () => ({ CHROME_FONT_CAP: 1.2, useTheme: () => THEME, themedStyles: (build: (t: typeof THEME) => unknown) => build(THEME) }));
mock.module('@/components/marks', () => ({ SessionStatusMark: host('SessionStatusMark') }));
mock.module('@/components/priorities/MilestoneMark', () => ({ usePriorityActs: () => ({ openSession: () => {}, start: () => {} }) }));
mock.module('@/components/priorities/PrioritiesToolbar', () => ({ OwnerFace: host('OwnerFace'), WorkspaceMark: host('WorkspaceMark') }));

type Glance = typeof import('@codecast/web/lib/priorityGlance');
let TestRenderer: typeof import('react-test-renderer');
let PriorityHeading: typeof import('./PriorityHeading').PriorityHeading;
let CollapseAllButton: typeof import('./FoldToggle').CollapseAllButton;
let HelpingOn: typeof import('./HelpingOn').HelpingOn;
let usePriorityFolds: typeof import('@codecast/web/hooks/usePriorityFolds').usePriorityFolds;
let glance: Glance;
let buildModels: typeof import('@codecast/web/lib/priorityList').buildModels;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ PriorityHeading } = await import('./PriorityHeading'));
  ({ CollapseAllButton } = await import('./FoldToggle'));
  ({ HelpingOn } = await import('./HelpingOn'));
  ({ usePriorityFolds } = await import('@codecast/web/hooks/usePriorityFolds'));
  glance = await import('@codecast/web/lib/priorityGlance');
  ({ buildModels } = await import('@codecast/web/lib/priorityList'));
});

const step = (key: string) => ({ key, title: `Step ${key}`, tier: 'critical' as const, tier_set_by: 'pass' as const, refs: [], done: false });
const session = (id: string, state: string, over: Record<string, unknown> = {}) => ({
  short_id: id, conversation_id: `conv-${id}`, title: `Session ${id}`, state, mine: true, workflow: false, why: ['mapped' as const], last_active_at: 0, ...over,
});
const link = (key: string, sessions: unknown[]) => ({ key, sessions, sessions_more: 0, plan: null, part_of: [], looks_done: false, correction_pending: false });
function row(short_id: string, over: Record<string, unknown> = {}): PriorityRow {
  return {
    _id: `id-${short_id}`, short_id, title: `Title ${short_id}`, summary: '', status: 'active', rank: 1, person_pos: null, ai_rank: null, rank_source: 'ai',
    status_set_by: 'pass', serves: null, steps: [], counts: { critical_done: 0, critical_total: 0 }, workspace: 'team:a', user_id: 'me', owner: 'Jason Benn',
    owner_image: null, mine: true, first_seen_at: 0, last_active_at: 0, done_at: null, session_count: 0, session_count_more: false, sessions: [],
    correction_pending: false, ...over,
  } as PriorityRow;
}
const ASHOT = { user_id: 'u-ashot', owner: 'Ashot Petrosian', mine: false };
const head = (key: string, name: string, count?: number): SectionItem => ({ kind: 'heading', key, level: key.includes('/') ? 'group' : 'section', mark: null, name, ...(count != null ? { count } : {}) });
const item = (r: PriorityRow, under: string[]): SectionItem => ({ kind: 'row', key: r.short_id, row: r, under });

// Workspace then person: Codecast holds the viewer's two and Ashot's one; Union holds one of the viewer's.
const ITEMS: SectionItem[] = [
  head('ws:team:a', 'Codecast', 3),
  head('ws:team:a/person:me', 'You'),
  item(row('m1', { rank: 1, title: 'Ship it' }), ['ws:team:a', 'ws:team:a/person:me']),
  item(row('m2', { rank: 2, title: 'Fix it' }), ['ws:team:a', 'ws:team:a/person:me']),
  head('ws:team:a/person:u-ashot', 'Ashot Petrosian'),
  item(row('a1', { ...ASHOT, steps: [step('s1'), step('s2'), step('s3')], links: [
    link('s1', [session('x', 'needs_you', { mine: false })]), link('s2', [session('y', 'working', { mine: false })]), link('s3', [session('z', 'working', { mine: false })]),
  ] }), ['ws:team:a', 'ws:team:a/person:u-ashot']),
  head('ws:team:b', 'Union', 1),
  item(row('u1', { workspace: 'team:b', title: 'Union one' }), ['ws:team:b']),
];
const NAMES: Record<string, string> = { 'team:a': 'Codecast', 'team:b': 'Union' };

/** The screen's list, as app/priorities.tsx PrioritiesView draws it: the toolbar's Collapse all, then headings and rows. */
function List({ items, picked }: { items: SectionItem[]; picked: Array<[string, StateCountKind]> }) {
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const folds = usePriorityFolds(collapsed, setCollapsed, items);
  const shown = useMemo(() => glance.visibleItems(items, folds.folded), [items, folds.folded]);
  const summaries = useMemo(() => glance.foldSummaries(items, folds.folded, { workspaceName: (k) => NAMES[k.slice(3)] ?? NAMES[k] ?? k }), [items, folds.folded]);
  const activeCounts = useMemo(() => glance.activeUnder(items), [items]);
  const byId = useMemo(() => new Map(buildModels(items.flatMap((i) => (i.kind === 'row' ? [i.row] : [])), undefined, () => undefined, []).map((m) => [m.row.short_id, m])), [items]);
  const personCounts = useMemo(() => glance.countsByPerson(items, byId), [items, byId]);
  return (
    <>
      <CollapseAllButton allFolded={folds.allFolded} onToggle={folds.toggleAll} />
      {shown.map((i, index) => (i.kind === 'heading' ? (
        <PriorityHeading
          key={i.key}
          item={i}
          first={index === 0}
          folded={folds.folded.has(i.key)}
          onToggle={folds.toggle}
          count={i.count ?? activeCounts.get(i.key)}
          summary={summaries.get(i.key)}
          person={personCounts.get(i.key)}
          onPickCount={(uid, kind) => picked.push([uid, kind])}
        />
      ) : <React.Fragment key={i.key}>{React.createElement('Row', { testID: `row-${i.key}` })}</React.Fragment>))}
    </>
  );
}

function render(node: React.ReactElement) {
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(node); });
  return r;
}
const textOf = (n: import('react-test-renderer').ReactTestInstance): string =>
  n.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');
const rowsOf = (root: import('react-test-renderer').ReactTestInstance) => root.findAllByType('Row' as any).map((r) => r.props.testID);
const headingOf = (root: import('react-test-renderer').ReactTestInstance, key: string) => root.findByProps({ testID: `priorities-heading-${key}` });

describe('folds on the phone', () => {
  test('a tap on a heading hides its rows and shows its count and summary on one line; a second tap opens it', () => {
    const root = render(<List items={ITEMS} picked={[]} />).root;
    expect(rowsOf(root)).toEqual(['row-m1', 'row-m2', 'row-a1', 'row-u1']);
    const codecast = headingOf(root, 'ws:team:a');
    expect(codecast.props.accessibilityState).toEqual({ expanded: true });
    expect(codecast.findAllByProps({ testID: 'priorities-fold-summary' })).toHaveLength(0);
    TestRenderer.act(() => { codecast.props.onPress(); });
    expect(rowsOf(root)).toEqual(['row-u1']);
    // Its nested headings go with it; it stays, as its one line.
    expect(root.findAllByProps({ testID: 'priorities-heading-ws:team:a/person:me' })).toHaveLength(0);
    const folded = headingOf(root, 'ws:team:a');
    expect(folded.props.accessibilityState).toEqual({ expanded: false });
    expect(textOf(folded.findByProps({ testID: 'priorities-heading-count' }))).toBe('3');
    const summary = folded.findByProps({ testID: 'priorities-fold-summary' });
    expect([textOf(summary), summary.props.numberOfLines, summary.props.ellipsizeMode]).toEqual(['You 2 · Ashot 1', 1, 'tail']);
    // The summary is the one that gives way: basis 0, the count does not shrink.
    expect(summary.props.style).toMatchObject({ flex: 1, minWidth: 0 });
    // The chevron points right folded, down open.
    expect(folded.findByType('Feather' as any).props).toMatchObject({ name: 'chevron-right', style: false });
    TestRenderer.act(() => { folded.props.onPress(); });
    expect(rowsOf(root)).toEqual(['row-m1', 'row-m2', 'row-a1', 'row-u1']);
    expect(headingOf(root, 'ws:team:a').findByType('Feather' as any).props.style).toEqual({ transform: [{ rotate: '90deg' }] });
  });

  test('a nested heading with no count shows its active rows; a folded group names its first titles', () => {
    const root = render(<List items={ITEMS} picked={[]} />).root;
    const mine = headingOf(root, 'ws:team:a/person:me');
    expect(textOf(mine.findByProps({ testID: 'priorities-heading-count' }))).toBe('2');
    TestRenderer.act(() => { mine.props.onPress(); });
    expect(rowsOf(root)).toEqual(['row-a1', 'row-u1']);
    expect(textOf(headingOf(root, 'ws:team:a/person:me').findByProps({ testID: 'priorities-fold-summary' }))).toBe('#1 Ship it · #2 Fix it');
  });

  test('every heading row is a 44pt press', () => {
    const root = render(<List items={ITEMS} picked={[]} />).root;
    for (const key of ['ws:team:a', 'ws:team:a/person:me', 'ws:team:b']) {
      const h = headingOf(root, key);
      expect(h.type).toBe('Pressable' as any);
      expect(Object.assign({}, ...[h.props.style].flat().filter(Boolean)).minHeight).toBeGreaterThanOrEqual(44);
    }
  });

  test('Collapse all folds every heading drawn, then Expand all opens them', () => {
    const root = render(<List items={ITEMS} picked={[]} />).root;
    const button = () => root.findByProps({ testID: 'priorities-collapse-all' });
    expect(button().props.accessibilityLabel).toBe('Collapse all');
    TestRenderer.act(() => { button().props.onPress(); });
    expect(rowsOf(root)).toEqual([]);
    expect(root.findAllByProps({ testID: 'priorities-fold-summary' }).map(textOf)).toEqual(['You 2 · Ashot 1', 'You 1']);
    expect(button().props.accessibilityLabel).toBe('Expand all');
    TestRenderer.act(() => { button().props.onPress(); });
    expect(rowsOf(root)).toEqual(['row-m1', 'row-m2', 'row-a1', 'row-u1']);
  });
});

describe('person counts on the phone', () => {
  test("a person heading counts their milestones by state; a count press filters to that person and state and does not fold", () => {
    const picked: Array<[string, StateCountKind]> = [];
    const root = render(<List items={ITEMS} picked={picked} />).root;
    const ashot = headingOf(root, 'ws:team:a/person:u-ashot');
    const counts = ashot.findAllByProps({ testID: 'priorities-state-counts' });
    expect(counts).toHaveLength(1);
    const presses = ashot.findAllByType('Pressable' as any).filter((p) => p !== ashot);
    expect(presses.map((p) => p.props.accessibilityLabel)).toEqual(['1 needs Ashot', '2 working']);
    // The count's press is its own, nested in the heading's: the innermost press takes the touch.
    TestRenderer.act(() => { presses[1].props.onPress(); });
    expect(picked).toEqual([['u-ashot', 'working']]);
    expect(rowsOf(root)).toContain('row-a1');
    expect(headingOf(root, 'ws:team:a/person:u-ashot').props.accessibilityState).toEqual({ expanded: true });
    // One element for a screen reader, its counts as actions.
    expect(ashot.props.accessibilityLabel).toBe('Ashot Petrosian, 1, 1 needs Ashot, 2 working');
    TestRenderer.act(() => { ashot.props.onAccessibilityAction({ nativeEvent: { actionName: 'needs_you' } }); });
    expect(picked).toEqual([['u-ashot', 'working'], ['u-ashot', 'needs_you']]);
    // A screen reader's activate folds (iOS calls onAccessibilityTap; otherwise it would tap the row's centre, which can land on a count).
    expect(ashot.props.accessibilityActions.map((a: { name: string }) => a.name)).not.toContain('activate'); // iOS would list it in the rotor
    TestRenderer.act(() => { headingOf(root, 'ws:team:a/person:u-ashot').props.onAccessibilityTap(); });
    expect(picked).toHaveLength(2);
    expect(headingOf(root, 'ws:team:a/person:u-ashot').props.accessibilityState).toEqual({ expanded: false });
    // The viewer's heading has no milestones in a state, so no counts.
    expect(headingOf(root, 'ws:team:a/person:me').findAllByProps({ testID: 'priorities-state-counts' })).toHaveLength(0);
  });
});

describe('helping on on the phone', () => {
  const teammate = (id: string, n: number) => row(id, {
    ...ASHOT, rank: n, title: `Theirs ${id}`, steps: [step('s1')],
    links: [link('s1', [session(`h${id}`, 'working', { mine: false, started_by_viewer: true })])],
  });
  const draw = (rows: PriorityRow[]) => render(<HelpingOn items={glance.helpingOn(rows, [], () => undefined)} />).root;

  test('absent when the viewer started nothing on a teammate\'s priority', () => {
    const root = draw([row('m1'), row('a1', { ...ASHOT, steps: [step('s1')], links: [link('s1', [session('q', 'working', { mine: false })])] })]);
    expect(root.findAllByProps({ testID: 'priorities-helping-on' })).toHaveLength(0);
  });

  test('three sessions show whole; seven show five and "+2 more", which opens the rest', () => {
    const three = draw([1, 2, 3].map((n) => teammate(`t${n}`, n)));
    expect(three.findAllByProps({ accessibilityRole: 'link' })).toHaveLength(3);
    expect(three.findAllByProps({ testID: 'priorities-helping-more' })).toHaveLength(0);
    const seven = draw([1, 2, 3, 4, 5, 6, 7].map((n) => teammate(`t${n}`, n)));
    expect(seven.findAllByProps({ accessibilityRole: 'link' })).toHaveLength(5);
    const more = seven.findByProps({ testID: 'priorities-helping-more' });
    expect(textOf(more)).toBe('+2 MORE');
    TestRenderer.act(() => { more.props.onPress(); });
    expect(seven.findAllByProps({ accessibilityRole: 'link' })).toHaveLength(7);
    expect(textOf(seven.findByProps({ testID: 'priorities-helping-more' }))).toBe('SHOW LESS');
  });
});
