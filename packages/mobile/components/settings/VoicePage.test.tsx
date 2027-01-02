// Settings › Voice says why dictation is unavailable when a team blocks it:
// the line the struck mic gives (lib/dictation vendorBlockOf), under the
// switch, which stays the person's own and keeps working.
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { dictationTeamBlock } from '@codecast/shared/contracts/dictation';

const host = (name: string) => name;
mock.module('react-native', () => ({
  View: host('View'),
  Linking: { openSettings: async () => {} },
  AppState: { addEventListener: () => ({ remove() {} }) },
}));
mock.module('@react-navigation/native', () => ({ NavigationContext: React.createContext(null) }));
mock.module('convex/react', () => ({ useConvex: () => ({}) }));
const secure = new Map<string, string>();
mock.module('expo-secure-store', () => ({ getItem: (k: string) => secure.get(k) ?? null, setItem: (k: string, v: string) => void secure.set(k, v), deleteItemAsync: async (k: string) => void secure.delete(k) }));
mock.module('@/lib/dictationHost', () => ({ DICTATION_NEEDS_MIC: 'mic', DICTATION_NEEDS_UPDATE: 'update', phoneDictationHost: () => ({}) }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
mock.module('@/components/sessionFormat', () => ({ formatRelativeTime: () => 'now' }));
const sheets: { label: string; selected?: boolean; onPress: () => void }[][] = [];
mock.module('@/lib/popups', () => ({ appAlert: () => {}, showActionSheet: (_title: string, items: any[]) => void sheets.push(items) }));
const notices: string[] = [];
mock.module('@/lib/undoBar', () => ({ showNotice: (t: string) => void notices.push(t) }));
let canPlay = true;
mock.module('@/lib/readAloud/available', () => ({ readAloudAvailable: () => canPlay }));
// The store's own reading of a failed write: refused for good, or still queued (a dropped connection, a parked write).
class Refused extends Error {}
mock.module('@codecast/web/store/mutativeMiddleware', () => ({ isRefusedDispatchError: (e: unknown) => e instanceof Refused }));
// The app's own message already said this one (dispatchBinding).
let reported = false;
mock.module('@codecast/web/lib/dispatchBinding', () => ({ wasDispatchFailureReported: () => reported }));
mock.module('@codecast/web/hooks/useSyncCalls', () => ({ useMyVoiceprint: () => null }));
mock.module('@codecast/web/components/consequential/roleOnline', () => ({ ledgerLines: () => [] }));
mock.module('@codecast/web/components/settings/voiceIdLedger', () => ({ voiceIdLedger: () => ({}) }));
mock.module('@/components/settings/SettingsUI', () => ({
  SettingsScroll: host('SettingsScroll'),
  SettingsGroup: host('SettingsGroup'),
  ToggleRow: host('ToggleRow'),
  NavRow: host('NavRow'),
  settingsStyles: {},
}));

mock.module('@/components/settings/SettingsPages', () => ({
  useSettingsUser: () => React.useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => storeState.currentUser),
}));

let storeState: any = {};
const listeners = new Set<() => void>();
const setStore = (next: any) => { storeState = { ...storeState, ...next }; listeners.forEach((l) => l()); };
const writes: boolean[] = [];
const readWrites: boolean[] = [];
const replyWrites: boolean[] = [];
let failWith: Error | null = null;
mock.module('@codecast/web/store/inboxStore', () => {
  const useInboxStore = (selector: (s: any) => unknown) =>
    React.useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => selector(storeState));
  useInboxStore.getState = () => ({
    setReadAloud: async (v: boolean) => {
      readWrites.push(v);
      if (failWith) throw failWith;
      setStore({ currentUser: { ...storeState.currentUser, read_aloud: v ? 'on' : undefined } });
    },
    setReadAloudReplies: async (v: boolean) => {
      replyWrites.push(v);
      if (failWith) throw failWith;
      setStore({ currentUser: { ...storeState.currentUser, read_aloud_replies: v ? 'on' : undefined } });
    },
    setDictationEnabled: async (v: boolean) => {
      writes.push(v);
      setStore({ currentUser: { ...storeState.currentUser, dictation_enabled: v } });
    },
  });
  return { useInboxStore };
});

