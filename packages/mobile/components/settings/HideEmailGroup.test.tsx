// Settings › Profile: the hide-my-email switch, off until turned on (users.hide_email).
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('@/components/settings/SettingsUI', () => ({
  SettingsGroup: host('SettingsGroup'),
  ToggleRow: host('ToggleRow'),
}));

const notices: string[] = [];
mock.module('@/lib/undoBar', () => ({ showNotice: (text: string) => { notices.push(text); } }));
let parked = false;
mock.module('@codecast/web/store/mutativeMiddleware', () => ({ isParkedDispatchError: () => parked }));
let reported = false;
mock.module('@codecast/web/lib/dispatchBinding', () => ({ wasDispatchFailureReported: () => reported }));

let storeState: any = {};
const listeners = new Set<() => void>();
const setStore = (next: any) => { storeState = { ...storeState, ...next }; listeners.forEach((l) => l()); };
const writes: boolean[] = [];
let refused = false;
let answer: unknown = null;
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
  notices.length = 0;
  parked = false;
  reported = false;
  refused = false;
  answer = null;
  listeners.clear();
  storeState = {
    currentUser: { _id: 'u1' },
    // The store paints currentUser in the same tick; a refused write puts the old value back after.
    setHideEmail: (enabled: boolean) => {
      writes.push(enabled);
      const before = storeState.currentUser;
      setStore({ currentUser: { _id: 'u1', ...(enabled ? { hide_email: true } : {}) } });
      if (refused) queueMicrotask(() => setStore({ currentUser: before }));
      return refused ? Promise.reject(new Error('no')) : Promise.resolve(answer);
    },
  };
});

async function mount() {
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<HideEmailGroup />); });
  const rows = () => r.root.findAll((n) => n.type === ('ToggleRow' as any));
  rows.footnote = () => r.root.findAll((n) => n.type === ('SettingsGroup' as any))[0].props.footnote as string | undefined;
  return rows;
}

const LABEL = 'Hide my email from teammates';

test('off when the field is absent, with the one line about team admins', async () => {
  const rows = await mount();
  expect(rows().map((n) => [n.props.label, n.props.value])).toEqual([[LABEL, false]]);
  expect(rows()[0].props.description).toBe('Team admins still see it on the team page. Text written before stays as it was, except task comments, project updates and plan notes.');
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

test('a refused write goes back and says so', async () => {
  refused = true;
  const rows = await mount();
  await TestRenderer.act(async () => { rows()[0].props.onValueChange(true); });
  expect(writes).toEqual([true]);
  expect(rows()[0].props.value).toBe(false);
  expect(notices).toEqual(["Couldn't save. Try again"]);
});

test('a write parked while offline says nothing: it is still delivered', async () => {
  refused = true;
  parked = true;
  const rows = await mount();
  await TestRenderer.act(async () => { rows()[0].props.onValueChange(true); });
  expect(notices).toEqual([]);
});

test('a refusal the app already told about is not said twice, and still goes back', async () => {
  refused = true;
  reported = true;
  const rows = await mount();
  await TestRenderer.act(async () => { rows()[0].props.onValueChange(true); });
  expect(rows()[0].props.value).toBe(false);
  expect(notices).toEqual([]);
});

test('turning it on says the name changed, with the new name', async () => {
  answer = { name: 'Teammate', name_changed: true };
  const rows = await mount();
  expect(rows.footnote()).toBeUndefined();
  await TestRenderer.act(async () => { rows()[0].props.onValueChange(true); });
  expect(rows.footnote()).toBe('Your name is now Teammate, because the old one came from your address');
});

test('turning it off says the name is back', async () => {
  answer = { name: 'mia', name_changed: true };
  setStore({ currentUser: { _id: 'u1', hide_email: true } });
  const rows = await mount();
  await TestRenderer.act(async () => { rows()[0].props.onValueChange(false); });
  expect(rows.footnote()).toBe('Your name is mia again');
});

test('no line when the name did not change, and none after a refused write', async () => {
  answer = { name: 'Mia', name_changed: false };
  const rows = await mount();
  await TestRenderer.act(async () => { rows()[0].props.onValueChange(true); });
  expect(rows.footnote()).toBeUndefined();
  refused = true;
  answer = { name: 'Teammate', name_changed: true };
  await TestRenderer.act(async () => { rows()[0].props.onValueChange(true); });
  expect(rows.footnote()).toBeUndefined();
});

test('the line goes at the next press', async () => {
  answer = { name: 'Teammate', name_changed: true };
  const rows = await mount();
  await TestRenderer.act(async () => { rows()[0].props.onValueChange(true); });
  expect(rows.footnote()).toBeDefined();
  answer = { name: 'Teammate', name_changed: false };
  await TestRenderer.act(async () => { rows()[0].props.onValueChange(true); });
  expect(rows.footnote()).toBeUndefined();
});

test('two quick presses: the first answer, arriving after the second press, says nothing', async () => {
  const gates: ((v: unknown) => void)[] = [];
  setStore({ setHideEmail: () => new Promise((r) => gates.push(r)) });
  const rows = await mount();
  await TestRenderer.act(async () => { rows()[0].props.onValueChange(true); });
  await TestRenderer.act(async () => { rows()[0].props.onValueChange(false); });
  await TestRenderer.act(async () => { gates[0]({ name: 'Teammate', name_changed: true }); });
  expect(rows.footnote()).toBeUndefined();
  await TestRenderer.act(async () => { gates[1]({ name: 'mia', name_changed: true }); });
  expect(rows.footnote()).toBe('Your name is mia again');
});
