// Settings › Profile: continue stalled sessions, off until turned on (users.auto_continue_stalled).
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('@/components/settings/SettingsUI', () => ({
  SettingsGroup: host('SettingsGroup'),
  ToggleRow: host('ToggleRow'),
}));

const alerts: { title: string; message?: string; buttons: { text: string; style?: string; onPress?: () => void }[] }[] = [];
mock.module('@/lib/popups', () => ({ appAlert: (title: string, message: string, buttons: any[]) => { alerts.push({ title, message, buttons }); } }));

let storeState: any = {};
const listeners = new Set<() => void>();
const setStore = (next: any) => { storeState = { ...storeState, ...next }; listeners.forEach((l) => l()); };
const writes: boolean[] = [];
mock.module('@codecast/web/store/inboxStore', () => {
  const useInboxStore = (selector: (s: any) => unknown) =>
    React.useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => selector(storeState));
  return { useInboxStore };
});

let TestRenderer: typeof import('react-test-renderer');
let AutoContinueGroup: typeof import('./AutoContinueGroup').AutoContinueGroup;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ AutoContinueGroup } = await import('./AutoContinueGroup'));
});
beforeEach(() => {
  writes.length = 0;
  alerts.length = 0;
  listeners.clear();
  storeState = {
    currentUser: { _id: 'u1' },
    setAutoContinueStalled: (enabled: boolean) => {
      writes.push(enabled);
      setStore({ currentUser: { _id: 'u1', ...(enabled ? { auto_continue_stalled: true } : {}) } });
    },
  };
});

async function mount() {
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<AutoContinueGroup />); });
  return () => r.root.findAll((n) => n.type === ('ToggleRow' as any));
}

test('off by default, and turning it on asks first', async () => {
  const rows = await mount();
  expect(rows().map((n) => [n.props.label, n.props.value])).toEqual([['Continue stalled sessions', false]]);
  await TestRenderer.act(async () => { rows()[0].props.onValueChange(true); });
  expect(writes).toEqual([]);
  expect(alerts[0].buttons.map((b) => b.text)).toEqual(['Not now', 'Turn on']);
  await TestRenderer.act(async () => { alerts[0].buttons[1].onPress!(); });
  expect(writes).toEqual([true]);
  expect(rows()[0].props.value).toBe(true);
});

test('turning it off is one press', async () => {
  setStore({ currentUser: { _id: 'u1', auto_continue_stalled: true } });
  const rows = await mount();
  await TestRenderer.act(async () => { rows()[0].props.onValueChange(false); });
  expect(alerts).toEqual([]);
  expect(writes).toEqual([false]);
  expect(rows()[0].props.value).toBe(false);
});