let TestRenderer: typeof import('react-test-renderer');
let VoicePage: typeof import('./VoicePage').VoicePage;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ VoicePage } = await import('./VoicePage'));
});
beforeEach(() => {
  writes.length = 0;
  readWrites.length = 0;
  replyWrites.length = 0;
  notices.length = 0;
  failWith = null;
  canPlay = true;
  reported = false;
  storeState = { currentUser: { _id: 'u1', dictation_enabled: true }, teams: [] };
});

async function mount() {
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<VoicePage />); });
  const row = () => r.root.findAll((n) => n.type === ('ToggleRow' as any) && n.props.label === 'Dictation')[0]!;
  // The footnote of the group that holds the Dictation switch.
  const line = () => row().parent!.props.footnote as string;
  return { r, row, line };
}

const CLINIC = { _id: 't1', name: 'Clinic', policy: { regulated_data: true } };

test('a team without OpenAI under its BAA: the switch says why, in the words the mic uses, and still works', async () => {
  setStore({ teams: [{ _id: 't0', name: 'Open', policy: {} }, CLINIC] });
  const m = await mount();
  const why = dictationTeamBlock([CLINIC])!;
  expect(why).toContain('Clinic');
  expect([m.row().props.value, m.line()]).toEqual([true, why]);
  // The person's own switch: turning it off is a plain write.
  await TestRenderer.act(async () => { m.row().props.onValueChange(false); });
  expect([writes, m.row().props.value, m.line()]).toEqual([[false], false, why]);
});

test('no blocking team: the ordinary line, and it follows the teams live', async () => {
  const m = await mount();
  expect(m.line()).toBe('A mic in the message boxes types what you say.');
  await TestRenderer.act(async () => setStore({ teams: [CLINIC] }));
  expect(m.line()).toBe(dictationTeamBlock([CLINIC])!);
  await TestRenderer.act(async () => setStore({ teams: [] }));
  expect(m.line()).toBe('A mic in the message boxes types what you say.');
});

test('the dictation language is picked here and kept on this phone; no row while dictation is off', async () => {
  const m = await mount();
  const row = () => m.r.root.findAll((n) => n.type === ('NavRow' as any) && n.props.label === 'Language')[0];
  const selected = () => sheets.at(-1)!.find((i) => i.selected)?.label;
  expect(row()!.props.detail).toBe('Auto');
  await TestRenderer.act(async () => row()!.props.onPress());
  expect(selected()).toBe('Auto');
  await TestRenderer.act(async () => sheets.at(-1)!.find((i) => i.label === 'Japanese')!.onPress());
  expect([[...secure.values()], row()!.props.detail]).toEqual([['ja'], 'Japanese']);
  await TestRenderer.act(async () => row()!.props.onPress());
  expect(selected()).toBe('Japanese');
  await TestRenderer.act(async () => setStore({ currentUser: { _id: 'u1', dictation_enabled: false } }));
  expect(row()).toBeUndefined();
});

test('Read aloud is a switch: off by default, one write each way', async () => {
  const m = await mount();
  const toggle = () => m.r.root.findAll((n) => n.type === ('ToggleRow' as any) && n.props.label === 'Read aloud')[0]!;
  expect(toggle().props.value).toBe(false);
  await TestRenderer.act(async () => { toggle().props.onValueChange(true); });
  expect([readWrites, toggle().props.value]).toEqual([[true], true]);
  await TestRenderer.act(async () => { toggle().props.onValueChange(false); });
  expect([readWrites, toggle().props.value]).toEqual([[true, false], false]);
});

test('the Read aloud switch says where the action is: on a reply, held down', async () => {
  const m = await mount();
  const toggle = m.r.root.findAll((n) => n.type === ('ToggleRow' as any) && n.props.label === 'Read aloud')[0]!;
  expect(toggle.parent!.props.footnote).toBe('Press and hold a reply, then choose Read aloud.');
});

