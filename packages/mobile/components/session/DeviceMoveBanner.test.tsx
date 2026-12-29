// The phone's banner for a session moving between machines, drawn over host
// stand-ins for React Native with the shared hook stubbed (web's
// deviceMoveStrip.mount.test covers what the hook says). Proves: it names the
// step and the clock, Move now asks before it cuts the turn, Cancel and Try
// again act, a failed move off a busy machine opens its review instead, and nothing is drawn when no move is under way.
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { tActive } from '@codecast/shared/i18n';

const host = (name: string) => name;
mock.module('react-native', () => ({ View: host('View'), Text: host('Text'), Pressable: host('Pressable'), StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1 } }));
mock.module('@expo/vector-icons/FontAwesome', () => ({ default: host('Icon') }));
mock.module('expo-haptics', () => ({ impactAsync: () => {}, ImpactFeedbackStyle: { Light: 'light' } }));
let pushed: string[] = [];
mock.module('expo-router', () => ({ router: { push: () => {} } }));
mock.module('@/lib/links', () => ({ openAppRoute: (_to: unknown, route: string) => pushed.push(route), openLink: async () => {} }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const palette = new Proxy({}, { get: (_t, k) => `color:${String(k)}` });
mock.module('@/constants/Theme', () => ({ Spacing: { md: 12 }, useTheme: () => palette, themedStyles: (build: (t: unknown) => unknown) => build(palette) }));
type Button = { text?: string; onPress?: () => void };
let alerts: Array<{ title: string; body?: string; buttons: Button[] }> = [];
mock.module('@/lib/popups', () => ({ appAlert: (title: string, body: string | undefined, buttons: Button[]) => alerts.push({ title, body, buttons }) }));

const NOW = 1_000_000;
let move: Record<string, unknown> = {};
mock.module('@codecast/web/hooks/useDeviceMoveStatus', () => ({ useDeviceMoveStatus: () => move }));
mock.module('@codecast/web/hooks/useCoarseNow', () => ({ useCoarseNow: () => NOW }));
mock.module('@codecast/web/hooks/useI18n', () => ({ useT: () => tActive }));

let TestRenderer: typeof import('react-test-renderer');
let DeviceMoveBanner: typeof import('./DeviceMoveBanner').DeviceMoveBanner;
let done: string[] = [];

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ DeviceMoveBanner } = await import('./DeviceMoveBanner'));
});
beforeEach(() => { alerts = []; done = []; pushed = []; });

type Node = import('react-test-renderer').ReactTestInstance;
const textOf = (n: Node): string => n.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');
const byId = (root: Node, id: string) => root.findAll((n) => n.props.testID === id && typeof n.type === 'string');
function render() {
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(<DeviceMoveBanner conversationId="c1" />); });
  return r.root;
}
const waiting = () => ({
  phase: 'restarting', stage: { label: 'Moving to Main Mac · waiting for this turn', tone: 'active' }, startedAt: NOW - 10_000, step: 0,
  waitEndsAt: NOW + 49_000, waitInterrupts: false, retry: () => {},
  cancel: () => done.push('cancel'), moveNow: { key: 'mg-1:1', dest: 'Main Mac', run: () => done.push('now') },
});

test('waiting for the turn: the step, the time left, and Move now only after its review', () => {
  move = waiting();
  const root = render();
  expect(textOf(root)).toContain('waiting for this turn');
  expect(textOf(root)).toContain('49s left');
  expect(root.findAll((n) => typeof n.type === 'string' && n.props.accessibilityState?.selected).map((n) => n.props.accessibilityLabel)).toEqual(['Prepare']);
  byId(root, 'device-move-now')[0].props.onPress();
  expect(done).toEqual([]);
  expect(alerts[0].title).toBe('Move now');
  expect(alerts[0].body).toContain('Running turn: Interrupted now');
  expect(alerts[0].buttons.map((b) => b.text)).toEqual(['Keep waiting', 'Interrupt and move']);
  expect(alerts[0].buttons[0].onPress).toBeUndefined();
  alerts[0].buttons[1].onPress!();
  expect(done).toEqual(['now']);
});

test('Cancel acts on the press, and a move whose runner cannot skip the wait offers only that', () => {
  move = { ...waiting(), moveNow: undefined };
  const root = render();
  expect(byId(root, 'device-move-now')).toHaveLength(0);
  byId(root, 'device-move-cancel')[0].props.onPress();
  expect(done).toEqual(['cancel']);
});

test('a session its destination did not start offers to start it there', () => {
  move = { phase: 'failed', stage: null, failure: 'Main Mac did not start the session', startedAt: null, retry: () => done.push('restart'), retryLabel: 'Restart there' };
  const root = render();
  expect(textOf(root)).toContain('Restart there');
  expect(textOf(root)).not.toContain('Try again');
  byId(root, 'device-move-retry')[0].props.onPress();
  expect(done).toEqual(['restart']);
});

test('a failed move with no retry of its own opens its review, or the list of moves when it was one of several', () => {
  const failed = { phase: 'failed', stage: null, failure: 'Move to Main Mac failed', startedAt: null };
  move = { ...failed, page: { href: '/resources?offload=box', label: 'Review' } };
  const root = render();
  expect(byId(root, 'device-move-retry')).toHaveLength(0);
  byId(root, 'device-move-page')[0].props.onPress();
  expect(pushed).toEqual(['/offload/box']);
  move = { ...failed, page: { href: '/settings/migrate', label: 'All sessions' } };
  byId(render(), 'device-move-page')[0].props.onPress();
  expect(pushed).toEqual(['/offload/box', '/moves']);
});

test('a failed move gives its reason and Try again; no move draws nothing', () => {
  move = { phase: 'failed', stage: null, failure: 'Move to Main Mac failed · worktree pull failed', startedAt: null, retry: () => done.push('retry') };
  const root = render();
  expect(textOf(root)).toContain('worktree pull failed');
  byId(root, 'device-move-retry')[0].props.onPress();
  expect(done).toEqual(['retry']);
  move = { phase: 'idle', stage: null, failure: null, startedAt: null, retry: () => {} };
  expect(textOf(render())).toBe('');
});
