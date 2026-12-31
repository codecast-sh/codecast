// The conversation screen's Read aloud runtime: a screen under a pushed one
// stays mounted, so losing focus counts as leaving (the voice stops, no pill),
// and screens that stack share the client.
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
let focus = true;
const focusListeners = new Set<() => void>();
const setFocus = (v: boolean) => {
  focus = v;
  focusListeners.forEach((l) => l());
};
// Like the real one, `isFocused` is read live, when it is called.
const navigation = { isFocused: () => focus };
const calls: string[] = [];
let state = { messageId: null as string | null, phase: 'idle', voice: null, error: null as string | null };
const stateListeners = new Set<() => void>();
const setState = (next: Partial<typeof state>) => {
  state = { ...state, ...next };
  stateListeners.forEach((l) => l());
};
const alerts: string[] = [];
let on = true;
const userListeners = new Set<() => void>();
const setOn = (v: boolean) => {
  on = v;
  userListeners.forEach((l) => l());
};

mock.module('react-native', () => ({
  ActivityIndicator: host('ActivityIndicator'),
  StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 },
  TouchableOpacity: host('TouchableOpacity'),
  View: host('View'),
}));
mock.module('@react-navigation/native', () => ({
  useIsFocused: () => React.useSyncExternalStore((l) => (focusListeners.add(l), () => focusListeners.delete(l)), () => focus),
  useNavigation: () => navigation,
}));
mock.module('convex/react', () => ({ useConvex: () => ({ id: 'client' }) }));
mock.module('@expo/vector-icons', () => ({ Feather: host('Feather') }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const light = { textMuted: '#999', text: '#000', bgAlt: '#eee', border: '#ccc' };
const dark = { textMuted: '#aaa', text: '#fff', bgAlt: '#111', border: '#333' };
let palette = light;
const paletteListeners = new Set<() => void>();
const setPalette = (next: typeof light) => {
  palette = next;
  paletteListeners.forEach((l) => l());
};
// Like the real ones: the sheet is read through a view of the palette in force, and the hook re-renders on a switch.
mock.module('@/constants/Theme', () => ({
  Theme: light,
  CHROME_FONT_CAP: 1.2,
  themedStyles: (build: (t: typeof light) => Record<string, unknown>) => new Proxy({}, { get: (_t, key: string) => build(palette)[key] }),
  useTheme: () => React.useSyncExternalStore((l) => (paletteListeners.add(l), () => paletteListeners.delete(l)), () => palette),
}));
const shown: boolean[] = [];
// The new-replies watcher is tested apart (ReadAloudRuntime.replies.test.tsx): it is not mounted here.
mock.module('./ReadNewReplies', () => ({ ReadNewReplies: () => null }));
mock.module('@/lib/readAloud/composerRoom', () => ({ PILL_BUTTON: 32, PILL_MARGIN: 6, PILL_PADDING: 4, setPillShowing: (v: boolean) => void shown.push(v) }));
const coverStops: string[] = [];
mock.module('@/lib/readAloud/cover', () => ({ bindReadAloudCover: (stop: () => void) => (coverStops.push('bound'), () => coverStops.push('unbound')) }));
mock.module('@/lib/popups', () => ({ appAlert: (t: string) => void alerts.push(t) }));
mock.module('@/lib/calls/callManager', () => ({ subscribeCall: () => () => {} }));
mock.module('@/lib/recorder', () => ({ subscribeRecorder: () => () => {} }));
// A fork's temporary id, once rekeyed, maps to the real one (the store's resolveLiveSessionId).
const aliases: Record<string, string> = {};
mock.module('@codecast/web/store/inboxStore', () => ({
  useInboxStore: Object.assign(
    (selector: (s: unknown) => unknown) =>
      React.useSyncExternalStore((l) => (userListeners.add(l), () => userListeners.delete(l)), () => selector({ currentUser: on ? { read_aloud: 'on' } : {} })),
    { getState: () => ({ resolveLiveSessionId: (id: string) => aliases[id] ?? id }) },
  ),
}));
mock.module('@/lib/readAloud/player', () => ({
  bindReadAloudConvex: () => {
    calls.push('bind');
    return () => calls.push('release');
  },
  handReadAloudOver: (from: string, to: string) => void calls.push(`hand over ${from} to ${to}`),
  readAloudBusy: () => null,
  readAloudIsAuto: () => false,
  readAloudState: () => state,
  stopReadAloud: () => void calls.push('stop'),
  stopReadAloudFor: (id: string) => void calls.push(`stop for ${id}`),
  subscribeReadAloud: (l: () => void) => (stateListeners.add(l), () => stateListeners.delete(l)),
}));

let TestRenderer: typeof import('react-test-renderer');
let ReadAloudRuntime: typeof import('./ReadAloudRuntime').ReadAloudRuntime;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ ReadAloudRuntime } = await import('./ReadAloudRuntime'));
});
beforeEach(() => {
  focus = true;
  on = true;
  calls.length = 0;
  alerts.length = 0;
  state = { messageId: null, phase: 'idle', voice: null, error: null };
  palette = light;
  coverStops.length = 0;
  shown.length = 0;
  for (const k of Object.keys(aliases)) delete aliases[k];
});

