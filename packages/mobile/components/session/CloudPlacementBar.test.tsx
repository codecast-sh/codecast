// The phone's bar for a cloud start that was refused or went elsewhere, driven
// against the real store: one press starts the session on the machine named,
// a refused press brings the buttons back, and a viewer who may not start it
// reads why and gets no button.
import { afterEach, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('react-native', () => ({
  View: host('View'), TouchableOpacity: host('TouchableOpacity'), Platform: { OS: 'ios' },
  StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1 },
}));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const palette = new Proxy({}, { get: (_t, k) => `color:${String(k)}` });
mock.module('@/constants/Theme', () => ({ themedStyles: (build: (t: unknown) => unknown) => build(palette), useTheme: () => palette, Spacing: { sm: 8, md: 12 } }));
mock.module('expo-haptics', () => ({ impactAsync: () => {}, ImpactFeedbackStyle: { Light: 'l' } }));
mock.module('@expo/vector-icons/FontAwesome', () => ({ default: host('Icon') }));
const names: Record<string, string> = { a: 'Linux A', b: 'Linux B', c: 'Worker 1' };
const byId = new Map(Object.entries(names).map(([device_id, display_name]) => [device_id, { device_id, display_name, label: '', platform: 'linux', is_remote: true }]));
mock.module('@/components/DevicesSection', () => ({ useDevices: () => ({ devices: [...byId.values()], byId, loaded: true }) }));

type Rendered = import('react-test-renderer').ReactTestRenderer;
type Node = import('react-test-renderer').ReactTestInstance;
let TestRenderer: typeof import('react-test-renderer');
let CloudPlacementBar: typeof import('./CloudPlacementBar').CloudPlacementBar;
let useInboxStore: typeof import('@codecast/web/store/inboxStore').useInboxStore;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  TestRenderer = await import('react-test-renderer');
  ({ useInboxStore } = await import('@codecast/web/store/inboxStore'));
  ({ CloudPlacementBar } = await import('./CloudPlacementBar'));
});

const sent: unknown[][] = [];
let answer: () => Promise<unknown> = () => Promise.resolve();
let mounted: Rendered | null = null;
beforeEach(() => {
  sent.length = 0;
  answer = () => Promise.resolve();
  useInboxStore.setState({ currentUser: { _id: 'me' }, convCommand: (...args: unknown[]) => { sent.push(args); return answer(); } } as never);
});
afterEach(() => { TestRenderer.act(() => mounted?.unmount()); mounted = null; });

const base = { token: 't', host_id: 'i-a', host_device_id: 'a', steps: [{ step: 'host', at: 0 }], started_at: 0, lines: [], at: 1 };
const refused = {
  user_id: 'me', cloud_placement: 'pending', owner_device_id: 'a', session_error: 'Linux A has no room for another session',
  cloud_placement_progress: { ...base, failed_at: 2, no_room: { why: '2.0 GB of memory free', rooms: [{ host_id: 'i-b', host_device_id: 'b', free_gb: 12 }, { host_id: 'i-c', host_device_id: 'c' }, { host_id: 'i-d' }] } },
};
function show(row: Record<string, unknown>) {
  TestRenderer.act(() => {
    useInboxStore.setState({ sessions: { conv: { _id: 'conv', ...row } } } as never);
    mounted ??= TestRenderer.create(<CloudPlacementBar conversationId="conv" />);
  });
  return mounted!;
}
const textOf = (n: Node): string => n.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');
const buttons = (r: Rendered) => r.root.findAll((n) => String(n.type) === 'TouchableOpacity');
const labels = (r: Rendered) => buttons(r).map(textOf);
const press = (b: Node) => TestRenderer.act(async () => { b.props.onPress(); });

test('a refused start says why and starts on the machine pressed', async () => {
  const r = show(refused);
  expect(textOf(r.root)).toContain('Linux A has no room for another session');
  expect(labels(r)).toEqual(['Start on Linux B12 GB free', 'Start on Worker 1', 'Try again']);
  await press(buttons(r)[0]!);
  expect(sent).toEqual([['conv', 'resumeSession', { device_id: 'b' }]]);
  expect(labels(r)).toEqual([]);
  // Refused there too: that refusal offers its own machines.
  show({ ...refused, cloud_placement_progress: { ...refused.cloud_placement_progress, at: 9, failed_at: 9 } });
  expect(labels(r)).toHaveLength(3);
});

test('a press the server refuses brings the buttons back', async () => {
  answer = () => Promise.reject(new Error('not authorized'));
  const r = show(refused);
  await press(buttons(r)[2]!);
  expect(sent).toEqual([['conv', 'resumeSession', undefined]]);
  expect(labels(r)).toHaveLength(3);
});

test('someone who may not start the session reads why and gets no button', () => {
  const r = show({ ...refused, user_id: 'other' });
  expect(textOf(r.root)).toContain('no room');
  expect(labels(r)).toEqual([]);
});

test('a session placed elsewhere keeps its line while it runs there, and only then', () => {
  const cloud_placement_progress = { ...base, host_id: 'i-b', host_device_id: 'b', moved_from: { host_id: 'i-a', host_device_id: 'a', why: 'swap full' }, placed_at: 5 };
  const r = show({ owner_device_id: 'b', cloud_placement_progress });
  expect(textOf(r.root)).toBe('Linux B instead of Linux A · swap full');
  show({ owner_device_id: 'c', cloud_placement_progress });
  expect(r.toJSON()).toBeNull();
});
