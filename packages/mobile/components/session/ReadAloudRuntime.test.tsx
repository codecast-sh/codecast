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
}));
mock.module('convex/react', () => ({ useConvex: () => ({ id: 'client' }) }));
mock.module('@expo/vector-icons', () => ({ Feather: host('Feather') }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
mock.module('@/constants/Theme', () => ({ Theme: { textMuted: '#999', text: '#000', bgAlt: '#eee', border: '#ccc' } }));
mock.module('@/lib/popups', () => ({ appAlert: (t: string) => void alerts.push(t) }));
mock.module('@/lib/calls/callManager', () => ({ subscribeCall: () => () => {} }));
mock.module('@/lib/recorder', () => ({ subscribeRecorder: () => () => {} }));
mock.module('@codecast/web/store/inboxStore', () => ({
  useInboxStore: (selector: (s: unknown) => unknown) =>
    React.useSyncExternalStore((l) => (userListeners.add(l), () => userListeners.delete(l)), () => selector({ currentUser: on ? { read_aloud: 'on' } : {} })),
}));
mock.module('@/lib/readAloud/player', () => ({
  bindReadAloudConvex: () => {
    calls.push('bind');
    return () => calls.push('release');
  },
  readAloudBusy: () => null,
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
