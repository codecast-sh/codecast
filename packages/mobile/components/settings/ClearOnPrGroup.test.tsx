// Settings › Profile › Inbox: the clear-on-pr switches over one stored mode. The
// second is drawn only while the first is on, and turning the first off writes null.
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
const writes: (string | null)[] = [];
mock.module('@codecast/web/store/inboxStore', () => {
  const useInboxStore = (selector: (s: any) => unknown) =>
    React.useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => selector(storeState));
  return { useInboxStore };
});

let TestRenderer: typeof import('react-test-renderer');
let ClearOnPrGroup: typeof import('./ClearOnPrGroup').ClearOnPrGroup;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ ClearOnPrGroup } = await import('./ClearOnPrGroup'));
});
beforeEach(() => {
  writes.length = 0;
  listeners.clear();
  storeState = {
    currentUser: { _id: 'u1' },
    setClearSessionsOnPr: (mode: string | null) => {
      writes.push(mode);
      setStore({ currentUser: { _id: 'u1', ...(mode ? { clear_sessions_on_pr: mode } : {}) } });
    },
  };
});

async function mount() {
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<ClearOnPrGroup />); });
  const rows = () => r.root.findAll((n) => n.type === ('ToggleRow' as any));
  const row = (prefix: string) => rows().find((n) => String(n.props.label).startsWith(prefix));
  return { rows, row };
}

const MERGE = 'Close sessions that committed to a pull request once it merges';
const CLOSE = 'Also when it closes';

test('off by default: one switch, the second is not drawn', async () => {
  const m = await mount();
  expect(m.rows().map((n) => [n.props.label, n.props.value])).toEqual([[MERGE, false]]);
});

test('the first switch writes merged and brings the second in; the second widens it', async () => {
  const m = await mount();
  await TestRenderer.act(async () => { m.row(MERGE)!.props.onValueChange(true); });
  expect(writes).toEqual(['merged']);
  expect(m.row(CLOSE)!.props.value).toBe(false);
  await TestRenderer.act(async () => { m.row(CLOSE)!.props.onValueChange(true); });
  expect(writes).toEqual(['merged', 'merged_or_closed']);
  expect(m.row(CLOSE)!.props.value).toBe(true);
});

test('turning the first off writes null and takes the second with it', async () => {
  setStore({ currentUser: { _id: 'u1', clear_sessions_on_pr: 'merged_or_closed' } });
  const m = await mount();
  expect(m.row(CLOSE)!.props.value).toBe(true);
  await TestRenderer.act(async () => { m.row(MERGE)!.props.onValueChange(false); });
  expect(writes).toEqual([null]);
  expect(m.rows()).toHaveLength(1);
});
