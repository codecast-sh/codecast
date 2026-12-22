// The conversation screen's Read aloud runtime: a screen under a pushed one
// stays mounted, so losing focus counts as leaving (the voice stops, no new
// reply is read, no pill), and screens that stack share the client.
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
let state = { messageId: null as string | null, phase: 'idle', voice: null, queued: 0, error: null as string | null };
const stateListeners = new Set<() => void>();
const setState = (next: Partial<typeof state>) => {
  state = { ...state, ...next };
  stateListeners.forEach((l) => l());
};
const alerts: string[] = [];
let appState = 'active';
const appListeners = new Set<(s: string) => void>();
let messages: Array<{ _id: string; role: string; timestamp: number; content: string }> = [];
const enqueued: string[] = [];

mock.module('react-native', () => ({
  AppState: {
    get currentState() {
      return appState;
    },
    addEventListener: (_: string, l: (s: string) => void) => (appListeners.add(l), { remove: () => appListeners.delete(l) }),
  },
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
mock.module('@codecast/web/hooks/useReplyTurn', () => ({ useReplyTurn: () => 'over' }));
mock.module('@codecast/web/lib/readAloud/tailSig', () => ({ tailSig: (rows: unknown[] | undefined) => (rows ?? []).length }));
mock.module('@codecast/web/store/inboxStore', () => ({
  isConvexId: () => true,
  useInboxStore: Object.assign((selector: (s: unknown) => unknown) => selector({ currentUser: { read_aloud: 'auto' }, messages: { c1: messages } }), { getState: () => ({ messages: { c1: messages } }) }),
}));
mock.module('@/lib/readAloud/player', () => ({
  bindReadAloudConvex: () => {
    calls.push('bind');
    return () => calls.push('release');
  },
  enqueueReadAloud: (req: { messageId: string }) => void (calls.push('enqueue'), enqueued.push(req.messageId)),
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
  appState = 'active';
  appListeners.clear();
  messages = [];
  enqueued.length = 0;
  calls.length = 0;
  alerts.length = 0;
  state = { messageId: null, phase: 'idle', voice: null, queued: 0, error: null };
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

const until = async (cond: () => boolean, label: string, ms = 8000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for: ${label}`);
    await TestRenderer.act(async () => { await new Promise((r) => setTimeout(r, 50)); });
  }
};

test('a reply that arrived while the app was in the background is read when the app is back', async () => {
  const r = await mount();
  await TestRenderer.act(async () => { await new Promise((res) => setTimeout(res, 50)); });
  appState = 'background';
  messages = [{ _id: 'm1', role: 'assistant', timestamp: Date.now() + 10, content: 'Done while you were away.' }];
  await TestRenderer.act(async () => r.update(<ReadAloudRuntime conversationId="c1" />));
  await TestRenderer.act(async () => { await new Promise((res) => setTimeout(res, 2200)); });
  expect(enqueued).toEqual([]);
  appState = 'active';
  await TestRenderer.act(async () => appListeners.forEach((l) => l('active')));
  await until(() => enqueued.length > 0, 'the waiting reply is read');
  expect(enqueued).toEqual(['m1']);
  r.unmount();
});
