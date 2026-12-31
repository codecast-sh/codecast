// The phone's list of moves over stand-ins for React Native, with its feed
// stubbed. Proves: an action on a batch names every session it touches before
// it acts, a session already handed over is not among them, and a move that
// frees a machine opens its review instead of running again.
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { tActive } from '@codecast/shared/i18n';
import { landedStage } from '@codecast/shared/contracts/moveRehearsal';

const host = (name: string) => name;
mock.module('react-native', () => ({ View: host('View'), Text: host('Text'), ScrollView: host('ScrollView'), StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1 } }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const palette = new Proxy({}, { get: (_t, k) => `color:${String(k)}` });
mock.module('@/constants/Theme', () => ({ Spacing: { lg: 16 }, useTheme: () => palette, themedStyles: (build: (t: unknown) => unknown) => build(palette) }));
mock.module('@/components/objects/ObjectParts', () => ({ ActionButton: host('ActionButton'), LinkRow: host('LinkRow'), ObjectMissing: host('ObjectMissing'), SectionLabel: host('SectionLabel'), objectStyles: {} }));
type Button = { text?: string; onPress?: () => void };
let alerts: Array<{ title: string; body?: string; buttons: Button[] }> = [];
mock.module('@/lib/popups', () => ({ appAlert: (title: string, body: string | undefined, buttons: Button[]) => alerts.push({ title, body, buttons }) }));
let pushed: string[] = [];
mock.module('expo-router', () => ({ router: { push: (to: string) => pushed.push(to) } }));

let batches: unknown[] | null = null;
let done: string[] = [];
const store = {
  machineRoster: [],
  cancelResourceOffload: async (id: string) => { done.push(`cancel ${id}`); },
  retryMigrationBatch: async (id: string) => { done.push(`again ${id}`); },
};
mock.module('@codecast/web/hooks/useDeviceMoveStatus', () => ({ useMoveBatches: () => batches, useDeviceMoveStatus: () => ({ phase: 'idle' }) }));
mock.module('@codecast/web/hooks/useI18n', () => ({ useT: () => tActive }));
mock.module('@codecast/web/store/inboxStore', () => ({ useInboxStore: Object.assign((pick: (s: typeof store) => unknown) => pick(store), { getState: () => store }) }));

let TestRenderer: typeof import('react-test-renderer');
let MoveBatches: typeof import('./MoveBatches').MoveBatches;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  TestRenderer = await import('react-test-renderer');
  ({ MoveBatches } = await import('./MoveBatches'));
});
beforeEach(() => { alerts = []; done = []; pushed = []; });

const row = (id: string, over: Record<string, unknown>) => ({ migration_id: `m-${id}`, conversation_id: id, title: `Session ${id}`, short_id: id, from_device_id: 'lap top', to_device_id: 'box', status: 'queued', stage: null, error: null, ...over });
const batch = (rows: unknown[], over: Record<string, unknown> = {}) => ({ batch_id: 'mg-1', to_device_id: 'box', created_at: 1, cancelled_at: null, failed: 0, state: 'running', rows, ...over });
function render() {
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(<MoveBatches />); });
  return r.root;
}
const byId = (root: import('react-test-renderer').ReactTestInstance, id: string) => root.findAll((n) => n.props.testID === id && typeof n.type === 'string');

test('Cancel names the sessions it stops, and acts only once confirmed', () => {
  batches = [batch([row('a', { status: 'waiting_idle' }), row('b', {}), row('c', { status: 'transferring' })])];
  byId(render(), 'move-cancel-mg-1')[0].props.onPress();
  expect(alerts[0].body).toBe('Session a\nSession b');
  expect(alerts[0].buttons[0].onPress).toBeUndefined();
  expect(done).toEqual([]);
  alerts[0].buttons[1].onPress!();
  expect(done).toEqual(['cancel mg-1']);
});

test('Run again names what it runs, without a session already handed over, which opens from its row', () => {
  batches = [batch([row('a', { status: 'failed', error: 'pull failed' }), row('b', { status: 'cancelled' }), row('c', { status: 'failed', handed_off: true })], { state: 'partial', failed: 2 })];
  const root = render();
  byId(root, 'move-again-mg-1')[0].props.onPress();
  expect(alerts[0].body).toBe('Session a\nSession b');
  alerts[0].buttons[1].onPress!();
  expect(done).toEqual(['again mg-1']);
  byId(root, 'move-session-c')[0].props.onPress();
  expect(pushed).toEqual(['/session/c']);
});

test('a failed move off a busy machine opens its review', () => {
  batches = [batch([row('a', { status: 'failed' })], { state: 'failed', failed: 1, resource_offload: {} })];
  const root = render();
  expect(byId(root, 'move-again-mg-1')).toHaveLength(0);
  byId(root, 'move-review-mg-1')[0].props.onPress();
  expect(pushed).toEqual(['/offload/lap%20top']);
});

test('a session that landed without starting says so instead of done', () => {
  batches = [batch([row('a', { status: 'done', stage: landedStage('box', false) }), row('b', { status: 'done', stage: 'running on the destination' })], { state: 'done' })];
  const root = render();
  expect(byId(root, 'move-session-a')[0].props).toMatchObject({ icon: 'clock-o', meta: undefined });
  expect(byId(root, 'move-session-b')[0].props).toMatchObject({ icon: 'check-circle', meta: 'done' });
  expect(root.findAll((n) => (n.type as unknown) === 'Text').map((n) => n.props.children)).toEqual(['Moved to the other machine · not started there yet, a message starts it']);
});

test('a session that waits for a machine that is off says so under its row', () => {
  batches = [batch([row('a', { waiting_on: 'Box is switched off on purpose' }), row('b', { status: 'transferring', stage: 'copying', waiting_on: 'stale' })])];
  const said = render().findAll((n) => typeof n.type === 'string' && typeof n.props.children === 'string').map((n) => n.props.children);
  expect(said).toContain('Box is switched off on purpose');
  expect(said).toContain('copying');
  expect(said).not.toContain('stale');
});