test('on a binary that cannot play a clip the Read aloud switch is not offered, unless they are already on', async () => {
  canPlay = false;
  const m = await mount();
  const toggles = () => m.r.root.findAll((n) => n.type === ('ToggleRow' as any)).map((n) => n.props.label);
  expect(toggles()).not.toContain('Read aloud');
  // Someone who turned it on before can still turn it off.
  await TestRenderer.act(async () => setStore({ currentUser: { _id: 'u1', dictation_enabled: true, read_aloud: 'on' } }));
  expect(toggles()).toContain('Read aloud');
});

test('a save that cannot reach the server yet says nothing: it is queued and the switch stays', async () => {
  const m = await mount();
  const toggle = () => m.r.root.findAll((n) => n.type === ('ToggleRow' as any) && n.props.label === 'Read aloud')[0]!;
  failWith = new Error('Network request failed');
  await TestRenderer.act(async () => { toggle().props.onValueChange(true); });
  expect([readWrites, notices]).toEqual([[true], []]);
});

test('a save the server refuses for good says so', async () => {
  const m = await mount();
  const toggle = () => m.r.root.findAll((n) => n.type === ('ToggleRow' as any) && n.props.label === 'Read aloud')[0]!;
  failWith = new Refused('Uncaught Error: no');
  await TestRenderer.act(async () => { toggle().props.onValueChange(true); });
  expect(notices).toEqual(["Couldn't save. Try again"]);
});

test('Read new replies sits under Read aloud, only while that is on, and is off until the person turns it on', async () => {
  const m = await mount();
  const toggle = (label: string) => m.r.root.findAll((n) => n.type === ('ToggleRow' as any) && n.props.label === label)[0];
  expect(toggle('Read new replies')).toBeUndefined();
  await TestRenderer.act(async () => { toggle('Read aloud')!.props.onValueChange(true); });
  const replies = toggle('Read new replies')!;
  // Beside Read aloud, in the same group, after it.
  expect(replies.parent).toBe(toggle('Read aloud')!.parent);
  expect(replies.parent!.props.children.flat().filter(Boolean).map((c: any) => c.props.label)).toEqual(['Read aloud', 'Read new replies']);
  expect(replies.props.value).toBe(false);
  await TestRenderer.act(async () => { toggle('Read new replies')!.props.onValueChange(true); });
  expect([replyWrites, toggle('Read new replies')!.props.value]).toEqual([[true], true]);
  await TestRenderer.act(async () => { toggle('Read new replies')!.props.onValueChange(false); });
  expect([replyWrites, toggle('Read new replies')!.props.value]).toEqual([[true, false], false]);
});

test('Read new replies is not on by Read aloud alone, and a refused save says so once', async () => {
  const m = await mount();
  const toggle = (label: string) => m.r.root.findAll((n) => n.type === ('ToggleRow' as any) && n.props.label === label)[0];
  await TestRenderer.act(async () => setStore({ currentUser: { _id: 'u1', dictation_enabled: true, read_aloud: 'on' } }));
  expect(toggle('Read new replies')!.props.value).toBe(false);
  failWith = new Refused('no');
  await TestRenderer.act(async () => { toggle('Read new replies')!.props.onValueChange(true); });
  expect(notices).toEqual(["Couldn't save. Try again"]);
});

test('Read new replies is not shown while Read aloud is off, even if an old value is left behind', async () => {
  const m = await mount();
  await TestRenderer.act(async () => setStore({ currentUser: { _id: 'u1', dictation_enabled: true, read_aloud_replies: 'on' } }));
  expect(m.r.root.findAll((n) => n.type === ('ToggleRow' as any) && n.props.label === 'Read new replies')).toHaveLength(0);
});

test('a refusal the app already showed is not said a second time', async () => {
  const m = await mount();
  const toggle = () => m.r.root.findAll((n) => n.type === ('ToggleRow' as any) && n.props.label === 'Read aloud')[0]!;
  failWith = new Refused('Uncaught Error: no');
  reported = true;
  await TestRenderer.act(async () => { toggle().props.onValueChange(true); });
  expect([readWrites, notices]).toEqual([[true], []]);
});
