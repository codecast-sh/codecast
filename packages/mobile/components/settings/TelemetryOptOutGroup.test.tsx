// Settings › Profile › Privacy: the telemetry opt-out switch, off until turned on (users.telemetry_opt_out).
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
mock.module('@codecast/web/store/inboxStore', () => {
  const useInboxStore = (selector: (s: any) => unknown) =>
    React.useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => selector(storeState));
  return { useInboxStore };
});

let TestRenderer: typeof import('react-test-renderer');
let TelemetryOptOutGroup: typeof import('./TelemetryOptOutGroup').TelemetryOptOutGroup;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ TelemetryOptOutGroup } = await import('./TelemetryOptOutGroup'));
});
beforeEach(() => {
  writes.length = 0;
  listeners.clear();
  storeState = {
    currentUser: { _id: 'u1' },
    setTelemetryOptOut: (enabled: boolean) => {
      writes.push(enabled);
      setStore({ currentUser: { _id: 'u1', ...(enabled ? { telemetry_opt_out: true } : {}) } });
    },
  };
});

async function mount() {
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<TelemetryOptOutGroup />); });
  return () => r.root.findAll((n) => n.type === ('ToggleRow' as any));
}

test('off by default, and the row says what stays on', async () => {
  const rows = await mount();
  expect(rows().map((n) => [n.props.label, n.props.value])).toEqual([['Turn off telemetry', false]]);
  expect(rows()[0].props.description).toBe('Sync, heartbeats and anything the product needs to work stay on.');
});

test('the switch writes true, then false', async () => {
  const rows = await mount();
  await TestRenderer.act(async () => { rows()[0].props.onValueChange(true); });
  expect(writes).toEqual([true]);
  expect(rows()[0].props.value).toBe(true);
  await TestRenderer.act(async () => { rows()[0].props.onValueChange(false); });
  expect(writes).toEqual([true, false]);
  expect(rows()[0].props.value).toBe(false);
});

test('a person who already opted out sees it on', async () => {
  setStore({ currentUser: { _id: 'u1', telemetry_opt_out: true } });
  const rows = await mount();
  expect(rows()[0].props.value).toBe(true);
});