async function mount() {
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<ReadAloudRuntime conversationId="c1" />); });
  return r;
}
const pill = (r: import('react-test-renderer').ReactTestRenderer) => r.root.findAll((n) => n.props.accessibilityLabel === 'Stop reading');

test('another screen coming over this one stops its voice and hides its pill, and coming back brings the pill back', async () => {
  const r = await mount();
  await TestRenderer.act(async () => setState({ messageId: 'm', phase: 'playing' }));
  expect(pill(r).length).toBeGreaterThan(0);
  calls.length = 0;
  await TestRenderer.act(async () => setFocus(false));
  expect(calls).toContain('stop for c1');
  expect(pill(r)).toHaveLength(0);
  await TestRenderer.act(async () => setFocus(true));
  expect(pill(r).length).toBeGreaterThan(0);
  r.unmount();
});

test('a screen takes the client when it mounts and gives it back when it goes', async () => {
  const r = await mount();
  expect(calls).toContain('bind');
  await TestRenderer.act(async () => r.unmount());
  expect(calls).toContain('release');
  expect(calls).toContain('stop for c1');
});

test('an error is shown on the screen in front only', async () => {
  const r = await mount();
  await TestRenderer.act(async () => setFocus(false));
  await TestRenderer.act(async () => setState({ error: 'Not while recording' }));
  expect(alerts).toEqual([]);
  await TestRenderer.act(async () => setFocus(true));
  expect(alerts).toEqual(['Not while recording']);
  r.unmount();
});

test('the switch going off stops the voice', async () => {
  const r = await mount();
  calls.length = 0;
  await TestRenderer.act(async () => setOn(false));
  expect(calls).toContain('stop');
  r.unmount();
});

test('the same screen opened on another conversation stops the voice of the one it showed', async () => {
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<ReadAloudRuntime conversationId="c1" />); });
  await TestRenderer.act(async () => setState({ messageId: 'm', phase: 'playing' }));
  calls.length = 0;
  await TestRenderer.act(async () => r.update(<ReadAloudRuntime conversationId="c2" />));
  expect(calls).toContain('stop for c1');
  r.unmount();
});

test('a fork whose temporary id became the real one keeps its read', async () => {
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<ReadAloudRuntime key="stub" conversationId="stub" />); });
  await TestRenderer.act(async () => setState({ messageId: 'm', phase: 'playing' }));
  calls.length = 0;
  aliases.stub = 'real';
  // The screen is keyed by its id: the old one goes and the next mounts under the real id.
  await TestRenderer.act(async () => r.update(<ReadAloudRuntime key="real" conversationId="real" />));
  expect(calls).toContain('hand over stub to real');
  expect(calls).not.toContain('stop for stub');
  expect(pill(r).length).toBeGreaterThan(0);
  r.unmount();
});

test('a pick of another session stops the read even when the old id has an alias', async () => {
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<ReadAloudRuntime key="c1" conversationId="c1" />); });
  await TestRenderer.act(async () => setState({ messageId: 'm', phase: 'playing' }));
  calls.length = 0;
  await TestRenderer.act(async () => r.update(<ReadAloudRuntime key="c2" conversationId="c2" />));
  expect(calls).toContain('stop for c1');
  expect(calls.some((c) => c.startsWith('hand over'))).toBe(false);
  r.unmount();
});

test('leaving a fork screen stops the read, though its id has an alias by then', async () => {
  aliases.stub = 'real';
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<ReadAloudRuntime conversationId="stub" />); });
  await TestRenderer.act(async () => setState({ messageId: 'm', phase: 'playing' }));
  calls.length = 0;
  await TestRenderer.act(async () => setFocus(false));
  await TestRenderer.act(async () => r.unmount());
  expect(calls).toContain('stop for stub');
  expect(calls.some((c) => c.startsWith('hand over'))).toBe(false);
});

