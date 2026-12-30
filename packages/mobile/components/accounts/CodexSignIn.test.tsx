// The phone's Codex sign-in ends the login in use on every machine that has
// it: a token that ran out offers another check, and nothing signs in over a
// login or an API key before the alert is confirmed.
// Run: cd packages/mobile && bun test components/accounts/CodexSignIn.test.tsx
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('react-native', () => ({ View: host('View'), TouchableOpacity: host('TouchableOpacity'), ActivityIndicator: host('ActivityIndicator'), StyleSheet: { create: (s: unknown) => s } }));
mock.module('expo-web-browser', () => ({ openBrowserAsync: async () => ({}) }));
mock.module('@expo/vector-icons/FontAwesome', () => ({ default: host('FontAwesome') }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
mock.module('@/constants/Theme', () => ({ Spacing: {}, themedStyles: (f: (t: unknown) => unknown) => f({}), useTheme: () => ({}) }));
mock.module('@/lib/clipboard', () => ({ copyToClipboard: async () => {} }));
type Button = { text: string; style?: string; onPress?: () => void };
const alerts: { title: string; message: string; buttons: Button[] }[] = [];
mock.module('@/lib/popups', () => ({ appAlert: (title: string, message: string, buttons: Button[]) => void alerts.push({ title, message, buttons }) }));

const sent: { op: string; device_code?: boolean; replaces?: string }[] = [];
let changed: Record<string, unknown> | null = null;
let login: Record<string, unknown> = {};
let convexReact: Record<string, unknown> = {};
try { convexReact = await import('convex/react'); } catch { /* the mock below is all the hook reads */ }
mock.module('convex/react', () => ({
  ...convexReact,
  useMutation: () => async (a: { op: string; device_code?: boolean; replaces?: string }) => { sent.push({ op: a.op, device_code: a.device_code, replaces: a.replaces }); return { command_id: `${a.op}${sent.length}` }; },
  useQuery: (_ref: unknown, args: { command_id?: string } | 'skip') =>
    args === 'skip' || !args?.command_id ? undefined : args.command_id.startsWith('check') ? { state: 'done', ...login } : changed ? { state: 'done', ...changed } : { state: 'pending' },
}));

let TestRenderer: typeof import('react-test-renderer');
let CodexSignIn: typeof import('./CodexSignIn').CodexSignIn;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  TestRenderer = await import('react-test-renderer');
  ({ CodexSignIn } = await import('./CodexSignIn'));
});
beforeEach(() => { sent.length = 0; alerts.length = 0; changed = null; });

async function open(state: Record<string, unknown>) {
  login = state;
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<CodexSignIn device={{ device_id: 'd1', label: 'MacBook', online: true } as any} />); });
  await TestRenderer.act(async () => {});
  const find = (id: string) => r.root.findAll((n) => n.type === ('TouchableOpacity' as any) && n.props.testID === id)[0];
  const press = (id: string) => TestRenderer.act(async () => { find(id).props.onPress(); });
  return { find, press, text: JSON.stringify(r.toJSON()), done: () => TestRenderer.act(async () => r.unmount()) };
}
const starts = () => sent.filter((s) => s.op === 'start');
const answer = (i: number) => TestRenderer.act(async () => { alerts.at(-1)!.buttons[i].onPress?.(); });

test('token run out: Codex renews it, and Check again is the button', async () => {
  const p = await open({ login: 'expired' });
  expect(p.text).toContain('Codex renews it the next time it is used there');
  expect(p.text).not.toContain('expired');
  expect(p.find('codex-sign-in')).toBeUndefined();
  await p.press('codex-recheck');
  expect(sent.map((s) => s.op)).toEqual(['check', 'check']);
  await p.done();
});

test('the way out: the alert says what ends, and only its confirm signs in', async () => {
  const p = await open({ login: 'expired' });
  await p.press('codex-sign-in-again');
  expect(alerts[0].message).toContain('Every machine that has it');
  await answer(0);
  expect(starts()).toEqual([]);
  await answer(1);
  expect(starts()).toEqual([{ op: 'start', device_code: true, replaces: 'login' }]);
  await p.done();
});

test('an API key: the alert says what changes first', async () => {
  const p = await open({ login: 'signed_out', detail: 'Codex there uses an API key.' });
  await p.press('codex-sign-in');
  expect(starts()).toEqual([]);
  expect(alerts[0].message).toContain('API key → ChatGPT plan');
  await answer(1);
  expect(starts()).toHaveLength(1);
  await p.done();
});

test('no login: one press signs in', async () => {
  const p = await open({ login: 'signed_out' });
  await p.press('codex-sign-in');
  expect(alerts).toEqual([]);
  expect(starts().map((s) => s.replaces)).toEqual(['none']);
  await p.done();
});

test('signed in elsewhere since the check: the press starts nothing, and the alert comes before the next start', async () => {
  changed = { login: 'expired' };
  const p = await open({ login: 'signed_out' });
  await p.press('codex-sign-in');
  await TestRenderer.act(async () => {});
  expect(p.find('codex-sign-in')).toBeUndefined();
  await p.press('codex-sign-in-again');
  expect(starts().map((s) => s.replaces)).toEqual(['none']);
  await answer(1);
  expect(starts().map((s) => s.replaces)).toEqual(['none', 'login']);
  await p.done();
});

test('a machine that could not say is asked again, never signed in', async () => {
  for (const login of ['unreachable', 'disabled']) {
    const p = await open({ login, detail: 'no answer' });
    expect(p.find('codex-sign-in')).toBeUndefined();
    expect(p.find('codex-recheck')).toBeDefined();
    await p.done();
  }
  expect(starts()).toEqual([]);
});
