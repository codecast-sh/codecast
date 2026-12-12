// The phone's Priorities folds, headings and Helping on, wired as
// app/priorities.tsx wires them (the screen itself cannot load under bun): the
// real PriorityHeading and HelpingOn over web's
// usePriorityFolds and lib/priorityGlance, drawn over host stand-ins for
// React Native. Proves: a heading is its mark, name, count, a rule and a
// chevron at the right, with no state counts and no summary; a tap on it
// hides the rows under it; Collapse all (the toolbar's View options row,
// stood in for here) folds every heading and Expand all opens them; a nested heading with no count shows its active rows'; Helping
// on shows the viewer's sessions on teammates' priorities, caps at five with
// "+n more", and is absent when there are none.
import { beforeAll, describe, expect, mock, test } from 'bun:test';
import React, { useMemo, useState } from 'react';
import type { PriorityRow } from '@codecast/shared/contracts/priorities';
import type { SectionItem } from '@codecast/web/lib/prioritySections';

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
let HelpingOn: typeof import('./HelpingOn').HelpingOn;
let usePriorityFolds: typeof import('@codecast/web/hooks/usePriorityFolds').usePriorityFolds;
let glance: Glance;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ PriorityHeading } = await import('./PriorityHeading'));
  ({ HelpingOn } = await import('./HelpingOn'));
  ({ usePriorityFolds } = await import('@codecast/web/hooks/usePriorityFolds'));
  glance = await import('@codecast/web/lib/priorityGlance');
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

/** A stand-in for View options' Collapse all row (the real sheet wiring is PrioritiesToolbar.test's): its word from allFolded, its press folds.toggleAll. */
function CollapseAll({ allFolded, onToggle }: { allFolded: boolean; onToggle: () => void }) {
  return React.createElement('CollapseAll', { testID: 'priorities-collapse-all', accessibilityLabel: allFolded ? 'Expand all' : 'Collapse all', onPress: onToggle });
}

/** The screen's list, as app/priorities.tsx PrioritiesView draws it: the toolbar's Collapse all, then headings and rows. */
function List({ items }: { items: SectionItem[] }) {
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const folds = usePriorityFolds(collapsed, setCollapsed, items);
  const shown = useMemo(() => glance.visibleItems(items, folds.folded), [items, folds.folded]);
  const activeCounts = useMemo(() => glance.activeUnder(items), [items]);
  return (
    <>
      <CollapseAll allFolded={folds.allFolded} onToggle={folds.toggleAll} />
      {shown.map((i, index) => (i.kind === 'heading' ? (
        <PriorityHeading
          key={i.key}
          item={i}
          first={index === 0}
          folded={folds.folded.has(i.key)}
          onToggle={folds.toggle}
          count={i.count ?? activeCounts.get(i.key)}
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
  test('a heading is its mark, name, count, a rule and a chevron at the right: no state counts, no summary', () => {
    const root = render(<List items={ITEMS} />).root;
    const ashot = headingOf(root, 'ws:team:a/person:u-ashot');
    const parts = ashot.children.filter((c): c is import('react-test-renderer').ReactTestInstance => typeof c !== 'string');
    expect(parts.map((p) => p.props.testID ?? p.type)).toEqual(['View', 'Text', 'priorities-heading-count', 'priorities-heading-rule', 'Feather']);
    expect(textOf(parts[1])).toBe('ASHOT PETROSIAN');
    expect(parts[3].props.style).toMatchObject({ flex: 1, height: 1 });
    // Ashot has milestones needing him and working, and the heading counts none of them.
    expect(root.findAll((n) => String(n.props.testID ?? '').startsWith('priorities-state-count'))).toHaveLength(0);
    expect(root.findAllByProps({ testID: 'priorities-fold-summary' })).toHaveLength(0);
    // One button for a screen reader: its name and count, with no actions.
    expect(ashot.props.accessibilityLabel).toBe('Ashot Petrosian, 1');
    expect(ashot.props.accessibilityActions).toBeUndefined();
  });

  test('a tap on a heading hides its rows and leaves it as its one line; a second tap opens it', () => {
    const root = render(<List items={ITEMS} />).root;
    expect(rowsOf(root)).toEqual(['row-m1', 'row-m2', 'row-a1', 'row-u1']);
    const codecast = headingOf(root, 'ws:team:a');
    expect(codecast.props.accessibilityState).toEqual({ expanded: true });
    expect(codecast.findByType('Feather' as any).props).toMatchObject({ name: 'chevron-down', style: false });
    TestRenderer.act(() => { codecast.props.onPress(); });
    expect(rowsOf(root)).toEqual(['row-u1']);
    // Its nested headings go with it; it stays, as its one line.
    expect(root.findAllByProps({ testID: 'priorities-heading-ws:team:a/person:me' })).toHaveLength(0);
    const folded = headingOf(root, 'ws:team:a');
    expect(folded.props.accessibilityState).toEqual({ expanded: false });
    expect(textOf(folded.findByProps({ testID: 'priorities-heading-count' }))).toBe('3');
    // The chevron turns to point right folded.
    expect(folded.findByType('Feather' as any).props.style).toEqual({ transform: [{ rotate: '-90deg' }] });
    TestRenderer.act(() => { folded.props.onPress(); });
    expect(rowsOf(root)).toEqual(['row-m1', 'row-m2', 'row-a1', 'row-u1']);
  });

  test('a nested heading with no count shows its active rows', () => {
    const root = render(<List items={ITEMS} />).root;
    const mine = headingOf(root, 'ws:team:a/person:me');
    expect(textOf(mine.findByProps({ testID: 'priorities-heading-count' }))).toBe('2');
    TestRenderer.act(() => { mine.props.onPress(); });
    expect(rowsOf(root)).toEqual(['row-a1', 'row-u1']);
  });

  test('every heading row is a 44pt press', () => {
    const root = render(<List items={ITEMS} />).root;
    for (const key of ['ws:team:a', 'ws:team:a/person:me', 'ws:team:b']) {
      const h = headingOf(root, key);
      expect(h.type).toBe('Pressable' as any);
      expect(Object.assign({}, ...[h.props.style].flat().filter(Boolean)).minHeight).toBeGreaterThanOrEqual(44);
    }
  });

  test('Collapse all folds every heading drawn, then Expand all opens them', () => {
    const root = render(<List items={ITEMS} />).root;
    const button = () => root.findByProps({ testID: 'priorities-collapse-all' });
    expect(button().props.accessibilityLabel).toBe('Collapse all');
    TestRenderer.act(() => { button().props.onPress(); });
    expect(rowsOf(root)).toEqual([]);
    expect(root.findAll((n) => n.type === ('Pressable' as any) && String(n.props.testID).startsWith('priorities-heading-')).map((n) => n.props.testID)).toEqual(['priorities-heading-ws:team:a', 'priorities-heading-ws:team:b']);
    expect(button().props.accessibilityLabel).toBe('Expand all');
    TestRenderer.act(() => { button().props.onPress(); });
    expect(rowsOf(root)).toEqual(['row-m1', 'row-m2', 'row-a1', 'row-u1']);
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
