// Settings › Profile: the hide-my-email switch, off until turned on (users.hide_email).
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('@/components/settings/SettingsUI', () => ({
  SettingsGroup: host('SettingsGroup'),
  ToggleRow: host('ToggleRow'),
}));

let storeState: any = {};
const listeners = new Set<() => void>();
const setStore = (next: any) => { storeState = { ...storeState, ...next }; listeners.forEach((l) => l()); };
const writes: boolean[] = [];
let refused = false;
mock.module('@codecast/web/store/inboxStore', () => {
  const useInboxStore = (selector: (s: any) => unknown) =>
    React.useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => selector(storeState));
  return { useInboxStore };
});

let TestRenderer: typeof import('react-test-renderer');
let HideEmailGroup: typeof import('./HideEmailGroup').HideEmailGroup;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ HideEmailGroup } = await import('./HideEmailGroup'));
});
beforeEach(() => {
  writes.length = 0;
  refused = false;
  listeners.clear();
  storeState = {
    currentUser: { _id: 'u1' },
    // The store paints currentUser in the same tick; a refused write puts the old value back after.
    setHideEmail: (enabled: boolean) => {
      writes.push(enabled);
      const before = storeState.currentUser;
      setStore({ currentUser: { _id: 'u1', ...(enabled ? { hide_email: true } : {}) } });
      if (refused) queueMicrotask(() => setStore({ currentUser: before }));
    },
  };
});

async function mount() {
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<HideEmailGroup />); });
  return () => r.root.findAll((n) => n.type === ('ToggleRow' as any));
}

const LABEL = 'Hide my email from teammates';

test('off when the field is absent, with the one line about team admins', async () => {
  const rows = await mount();
  expect(rows().map((n) => [n.props.label, n.props.value])).toEqual([[LABEL, false]]);
  expect(rows()[0].props.description).toBe('Team admins still see it on the team page.');
});

test('on when the field is true', async () => {
  setStore({ currentUser: { _id: 'u1', hide_email: true } });
  const rows = await mount();
  expect(rows()[0].props.value).toBe(true);
});

test('a press writes true and paints at once, a press back writes false', async () => {
  const rows = await mount();
  await TestRenderer.act(async () => { rows()[0].props.onValueChange(true); });
  expect(writes).toEqual([true]);
  expect(rows()[0].props.value).toBe(true);
  await TestRenderer.act(async () => { rows()[0].props.onValueChange(false); });
  expect(writes).toEqual([true, false]);
  expect(rows()[0].props.value).toBe(false);
});

test('a refused write goes back', async () => {
  refused = true;
  const rows = await mount();
  await TestRenderer.act(async () => { rows()[0].props.onValueChange(true); });
  expect(writes).toEqual([true]);
  expect(rows()[0].props.value).toBe(false);
});