test('the pill says it is loading until a sound plays, and again while the next part is awaited', async () => {
  const r = await mount();
  const label = () => r.root.findAll((n) => n.type === 'Text').map((n) => n.props.children).join('|');
  await TestRenderer.act(async () => setState({ messageId: 'm', phase: 'loading' }));
  expect(label()).toBe('Loading voice');
  expect(r.root.findAll((n) => n.type === 'ActivityIndicator').length).toBeGreaterThan(0);
  expect(r.root.findAll((n) => n.props.accessibilityState?.busy === true).length).toBeGreaterThan(0);
  await TestRenderer.act(async () => setState({ phase: 'playing' }));
  expect(label()).toBe('Reading aloud');
  await TestRenderer.act(async () => setState({ phase: 'loading' }));
  expect(label()).toBe('Loading voice');
  r.unmount();
});

const flat = (style: unknown): Record<string, unknown> => Object.assign({}, ...[style].flat(Infinity).filter(Boolean) as object[]);

test('the pill is a block in the flow, not an overlay laid at a guessed height above the bottom', async () => {
  const r = await mount();
  await TestRenderer.act(async () => setState({ messageId: 'm', phase: 'playing' }));
  const styled = r.root.findAll((n) => typeof n.type === 'string' && n.props.style);
  expect(styled.length).toBeGreaterThan(0);
  for (const n of styled) {
    const st = flat(n.props.style);
    expect(st.position).toBeUndefined();
    expect(st.bottom).toBeUndefined();
    expect(st.zIndex).toBeUndefined();
  }
  r.unmount();
});

test('Stop is a filled square', async () => {
  const r = await mount();
  await TestRenderer.act(async () => setState({ messageId: 'm', phase: 'playing' }));
  const stop = r.root.findAll((n) => n.props.accessibilityLabel === 'Stop reading')[0]!;
  const square = stop.findAll((n) => n.type === 'View' && flat(n.props.style).width === 12)[0]!;
  expect(flat(square.props.style).backgroundColor).toBe('#000');
  expect(r.root.findAll((n) => n.type === 'Feather' && n.props.name === 'square')).toHaveLength(0);
  r.unmount();
});

test('a light or dark switch repaints the pill, the Stop square and the icons', async () => {
  const r = await mount();
  await TestRenderer.act(async () => setState({ messageId: 'm', phase: 'playing' }));
  const look = () => {
    const stop = r.root.findAll((n) => n.props.accessibilityLabel === 'Stop reading')[0]!;
    const pillNode = r.root.findAll((n) => n.props.accessibilityRole === 'summary')[0]!;
    return [
      flat(pillNode.props.style).backgroundColor,
      flat(stop.findAll((n) => n.type === 'View' && flat(n.props.style).width === 12)[0]!.props.style).backgroundColor,
      r.root.findAll((n) => n.type === 'Feather')[0]!.props.color,
    ];
  };
  expect(look()).toEqual(['#eee', '#000', '#999']);
  await TestRenderer.act(async () => setPalette(dark));
  expect(look()).toEqual(['#111', '#fff', '#aaa']);
  await TestRenderer.act(async () => setState({ phase: 'loading' }));
  expect(r.root.findAll((n) => n.type === 'ActivityIndicator')[0]!.props.color).toBe('#aaa');
  r.unmount();
});

test('the screen hands the covers the way to stop its voice while it is mounted', async () => {
  const r = await mount();
  expect(coverStops.filter((c) => c === 'bound')).toHaveLength(1);
  expect(coverStops.at(-1)).toBe('bound');
  await TestRenderer.act(async () => r.unmount());
  expect(coverStops.at(-1)).toBe('unbound');
});

test('at the largest text size the label gives way and Stop never does', async () => {
  const r = await mount();
  await TestRenderer.act(async () => setState({ messageId: 'm', phase: 'playing' }));
  const label = r.root.findAll((n) => n.type === 'Text')[0]!;
  expect(label.props).toMatchObject({ numberOfLines: 1, maxFontSizeMultiplier: 1.2 });
  expect(flat(label.props.style).flexShrink).toBe(1);
  const stop = r.root.findAll((n) => n.props.accessibilityLabel === 'Stop reading')[0]!;
  expect(flat(stop.props.style).flexShrink).toBe(0);
  const pillNode = r.root.findAll((n) => n.props.accessibilityRole === 'summary')[0]!;
  expect(flat(pillNode.props.style).maxWidth).toBe('100%');
  r.unmount();
});

test('the composer is told while the pill shows, and when it does not', async () => {
  const r = await mount();
  expect(shown.at(-1)).toBe(false);
  await TestRenderer.act(async () => setState({ messageId: 'm', phase: 'playing' }));
  expect(shown.at(-1)).toBe(true);
  await TestRenderer.act(async () => setFocus(false));
  expect(shown.at(-1)).toBe(false);
  await TestRenderer.act(async () => setFocus(true));
  expect(shown.at(-1)).toBe(true);
  await TestRenderer.act(async () => setState({ phase: 'idle' }));
  expect(shown.at(-1)).toBe(false);
  r.unmount();
});
