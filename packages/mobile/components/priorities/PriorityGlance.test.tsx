// The phone's /priorities at a glance: Helping on (HelpingOn), drawn over
// host stand-ins for React Native. Proves: an empty list draws nothing; each
// helping row draws the session's mark, the owner's face, priority and
// session, and opens the session's target on its native screen. (Collapse all lives in the
// toolbar's View options: PrioritiesToolbar.test.tsx.)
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
mock.module('expo-router', () => ({ useRouter: () => ({ push: (route: string) => opened.push(route) }) }));
mock.module('@/components/priorities/PrioritiesToolbar', () => ({ OwnerFace: host('OwnerFace') }));

let TestRenderer: typeof import('react-test-renderer');
let HelpingOn: typeof import('./HelpingOn').HelpingOn;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ HelpingOn } = await import('./HelpingOn'));
});

function render(node: React.ReactElement) {
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(node); });
  return r;
}
const textOf = (n: import('react-test-renderer').ReactTestInstance): string =>
  n.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');

const session = (id: string, state: string, extra: Record<string, unknown> = {}) => ({
  kind: 'session', id: `conv-${id}`, short_id: id, title: `Session ${id}`, state, session_state: state, mine: true, started_by_viewer: true, last_active_at: 0,
  href: `/conversation/lead-${id}`, ...extra,
});
const ITEMS = [
  { row: { title: 'Faster inbox', owner: 'Ashot Petrosian', owner_image: null, mine: false }, session: session('helpa', 'working') },
  { row: { title: 'Calls that work', owner: 'Dana Teammate', owner_image: null, mine: false }, session: session('helpb', 'idle', { mark: 'needs_you', state: 'needs_you' }) },
] as any[];

describe('HelpingOn', () => {
  test('nothing when the viewer helps on nothing', () => {
    expect(render(<HelpingOn items={[]} />).toJSON()).toBeNull();
  });

  test('a row per item: mark, face, priority and session; a press opens the session natively', () => {
    const root = render(<HelpingOn items={ITEMS} />).root;
    expect(textOf(root.findByProps({ testID: 'priorities-helping-on' }).children[0] as any)).toBe('HELPING ON2');
    const a = root.findByProps({ testID: 'priorities-helping-helpa' });
    const b = root.findByProps({ testID: 'priorities-helping-helpb' });
    // Named in full, ending with the word its mark says.
    expect(a.props.accessibilityLabel).toBe('Faster inbox — Session helpa — Working');
    expect(b.props.accessibilityLabel).toBe('Calls that work — Session helpb — Needs you');
    expect(a.findByType('SessionStatusMark' as any).props.status).toBe('working');
    // The inbox's own mark wins over the session's state, as its item line draws it.
    expect(b.findByType('SessionStatusMark' as any).props.status).toBe('needs_you');
    expect(a.findByType('OwnerFace' as any).props.row.owner).toBe('Ashot Petrosian');
    expect(textOf(a)).toBe('Faster inbox  ·  Session helpa');
    TestRenderer.act(() => { b.props.onPress(); });
    expect(opened).toEqual(['/session/lead-helpb']);
  });
});
