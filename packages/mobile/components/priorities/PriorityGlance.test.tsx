// The phone's /priorities at a glance: Helping on (HelpingOn), a person
// heading's state counts (StateCounts) and Collapse all (FoldToggle), drawn
// over host stand-ins for React Native. Proves: an empty list and all-zero
// counts draw nothing; each helping row draws the session's mark, the owner's
// face, priority and milestone, and opens the session's target; counts omit
// zero, say whose they are in words, and press only with onPick; Collapse all
// flips its word and state.
import { beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
const opened: string[] = [];
mock.module('react-native', () => ({
  View: host('View'), Text: host('Text'), Image: host('Image'), Pressable: host('Pressable'), TouchableOpacity: host('TouchableOpacity'),
  StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1 },
}));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const THEME = { text: '#111', textMuted: '#555', textDim: '#999', bgAlt: '#eee', yellow: '#b58900' };
mock.module('@/constants/Theme', () => ({ CHROME_FONT_CAP: 1.2, useTheme: () => THEME, themedStyles: (build: (t: typeof THEME) => unknown) => build(THEME) }));
mock.module('@/components/marks', () => ({ SessionStatusMark: host('SessionStatusMark') }));
mock.module('@/components/priorities/MilestoneMark', () => ({ usePriorityActs: () => ({ openSession: (s: { target: string }) => opened.push(s.target), start: () => {} }) }));
mock.module('@/components/priorities/PrioritiesToolbar', () => ({ OwnerFace: host('OwnerFace') }));

let TestRenderer: typeof import('react-test-renderer');
let HelpingOn: typeof import('./HelpingOn').HelpingOn;
let StateCounts: typeof import('./StateCounts').StateCounts;
let CollapseAllButton: typeof import('./FoldToggle').CollapseAllButton;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ HelpingOn } = await import('./HelpingOn'));
  ({ StateCounts } = await import('./StateCounts'));
  ({ CollapseAllButton } = await import('./FoldToggle'));
});

function render(node: React.ReactElement) {
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(node); });
  return r;
}
const textOf = (n: import('react-test-renderer').ReactTestInstance): string =>
  n.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');

const session = (id: string, state: string, extra: Record<string, unknown> = {}) => ({
  short_id: id, conversation_id: `conv-${id}`, title: `Session ${id}`, state, mine: true, started_by_viewer: true, workflow: false, why: [], last_active_at: 0,
  target: `lead-${id}`, href: `/conversation/lead-${id}`, ...extra,
});
const ITEMS = [
  { row: { title: 'Faster inbox', owner: 'Ashot Petrosian', owner_image: null, mine: false }, step: { key: 's1', title: 'Cut the boot' }, session: session('helpa', 'working') },
  { row: { title: 'Calls that work', owner: 'Dana Teammate', owner_image: null, mine: false }, step: { key: 's2', title: 'Echo cancel' }, session: session('helpb', 'dormant', { mark: 'needs_you' }) },
] as any[];

describe('HelpingOn', () => {
  test('nothing when the viewer helps on nothing', () => {
    expect(render(<HelpingOn items={[]} />).toJSON()).toBeNull();
  });

  test('a row per item: mark, face, priority and milestone; a press opens the session', () => {
    const root = render(<HelpingOn items={ITEMS} />).root;
    expect(textOf(root.findByProps({ testID: 'priorities-helping-on' }).children[0] as any)).toBe('HELPING ON2');
    const a = root.findByProps({ testID: 'priorities-helping-helpa' });
    const b = root.findByProps({ testID: 'priorities-helping-helpb' });
    // Named in full, ending with the word its mark says.
    expect(a.props.accessibilityLabel).toBe('Faster inbox — Cut the boot — Session helpa — Working');
    expect(b.props.accessibilityLabel).toBe('Calls that work — Echo cancel — Session helpb — Needs you');
    expect(a.findByType('SessionStatusMark' as any).props.status).toBe('working');
    // The inbox's own mark wins over the session's state, as a milestone's session row draws it.
    expect(b.findByType('SessionStatusMark' as any).props.status).toBe('needs_you');
    expect(a.findByType('OwnerFace' as any).props.row.owner).toBe('Ashot Petrosian');
    expect(textOf(a)).toBe('Faster inbox  ·  Cut the boot');
    TestRenderer.act(() => { b.props.onPress(); });
    expect(opened).toEqual(['lead-helpb']);
  });
});

describe('StateCounts', () => {
  test('nothing when every count is zero', () => {
    expect(render(<StateCounts counts={{ needs_you: 0, working: 0, dormant: 0 }} who="you" />).toJSON()).toBeNull();
  });

  test('zero omitted, named in words, plain without onPick', () => {
    const root = render(<StateCounts counts={{ needs_you: 2, working: 0, dormant: 1 }} who="Ashot" />).root;
    expect(root.findAllByType('Pressable' as any)).toHaveLength(0);
    expect(root.findAllByProps({ testID: 'priorities-state-count-working' })).toHaveLength(0);
    const ny = root.findByProps({ testID: 'priorities-state-count-needs_you' });
    expect([ny.props.accessibilityLabel, textOf(ny)]).toEqual(['2 need Ashot', '2']);
    expect(ny.findByType('SessionStatusMark' as any).props.status).toBe('needs_you');
    expect(root.findByProps({ testID: 'priorities-state-count-dormant' }).props.accessibilityLabel).toBe('1 sleeping');
  });

  test('with onPick each count is its own 44pt box with no hitSlop, and presses with its kind', () => {
    const picked: string[] = [];
    const root = render(<StateCounts counts={{ needs_you: 1, working: 3, dormant: 0 }} who="you" onPick={(k) => picked.push(k)} />).root;
    const presses = root.findAllByType('Pressable' as any);
    expect(presses.map((p) => p.props.accessibilityLabel)).toEqual(['1 needs you', '3 working']);
    for (const p of presses) {
      expect(p.props.hitSlop).toBeUndefined();
      const style = Object.assign({}, ...[p.props.style({ pressed: false })].flat(Infinity).filter(Boolean));
      expect([style.minWidth, style.minHeight]).toEqual([44, 44]);
    }
    TestRenderer.act(() => { presses[1].props.onPress(); presses[0].props.onPress(); });
    expect(picked).toEqual(['working', 'needs_you']);
  });
});

describe('CollapseAllButton', () => {
  test('Collapse all until every heading is folded, then Expand all', () => {
    const open = render(<CollapseAllButton allFolded={false} onToggle={() => {}} />).root.findByProps({ testID: 'priorities-collapse-all' });
    expect([open.props.accessibilityLabel, open.props.accessibilityState.selected]).toEqual(['Collapse all', false]);
    let pressed = 0;
    const folded = render(<CollapseAllButton allFolded onToggle={() => pressed++} />).root.findByProps({ testID: 'priorities-collapse-all' });
    expect([folded.props.accessibilityLabel, folded.props.accessibilityState.selected]).toEqual(['Expand all', true]);
    TestRenderer.act(() => { folded.props.onPress(); });
    expect(pressed).toBe(1);
  });
});
