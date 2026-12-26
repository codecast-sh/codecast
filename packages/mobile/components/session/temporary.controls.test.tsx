// The phone's controls for temporary sessions, drawn over host stand-ins for React Native. Proves: the header chip shows the state line of an active one and nothing for an ordinary or expired one,
// Keep is one press and Delete now writes nothing until its destructive confirm is pressed; the notice shows why a session turned ordinary and Dismiss writes; the More-actions rows offer Make temporary to the person's own real session and Keep to a temporary one; Recently expired lists the day of grace with Keep; the idle limit is picked from a sheet; the new-session switch toggles; the list row's clock draws only while active.
import { beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setActiveLocale, tActive, translate } from '@codecast/shared/i18n';
import { ownerIsToldExpired, permanentNotice, temporaryChipLine, temporaryComposerWords, temporaryDeleteWords, temporaryStateLine } from '@codecast/shared/contracts/temporarySessions';

const host = (name: string) => name;
mock.module('react-native', () => ({
  View: host('View'), Text: host('Text'), Pressable: host('Pressable'), TouchableOpacity: host('TouchableOpacity'), Switch: host('Switch'), ActivityIndicator: host('ActivityIndicator'),
  StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1 },
}));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const palette = new Proxy({}, { get: (_t, k) => `color:${String(k)}` });
mock.module('@/constants/Theme', () => ({
  themedStyles: (build: (t: unknown) => unknown) => build(palette),
  useTheme: () => palette,
  chipShell: { maxWidth: 160, height: 22 }, chipQuiet: () => ({}), chipText: {}, CHROME_FONT_CAP: 1.2, CHIP_HEIGHT: 22,
  Spacing: new Proxy({}, { get: () => 8 }),
}));
mock.module('@expo/vector-icons/FontAwesome', () => ({ default: host('FontAwesome') }));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));
mock.module('@/components/settings/SettingsUI', () => ({
  SettingsGroup: host('SettingsGroup'), NavRow: host('NavRow'), SettingsScroll: host('SettingsScroll'),
  SettingsSwitch: host('SettingsSwitch'), settingsStyles: { row: {}, label: {}, muted: {} },
}));
const pushed: string[] = [];
mock.module('expo-router', () => ({ useRouter: () => ({ push: (p: string) => pushed.push(p) }), Stack: { Screen: host('Screen') } }));

const sheets: { title?: string; items: { label: string; destructive?: boolean; selected?: boolean; onPress: () => void }[] }[] = [];
const alerts: { title: string; message?: string; buttons?: { text: string; style?: string; onPress?: () => void }[] }[] = [];
mock.module('@/lib/popups', () => ({
  showActionSheet: (title: string | undefined, items: never[]) => { sheets.push({ title, items }); },
  appAlert: (title: string, message?: string, buttons?: never[]) => { alerts.push({ title, message, buttons }); },
}));
let LOCALE = 'en';
mock.module('sonner', () => ({ toast: { error: () => { throw new Error('the phone mounts no toaster, so a failure must not go to one'); } } }));
mock.module('@codecast/web/hooks/useI18n', () => ({ useI18n: () => ({ locale: LOCALE, t: (m: string, v?: Record<string, unknown>) => translate(LOCALE as 'en', m, v as never) }) }));
mock.module('@codecast/web/hooks/useCoarseNow', () => ({ useCoarseNow: () => NOW }));
mock.module('@codecast/web/store/mutativeMiddleware', () => ({ isParkedDispatchError: () => false, isRefusedDispatchError: (e: unknown) => (e as Error)?.name === 'ConvexError', asyncAction: (f: unknown) => f, sync: (f: unknown) => f }));
mock.module('@codecast/web/lib/errorCause', () => ({ serverErrorText: (e: unknown) => (e instanceof Error ? e.message : String(e)) }));
mock.module('@codecast/web/lib/entityLinks', () => ({ isConvexId: (id: string) => id.length === 32 }));
mock.module('@codecast/web/lib/sessionStatus', () => ({ sessionStatusOf: () => 'idle' }));
mock.module('@codecast/web/lib/decisionQueue', () => ({ pendingDecisionConvIds: () => new Set() }));
mock.module('@/components/marks', () => ({ SessionStatusMark: host('SessionStatusMark') }));

// The review before Delete now (store/temporaryReview) is the web's own function and has its own tests; here it answers as the hook's read
// would, and holds the values of the read for the press as the real one does.
let REVIEW: string | null = null;
let CONNECTED = true;
let slice: any;
mock.module('@codecast/web/store/temporaryReview', () => ({
  reviewConnected: () => CONNECTED,
  startDeleteNow: async (id: string) => {
    if (REVIEW) return REVIEW;
    slice.holdDeleteWitness({ temporarySessions: {} }, id, { messages: 2, transcript: 0, tail: '2.sig' }, { serverNow: Date.now(), wall: Date.now(), mono: performance.now() });
    return null;
  },
}));
const NOW = 1_800_000_000_000;
const ID = 'k17temporaryconversationid000000';
const calls: string[] = [];
const leftSessions: string[] = [];
let state: any;
mock.module('@codecast/web/store/inboxStore', () => {
  const listeners = new Set<() => void>();
  (globalThis as any).__tempListeners = listeners;
  const useInboxStore: any = (selector: (s: any) => unknown) =>
    React.useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => selector(state));
  useInboxStore.getState = () => state; useInboxStore.subscribe = (fn: (s: any) => void) => { const l = () => fn(state); listeners.add(l); return () => listeners.delete(l); };
  return { useInboxStore, railRowPlacement: () => ({}) };
});
mock.module('@codecast/web/hooks/useTemporarySessions', () => ({
  useTemporaryMark: (id: string | null) => {
    const row = id ? useStore((s) => s.temporarySessions?.[id]) : undefined;
    const deleting = useDeletingNow(id);
    if (!row) return null;
    // The lines are the shared functions the web hook calls, so a change of wording or rounding is read here too.
    const expiresAt = NOW + 12 * 60_000 + 30_000;
    const idle = state.temporarySettings?.idle_ms ?? 3_600_000;
    return { row, expiresAt, deleting, line: temporaryStateLine(tActive, row, expiresAt, NOW, idle), chip: temporaryChipLine(tActive, row, expiresAt, NOW, idle) };
  },
  useTemporaryDeleteWords: () => temporaryDeleteWords(tActive, useStore((s) => s.temporarySettings?.idle_ms)),
  useTemporaryComposerWords: (id: string | null | undefined) => {
    const phase = useStore((s) => (id ? s.temporarySessions?.[id]?.phase : undefined));
    return useGoingAway(id) ? null : temporaryComposerWords(tActive, phase);
  },
  // The hook's own rule is the shared function (ownerIsToldExpired); only the store it reads from is stood in for here.
  useExpiredOwnerMark: (id: string | null, failed?: boolean) => {
    const row = id ? useStore((s) => s.temporarySessions?.[id]) : undefined;
    if (!row || !ownerIsToldExpired(row.phase, failed)) return null;
    return { row, expiresAt: NOW, deleting: false, line: temporaryStateLine(tActive, row, NOW, NOW), chip: temporaryChipLine(tActive, row, NOW, NOW) };
  },
  useRecentlyExpired: () => Object.values(useStore((s) => s.temporarySessions) ?? {}).filter((r: any) => r.phase === 'expired'),
  useTemporaryIdleMs: () => useStore((s) => s.temporarySettings?.idle_ms ?? 3_600_000),
  useTemporaryIdleKnown: () => useStore((s) => typeof s.temporarySettings?.idle_ms === 'number'),
}));
let useDeletingNow: typeof import('@codecast/web/store/temporaryDelete').useDeletingNow;
let useGoingAway: typeof import('@codecast/web/store/temporaryDelete').useGoingAway;
let releaseGoingAway: typeof import('@codecast/web/store/temporaryDelete').releaseGoingAway;
let forgetKeepNotes: typeof import('@codecast/web/store/keepNotes').forgetKeepNotes;
let refuseKeep: typeof import('@codecast/web/store/keepNotes').refuseKeep;
function useStore(pick: (s: any) => any) {
  return React.useSyncExternalStore((l) => { const ls = (globalThis as any).__tempListeners as Set<() => void>; ls.add(l); return () => ls.delete(l); }, () => pick(state));
}

let TestRenderer: typeof import('react-test-renderer');
let TemporaryChip: typeof import('./TemporaryChip').TemporaryChip;
let SessionUnavailable: typeof import('./SessionUnavailable').SessionUnavailable;
let TemporaryNoticeBar: typeof import('./TemporaryNoticeBar').TemporaryNoticeBar;
let NewSessionTemporaryRow: typeof import('./NewSessionTemporaryRow').NewSessionTemporaryRow;
let useTemporaryRows: typeof import('./temporaryControls').useTemporaryRows;
let useTemporaryComposerWords: typeof import('./temporaryControls').useTemporaryComposerWords;
let RecentlyExpiredList: typeof import('../settings/RecentlyExpiredList').RecentlyExpiredList;
let TemporarySessionsGroup: typeof import('../settings/TemporarySessionsGroup').TemporarySessionsGroup;
let TemporaryRowMark: typeof import('../inbox/RowStatusMark').TemporaryRowMark;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  slice = await import('@codecast/web/store/temporarySlice');
  ({ useDeletingNow, useGoingAway, releaseGoingAway } = await import('@codecast/web/store/temporaryDelete'));
  ({ forgetKeepNotes, refuseKeep } = await import('@codecast/web/store/keepNotes'));
  ({ TemporaryChip } = await import('./TemporaryChip'));
  ({ SessionUnavailable } = await import('./SessionUnavailable'));
  ({ TemporaryNoticeBar } = await import('./TemporaryNoticeBar'));
  ({ NewSessionTemporaryRow } = await import('./NewSessionTemporaryRow'));
  ({ useTemporaryRows, useTemporaryComposerWords } = await import('./temporaryControls'));
  ({ RecentlyExpiredList } = await import('../settings/RecentlyExpiredList'));
  ({ TemporarySessionsGroup } = await import('../settings/TemporarySessionsGroup'));
  ({ TemporaryRowMark } = await import('../inbox/RowStatusMark'));
});

const ok = () => Promise.resolve();
beforeEach(() => {
  REVIEW = null;
  CONNECTED = true;
  releaseGoingAway();
  forgetKeepNotes();
  calls.length = 0; leftSessions.length = 0; sheets.length = 0; alerts.length = 0; pushed.length = 0;
  state = {
    currentUser: { _id: 'me' },
    temporarySessions: {},
    temporarySettings: null,
    keepTemporary: (id: string) => { calls.push(`keep ${id}`); return ok(); },
    markTemporary: (id: string) => { calls.push(`mark ${id}`); return ok(); },
    deleteTemporaryNow: (id: string) => { calls.push(`delete ${id}`); return ok(); },
    settleDeleteNow: () => {},
    dismissTemporaryNotice: (id: string) => { calls.push(`dismiss ${id}`); return ok(); },
    leaveDeletedSession: (id: string) => { leftSessions.push(id); },
    setTemporaryIdle: (ms: number) => { calls.push(`idle ${ms}`); return ok(); },
  };
});

type Inst = import('react-test-renderer').ReactTestInstance;
const textOf = (n: Inst): string => n.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');
const byId = (root: Inst, id: string) => root.findAll((n) => n.props.testID === id && typeof n.type === 'string');
function render(el: React.ReactElement) {
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(el); });
  return r;
}
/** The review before Delete now is one async step (the read of the end of the session): let it and the alert behind it settle. */
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
const press = (n: Inst) => TestRenderer.act(() => { n.props.onPress(); });
const active = { _id: ID, conversation_id: ID, phase: 'active', created_at: NOW - 1000 };

describe('temporary chip', () => {
  test('shows the time left of an active temporary session, short, and nothing for an ordinary one', () => {
    expect(render(<TemporaryChip conversationId={ID} title="t" />).toJSON()).toBeNull();
    state.temporarySessions = { [ID]: { ...active, phase: 'kept' } };
    expect(render(<TemporaryChip conversationId={ID} title="t" />).toJSON()).toBeNull();
    state.temporarySessions = { [ID]: active };
    const chip = byId(render(<TemporaryChip conversationId={ID} title="t" />).root, 'temporary-chip')[0];
    expect(textOf(chip)).toBe('12 min left');
    expect(chip.props.accessibilityLabel).toBe('Expires in 12 minutes, deleted a day later');
  });

  // An expired session that is still open looks like a kept one unless it says when it goes. The chip stays, red, with the
  // day's countdown, and its sheet offers Keep alone: Delete now has nothing left to do.
  test('an expired session still open says when it will be deleted, and offers Keep alone', () => {
    state.temporarySessions = { [ID]: { ...active, phase: 'expired', delete_at: NOW + 23 * 3_600_000 + 5 * 60_000 } };
    const chip = byId(render(<TemporaryChip conversationId={ID} title="t" />).root, 'temporary-chip')[0];
    expect(textOf(chip)).toBe('Deleted in 23 hr');
    expect(chip.props.accessibilityLabel).toBe('Deleted in 23 hours');
    press(chip);
    expect(sheets[0].title).toBe('Deleted in 23 hours');
    expect(sheets[0].items.map((i) => i.label)).toEqual(['Keep']);
    TestRenderer.act(() => { sheets[0].items[0].onPress(); });
    expect(calls).toEqual([`keep ${ID}`]);
  });

  // A small phone or a large text size: the time left is the one thing in the row nobody can scroll to. It never truncates, it
  // keeps its 44 point touch target, and the shell's 160 point cap does not apply to it.
  test('never cuts its text off and keeps a 44 point hit area', () => {
    state.temporarySessions = { [ID]: active };
    const chip = byId(render(<TemporaryChip conversationId={ID} title="t" />).root, 'temporary-chip')[0];
    const flat = Object.assign({}, ...[chip.props.style].flat());
    expect(flat.maxWidth).toBeUndefined();
    expect(flat.flexShrink).toBe(0);
    const slop = chip.props.hitSlop;
    expect(22 + slop.top + slop.bottom).toBeGreaterThanOrEqual(44);
    const text = chip.findAll((n) => n.type === 'Text')[0];
    expect(text.props.numberOfLines).toBe(1);
    expect(text.props.ellipsizeMode).toBe('clip');
    expect(Object.assign({}, ...[text.props.style].flat()).flexShrink).toBe(0);
  });

  test('Keep is one press', () => {
    state.temporarySessions = { [ID]: active };
    press(byId(render(<TemporaryChip conversationId={ID} title="t" />).root, 'temporary-chip')[0]);
    expect(sheets[0].items.map((i) => i.label)).toEqual(['Keep', 'Delete now']);
    TestRenderer.act(() => { sheets[0].items[0].onPress(); });
    expect(calls).toEqual([`keep ${ID}`]);
  });

  test('Delete now writes nothing until its destructive button is pressed', async () => {
    state.temporarySessions = { [ID]: active };
    press(byId(render(<TemporaryChip conversationId={ID} title="Fix login" />).root, 'temporary-chip')[0]);
    const del = sheets[0].items[1];
    expect(del.destructive).toBe(true);
    await TestRenderer.act(async () => { del.onPress(); await flush(); });
    expect(calls).toEqual([]);
    expect(alerts[0].title).toBe('Delete this session now?');
    expect(alerts[0].message).toContain('Fix login');
    const [cancel, confirm] = alerts[0].buttons!;
    expect(cancel.style).toBe('cancel');
    expect(confirm.style).toBe('destructive');
    expect(confirm.text).toBe('Delete now');
    TestRenderer.act(() => { cancel.onPress?.(); });
    expect(calls).toEqual([]);
    TestRenderer.act(() => { confirm.onPress?.(); });
    expect(calls).toEqual([`delete ${ID}`]);
  });

  test('the dialog takes the values of the review\'s read when it opens, and lets go of them when it is cancelled', async () => {
    const held = () => slice.__temporarySimSlots().get().heldDelete.get(ID);
    state.temporarySessions = { [ID]: active };
    press(byId(render(<TemporaryChip conversationId={ID} title="t" />).root, 'temporary-chip')[0]);
    await TestRenderer.act(async () => { sheets[0].items[1].onPress(); await flush(); });
    expect(held()).toMatchObject({ messages: 2, transcript: 0, tail: '2.sig' });
    TestRenderer.act(() => { alerts[0].buttons![0].onPress?.(); });
    expect(held()).toBeUndefined();
  });

  test('when the review opens no dialog, one short line says why and nothing is written', async () => {
    state.temporarySessions = { [ID]: active };
    for (const line of ['New messages just loaded. Look at them, then press Delete now again', 'Delete now needs a connection']) {
      REVIEW = line;
      sheets.length = 0; alerts.length = 0;
      press(byId(render(<TemporaryChip conversationId={ID} title="t" />).root, 'temporary-chip')[0]);
      await TestRenderer.act(async () => { sheets[0].items[1].onPress(); await flush(); });
      expect(alerts).toHaveLength(1);
      expect(alerts[0].title).toBe('Not deleted');
      expect(alerts[0].message).toBe(line);
      expect(alerts[0].buttons).toBeUndefined();
      expect(calls).toEqual([]);
    }
  });

  test('a busy answer (not a throw) takes the paint back and reads out why; a permanent one shows the notice instead', async () => {
    state.temporarySessions = { [ID]: active };
    state.deleteTemporaryNow = () => Promise.resolve({ status: 'busy' });
    press(byId(render(<TemporaryChip conversationId={ID} title="t" />).root, 'temporary-chip')[0]);
    await TestRenderer.act(async () => { sheets[0].items[1].onPress(); await flush(); });
    TestRenderer.act(() => { alerts[0].buttons![1].onPress?.(); });
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(alerts[1].message).toContain('still running');
    state.deleteTemporaryNow = () => Promise.resolve({ status: 'permanent', reason: 'plan' });
    TestRenderer.act(() => { alerts[0].buttons![1].onPress?.(); });
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(alerts).toHaveLength(2);
  });

  test('an alert opened on one session deletes that session, and leaves nothing when the screen has moved to another by then', async () => {
    const B = 'jx' + 'b'.repeat(30);
    state.temporarySessions = { [ID]: active, [B]: { ...active, _id: B, conversation_id: B } };
    state.deleteTemporaryNow = (id: string) => { calls.push(`delete ${id}`); return Promise.resolve({ status: 'expired', delete_at: NOW }); };
    let left = 0;
    const r = render(<TemporaryChip conversationId={ID} title="First" onDeleted={() => { left += 1; }} />);
    press(byId(r.root, 'temporary-chip')[0]);
    await TestRenderer.act(async () => { sheets[0].items[1].onPress(); await flush(); });
    TestRenderer.act(() => { r.update(<TemporaryChip conversationId={B} title="Second" onDeleted={() => { left += 1; }} />); });
    expect(alerts[0].message).toContain('First');
    TestRenderer.act(() => { alerts[0].buttons![1].onPress?.(); });
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(calls).toEqual([`delete ${ID}`]);
    expect(left).toBe(0);
  });

  test('leaves the session screen once the delete is accepted, and stays when something kept it', async () => {
    state.temporarySessions = { [ID]: active };
    let left = 0;
    const open = async () => {
      press(byId(render(<TemporaryChip conversationId={ID} title="t" onDeleted={() => { left += 1; }} />).root, 'temporary-chip')[0]);
      await TestRenderer.act(async () => { sheets[sheets.length - 1].items[1].onPress(); await flush(); });
      TestRenderer.act(() => { alerts[alerts.length - 1].buttons![1].onPress?.(); });
    };
    state.deleteTemporaryNow = () => Promise.resolve({ status: 'expired', delete_at: NOW });
    await open();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(left).toBe(1);
    state.deleteTemporaryNow = () => Promise.resolve({ status: 'permanent', reason: 'plan' });
    await open();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    state.deleteTemporaryNow = () => Promise.resolve({ status: 'busy' });
    await open();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    state.deleteTemporaryNow = () => Promise.resolve({ status: 'revived' });
    await open();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    state.deleteTemporaryNow = () => Promise.resolve({ status: 'changed' });
    await open();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(left).toBe(1);
  });

  // The server accepted: the session stops being the current one (so it leaves the inbox) and its screen goes, in that one place.
  test('an accepted Delete now makes the session leave the inbox and then its screen, and a refusal does neither', async () => {
    state.temporarySessions = { [ID]: active };
    const order: string[] = [];
    state.leaveDeletedSession = (id: string) => { leftSessions.push(id); order.push('leave'); };
    const open = async () => {
      press(byId(render(<TemporaryChip conversationId={ID} title="t" onDeleted={() => { order.push('screen'); }} />).root, 'temporary-chip')[0]);
      await TestRenderer.act(async () => { sheets[sheets.length - 1].items[1].onPress(); await flush(); });
      TestRenderer.act(() => { alerts[alerts.length - 1].buttons![1].onPress?.(); });
    };
    const settle = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
    for (const answer of [{ status: 'expired', delete_at: NOW }, undefined]) {
      state.deleteTemporaryNow = () => Promise.resolve(answer);
      await open(); await settle();
    }
    expect(leftSessions).toEqual([ID, ID]);
    expect(order).toEqual(['leave', 'screen', 'leave', 'screen']);
    for (const answer of [{ status: 'busy' }, { status: 'revived' }, { status: 'changed' }, { status: 'permanent', reason: 'plan' }]) {
      state.deleteTemporaryNow = () => Promise.resolve(answer);
      await open(); await settle();
    }
    state.deleteTemporaryNow = () => Promise.reject(new Error('offline'));
    await open(); await settle();
    expect(leftSessions).toEqual([ID, ID]);
    expect(order).toHaveLength(4);
  });

  // While the press waits the chip says so and cannot be pressed again, and the message box does not offer to bring the session
  // back: both read the store's one record of the wait. A refusal ends it and both come back.
  test('says Deleting while Delete now waits, offers no way back, and a refusal puts both back', async () => {
    state.temporarySessions = { [ID]: active };
    let answer!: (v: unknown) => void;
    state.deleteTemporaryNow = () => new Promise((r) => { answer = r; });
    let words: string | null | undefined;
    const Both = () => { words = useTemporaryComposerWords(ID); return <TemporaryChip conversationId={ID} title="t" />; };
    const r = render(<Both />);
    const chip = () => byId(r.root, 'temporary-chip')[0];
    expect(textOf(chip())).toBe('12 min left');
    press(chip());
    await TestRenderer.act(async () => { sheets[0].items[1].onPress(); await flush(); });
    TestRenderer.act(() => { alerts[0].buttons![1].onPress?.(); });
    // The paint of the press marks the row expired, whose box would offer to bring it back.
    TestRenderer.act(() => { state.temporarySessions = { [ID]: { ...active, phase: 'expired', delete_at: NOW + 86_400_000 } }; (globalThis as any).__tempListeners.forEach((l: () => void) => l()); });
    expect(textOf(chip())).toBe('Deleting…');
    expect(chip().props.disabled).toBe(true);
    expect(chip().props.accessibilityLabel).toBe('Deleting…');
    expect(words).toBeNull();
    // A refusal: the session is back on its clock, the chip and the box as they were.
    await TestRenderer.act(async () => { answer({ status: 'busy' }); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    TestRenderer.act(() => { state.temporarySessions = { [ID]: active }; (globalThis as any).__tempListeners.forEach((l: () => void) => l()); });
    expect(textOf(chip())).toBe('12 min left');
    expect(chip().props.disabled).toBe(false);
    TestRenderer.act(() => { state.temporarySessions = { [ID]: { ...active, phase: 'expired', delete_at: NOW + 86_400_000 } }; (globalThis as any).__tempListeners.forEach((l: () => void) => l()); });
    expect(words).toBe('Sending brings it back, still temporary');
  });

  // The sheet of a countdown says what happens when it runs out and when the rows go, in the words the web tooltip reads.
  test('the countdown sheet says it is deleted a day after it expires, in both languages', () => {
    state.temporarySessions = { [ID]: active };
    press(byId(render(<TemporaryChip conversationId={ID} title="t" />).root, 'temporary-chip')[0]);
    expect(sheets[0].title).toBe('Expires in 12 minutes, deleted a day later');
    LOCALE = 'zh-CN';
    setActiveLocale('zh-CN');
    try {
      const zh = temporaryStateLine(tActive, active as never, NOW + 12 * 60_000 + 30_000, NOW);
      expect(zh).toBe('12 分钟后过期，一天后删除');
      // A sheet title is one line at the phone's width: the longest span ("29 minutes", "23 hours") adds a digit, not a line.
      expect([...(zh ?? '')].length).toBeLessThanOrEqual(20);
    } finally { LOCALE = 'en'; setActiveLocale('en'); }
  });

  test('a refusal from the server reads out in an alert', async () => {
    state.temporarySessions = { [ID]: active };
    state.deleteTemporaryNow = () => Promise.reject(new Error('This session\'s agent is still running'));
    press(byId(render(<TemporaryChip conversationId={ID} title="t" />).root, 'temporary-chip')[0]);
    await TestRenderer.act(async () => { sheets[0].items[1].onPress(); await flush(); });
    TestRenderer.act(() => { alerts[0].buttons![1].onPress?.(); });
    await TestRenderer.act(async () => { await flush(); });
    expect(alerts[1].message).toContain('still running');
    // Titled for what was asked, not for a failure of the session.
    expect(alerts[1].title).toBe('Not deleted');
  });
});

// A session the server will not hand over, opened on the phone (a notification, a link, a row): the owner of an expired temporary one
// is told so, with Keep, as on the web. Anyone else reads the note that teaches nothing, and so does a lookup that never got an answer.
describe('a session the phone cannot open', () => {
  const OLD_NOTE = "It was deleted, or it belongs to someone who hasn't shared it with you.";
  const expired = { ...active, phase: 'expired', title: 'Rename photos', delete_at: NOW + 23 * 3_600_000 + 5 * 60_000 };
  const allText = (r: import('react-test-renderer').ReactTestRenderer) => textOf(r.root);

  test('the owner reads that it expired, its title and when it is deleted, and Keep is one press', () => {
    state.temporarySessions = { [ID]: expired };
    const r = render(<SessionUnavailable id={ID} failed={false} email="me@example.com" />);
    const text = allText(r);
    expect(text).toContain('This session expired');
    expect(text).toContain('Rename photos');
    expect(text).toContain('Deleted in 23 hours');
    expect(text).not.toContain('belongs to someone');
    press(byId(r.root, 'session-expired-keep')[0]);
    expect(calls).toEqual([`keep ${ID}`]);
  });

  // Keep takes the row out of the expired list at once, so the screen would fall back to the note for a session nobody can open until
  // the server answered. It says it is keeping instead, before the answer and after it.
  test('pressing Keep never says the session is gone: it says it is keeping until the session replaces the screen', async () => {
    state.temporarySessions = { [ID]: expired };
    let answer!: () => void;
    state.keepTemporary = (id: string) => {
      calls.push(`keep ${id}`);
      state = { ...state, temporarySessions: {} };
      TestRenderer.act(() => { for (const l of (globalThis as any).__tempListeners as Set<() => void>) l(); });
      return new Promise<void>((r) => { answer = r; });
    };
    const r = render(<SessionUnavailable id={ID} failed={false} email="me@example.com" />);
    press(byId(r.root, 'session-expired-keep')[0]);
    expect(allText(r)).toContain('Keeping this session');
    expect(allText(r)).toContain('Rename photos');
    expect(allText(r)).not.toContain("isn't available");
    expect(byId(r.root, 'session-expired-keep')[0].props.disabled).toBe(true);
    await TestRenderer.act(async () => { answer(); await new Promise((res) => setTimeout(res, 10)); });
    expect(allText(r)).toContain('Keeping this session');
    expect(allText(r)).not.toContain("isn't available");
    expect(calls).toEqual([`keep ${ID}`]);
  });

  // The session was deleted while the Keep waited, so its row never comes back: the refusal says so itself, at once or when the queue
  // sends the Keep again and the binding tells the note (web lib/dispatchBinding).
  for (const late of [false, true]) test(`a Keep refused for a session that is gone says it was not kept${late ? ', also when it was refused later from the queue' : ''}`, async () => {
    state.temporarySessions = { [ID]: expired };
    let refuse!: (e: Error) => void;
    state.keepTemporary = () => {
      state = { ...state, temporarySessions: {} };
      TestRenderer.act(() => { for (const l of (globalThis as any).__tempListeners as Set<() => void>) l(); });
      return new Promise<void>((_, no) => { refuse = no; });
    };
    const r = render(<SessionUnavailable id={ID} failed={false} email="me@example.com" />);
    press(byId(r.root, 'session-expired-keep')[0]);
    const settle = (e: Error) => TestRenderer.act(async () => { refuse(e); await new Promise((res) => setTimeout(res, 10)); });
    if (late) {
      await settle(new Error('Failed to fetch'));
      expect(allText(r)).toContain('Keeping this session');
      TestRenderer.act(() => refuseKeep(ID));
    } else await settle(Object.assign(new Error('[CONVEX M(dispatch)] Uncaught ConvexError: Session not found'), { name: 'ConvexError', data: 'Session not found' }));
    expect(allText(r)).not.toContain('Keeping');
    expect(allText(r)).toContain('Not kept');
    expect(byId(r.root, 'session-expired-keep')[0].props.disabled).toBe(false);
  });

  test('someone with no such row (not the owner, or a row already gone) reads the old note and learns nothing', () => {
    for (const rows of [{}, { [ID]: { ...expired, phase: 'kept' } }, { [ID]: { ...expired, phase: 'active' } }]) {
      state.temporarySessions = rows;
      const r = render(<SessionUnavailable id={ID} failed={false} email="mate@example.com" />);
      expect(allText(r)).toContain("This conversation isn't available");
      expect(allText(r)).toContain(OLD_NOTE);
      expect(allText(r)).toContain('Signed in as mate@example.com');
      expect(allText(r)).not.toContain('expired');
      expect(byId(r.root, 'session-expired')).toHaveLength(0);
    }
  });

  test('a lookup that never got an answer claims nothing, whatever the cache holds', () => {
    state.temporarySessions = { [ID]: expired };
    const r = render(<SessionUnavailable id={ID} failed email={null} />);
    expect(allText(r)).toContain("This conversation couldn't be loaded");
    expect(allText(r)).not.toContain('expired');
    expect(allText(r)).not.toContain('Rename photos');
    expect(byId(r.root, 'session-expired-keep')).toHaveLength(0);
  });

  test('the session screen draws it for a conversation it does not hold, and no longer words the note itself', () => {
    const src = readFileSync(join(import.meta.dir, '../../app/session/[id].tsx'), 'utf8');
    expect(src).toContain('<SessionUnavailable id={');
    expect(src).not.toContain("This conversation isn't available");
  });
});

describe('notice bar', () => {
  test('says why a session turned ordinary, and Dismiss writes', () => {
    state.temporarySessions = { [ID]: { ...active, phase: 'permanent', permanent_reason: 'task' } };
    const r = render(<TemporaryNoticeBar conversationId={ID} />);
    expect(textOf(byId(r.root, 'temporary-notice')[0])).toBe('Kept: it created a task, so it no longer expires.');
    press(byId(r.root, 'temporary-notice-dismiss')[0]);
    expect(calls).toEqual([`dismiss ${ID}`]);
  });

  test('draws nothing for an active or ordinary session', () => {
    expect(render(<TemporaryNoticeBar conversationId={ID} />).toJSON()).toBeNull();
    state.temporarySessions = { [ID]: active };
    expect(render(<TemporaryNoticeBar conversationId={ID} />).toJSON()).toBeNull();
  });
});

// A Delete now the outbox sent again after its press was gone: the binding settles the answer (store temporaryDelete), and a refusal
// nobody is waiting on reads out here, in an alert, since the phone mounts no toaster.
describe('a Delete now sent again with no press waiting', () => {
  test('a busy answer reads out why, and a permanent one names what kept the session', async () => {
    const { settleDeleteNowAnswer } = await import('@codecast/web/store/temporaryDelete');
    const settled: unknown[] = [];
    const bus = { sessions: { [ID]: { title: 'Rename photos' } }, settleDeleteNow: (id: string, o: unknown) => { settled.push([id, o]); }, settleAckedLocks: () => {} };
    settleDeleteNowAnswer(bus, ID, { status: 'busy' });
    // The refusal names the session it is about: the person may be on another one by now.
    expect(alerts.at(-1)!.title).toBe('Not deleted: Rename photos');
    expect(alerts.at(-1)!.message).toContain('still running');
    settleDeleteNowAnswer(bus, ID, { status: 'permanent', reason: 'plan' });
    expect(alerts.at(-1)!.message).toBe(permanentNotice(tActive, 'plan'));
    settleDeleteNowAnswer(bus, ID, { status: 'permanent', reason: 'kept' });
    expect(alerts.at(-1)!.message).toBe('Kept: you chose to keep it, so it no longer expires.');
    settleDeleteNowAnswer(bus, ID, { status: 'revived' });
    expect(alerts.at(-1)!.message).toBe('A new message came in, so this session was not deleted');
    const afterRevived = alerts.length;
    settleDeleteNowAnswer(bus, ID, { status: 'revived', replay: true });
    expect(alerts).toHaveLength(afterRevived);
    const told = alerts.length;
    settleDeleteNowAnswer(bus, ID, { status: 'expired' });
    expect(alerts).toHaveLength(told);
    expect(settled).toHaveLength(6);
  });

  test('a late failure of a delete nobody waits for names the session and says it in words', async () => {
    const { tellDeleteNowFailure } = await import('@codecast/web/store/temporaryDelete');
    tellDeleteNowFailure('Rename photos', 'The server could not delete this session. Try again');
    expect(alerts.at(-1)!.title).toBe('Not deleted: Rename photos');
    expect(alerts.at(-1)!.message).toBe('The server could not delete this session. Try again');
  });

  test('a delete nobody waits for reads out as Deleted with Undo, and the view leaves the session', async () => {
    const { settleDeleteNowAnswer } = await import('@codecast/web/store/temporaryDelete');
    const kept: string[] = []; const left: string[] = [];
    const bus = { sessions: { [ID]: { title: 'Rename photos' } }, settleDeleteNow: () => {}, settleAckedLocks: () => {}, keepTemporary: async (id: string) => { kept.push(id); }, leaveDeletedSession: (id: string) => { left.push(id); } };
    settleDeleteNowAnswer(bus, ID, { status: 'expired' });
    expect(alerts.at(-1)!.title).toBe('Deleted: Rename photos');
    expect(left).toEqual([ID]);
    TestRenderer.act(() => { alerts.at(-1)!.buttons![0].onPress?.(); });
    expect(kept).toEqual([ID]);
  });

  test('a press that stopped waiting says there is no answer, in its own words and not as a refusal', async () => {
    const { NoAnswerError } = await import('@codecast/web/store/temporaryDelete');
    state.deleteTemporaryNow = () => Promise.reject(new NoAnswerError());
    state.temporarySessions = { [ID]: active };
    press(byId(render(<TemporaryChip conversationId={ID} title="t" />).root, 'temporary-chip')[0]);
    await TestRenderer.act(async () => { sheets[sheets.length - 1].items[1].onPress(); await flush(); });
    TestRenderer.act(() => { alerts[alerts.length - 1].buttons![1].onPress?.(); });
    await TestRenderer.act(async () => { await flush(); });
    expect(alerts.at(-1)!.title).toBe('Delete now');
    expect(alerts.at(-1)!.message).toBe('No answer yet. The session is deleted only if the request got through');
  });

  test('a press that is waiting tells its own refusal, so the alert is not told twice', async () => {
    const { settleDeleteNowAnswer } = await import('@codecast/web/store/temporaryDelete');
    const bus = { settleDeleteNow: () => {}, settleAckedLocks: () => {} };
    let answer!: (o: unknown) => void;
    state.deleteTemporaryNow = () => new Promise((r) => { answer = r; });
    state.temporarySessions = { [ID]: active };
    press(byId(render(<TemporaryChip conversationId={ID} title="t" />).root, 'temporary-chip')[0]);
    await TestRenderer.act(async () => { sheets[sheets.length - 1].items[1].onPress(); await flush(); });
    TestRenderer.act(() => { alerts[alerts.length - 1].buttons![1].onPress?.(); });
    const before = alerts.length;
    settleDeleteNowAnswer(bus, ID, { status: 'busy' });
    expect(alerts).toHaveLength(before);
    answer({ status: 'busy' });
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(alerts).toHaveLength(before + 1);
    expect(alerts.at(-1)!.message).toContain('still running');
  });
});

describe('more-actions rows', () => {
  function rows(id: string | undefined, session: object | undefined) {
    let out: { key: string; label: string; onPress: () => void }[] = [];
    const Probe = () => { out = useTemporaryRows(id, session as never) as never; return null; };
    render(<Probe />);
    return out;
  }
  test('offers Make temporary on the person\'s own session, and it marks', () => {
    const [row] = rows(ID, { user_id: 'me' });
    expect(row.label).toBe('Delete after sitting idle');
    TestRenderer.act(() => { row.onPress(); });
    expect(calls).toEqual([`mark ${ID}`]);
  });
  test('offers nothing on a session the team can read, and still offers it on a private one', () => {
    expect(rows(ID, { user_id: 'me', is_private: false, team_id: 't1' })).toEqual([]);
    expect(rows(ID, { user_id: 'me', is_private: true, team_visibility: 'summary', team_id: 't1' })).toEqual([]);
    expect(rows(ID, { user_id: 'me', team_visibility: 'full' })).toEqual([]);
    expect(rows(ID, { user_id: 'me', is_private: true, team_visibility: 'private', team_id: 't1' }).map((r) => r.label)).toEqual(['Delete after sitting idle']);
  });
  test('offers nothing on another person\'s, a subagent, a stub or no session', () => {
    expect(rows(ID, { user_id: 'someone' })).toEqual([]);
    expect(rows(ID, { user_id: 'me', is_subagent: true })).toEqual([]);
    expect(rows(ID, { user_id: 'me', parent_conversation_id: 'p' })).toEqual([]);
    expect(rows('stub-1', { user_id: 'me' })).toEqual([]);
    expect(rows(undefined, undefined)).toEqual([]);
  });
  test('offers Make temporary again on a kept session, whose row is only the stamp of its Keep', () => {
    state.temporarySessions = { [ID]: { _id: ID, conversation_id: ID, phase: 'kept', created_at: 1, rev: 3 } };
    const [row] = rows(ID, { user_id: 'me' });
    expect(row.label).toBe('Delete after sitting idle');
    TestRenderer.act(() => { row.onPress(); });
    expect(calls).toEqual([`mark ${ID}`]);
  });
  // The session is open and hidden, waiting to be deleted: the menu lets the person keep it, with the same press as the chip.
  test('offers Keep this session, and not Make temporary, on one that expired and is not yet deleted', () => {
    state.temporarySessions = { [ID]: { ...active, phase: 'expired', delete_at: NOW + 3_600_000 } };
    const found = rows(ID, { user_id: 'me' });
    expect(found.map((r) => r.label)).toEqual(['Keep this session']);
    TestRenderer.act(() => { found[0].onPress(); });
    expect(calls).toEqual([`keep ${ID}`]);
  });
  // The words are the person's own setting, one shared function for the switch and the menu row.
  test('names the person\'s own idle limit, in the singular and plural, and none before it has loaded', () => {
    const label = () => rows(ID, { user_id: 'me' })[0].label;
    expect(label()).toBe('Delete after sitting idle');
    for (const [ms, words] of [
      [3_600_000, 'Delete after 1 hour idle'], [4 * 3_600_000, 'Delete after 4 hours idle'], [15 * 60_000, 'Delete after 15 minutes idle'],
      [24 * 3_600_000, 'Delete after 1 day idle'], [7 * 24 * 3_600_000, 'Delete after 7 days idle'],
    ] as const) {
      state.temporarySettings = { idle_ms: ms };
      expect(label()).toBe(words);
    }
  });
  test('offers Keep this session on a temporary one', () => {
    state.temporarySessions = { [ID]: active };
    const [row] = rows(ID, { user_id: 'me' });
    expect(row.label).toBe('Keep this session');
    TestRenderer.act(() => { row.onPress(); });
    expect(calls).toEqual([`keep ${ID}`]);
  });
});

// The composer of an open session that expired must not read as the composer of a kept one: sending into it brings it back, as the
// server does (it revives an expired session on a newer message), and it is still temporary.
describe('composer words', () => {
  const words = (id: string | undefined) => {
    let out: string | null = 'unset';
    const Probe = () => { out = useTemporaryComposerWords(id); return null; };
    render(<Probe />);
    return out;
  };
  test('an expired session says what sending does, and no other session says anything', () => {
    expect(words(ID)).toBeNull();
    state.temporarySessions = { [ID]: active };
    expect(words(ID)).toBeNull();
    state.temporarySessions = { [ID]: { ...active, phase: 'kept' } };
    expect(words(ID)).toBeNull();
    state.temporarySessions = { [ID]: { ...active, phase: 'expired', delete_at: NOW + 1 } };
    expect(words(ID)).toBe('Sending brings it back, still temporary');
    expect(words(undefined)).toBeNull();
  });
  test('the session screen puts the chip first in its row and the words in its composer', () => {
    const src = readFileSync(join(import.meta.dir, '../../app/session/[id].tsx'), 'utf8');
    const row = src.slice(src.indexOf('<RNView style={styles.metaRow}'));
    expect(row.indexOf('<TemporaryChip')).toBeGreaterThan(-1);
    expect(row.indexOf('<TemporaryChip')).toBeLessThan(row.indexOf('styles.metaStrip'));
    expect(src).toMatch(/expiredTemporaryWords \?\? \(isActive/);
  });
});

describe('recently expired', () => {
  test('lists the day of grace with Keep, and says so when it is empty', () => {
    expect(byId(render(<RecentlyExpiredList />).root, 'recently-expired-empty')).toHaveLength(1);
    state.temporarySessions = { [ID]: { ...active, phase: 'expired', title: 'Old spike', delete_at: NOW + 3 * 3_600_000 } };
    const r = render(<RecentlyExpiredList />);
    const row = byId(r.root, `recently-expired-${ID}`)[0];
    expect(textOf(row)).toContain('Old spike');
    expect(textOf(row)).toContain('Deleted in 3 hours');
    press(byId(r.root, `recently-expired-keep-${ID}`)[0]);
    expect(calls).toEqual([`keep ${ID}`]);
  });

  test('a fresh deletion reads a day at most, whatever the server time says', () => {
    state.temporarySessions = { [ID]: { ...active, phase: 'expired', title: 'Old spike', delete_at: NOW + 2 * 24 * 3_600_000 } };
    expect(textOf(byId(render(<RecentlyExpiredList />).root, `recently-expired-${ID}`)[0])).toContain('Deleted in 1 day');
  });
});

describe('settings group', () => {
  // Before the person's own limit has loaded the default is no answer to what a shorter one would do: the row opens nothing.
  test('the idle limit opens no sheet before it has loaded', () => {
    state.temporarySettings = null;
    const r = render(<TemporarySessionsGroup />);
    r.root.findAllByType('NavRow' as never)[0].props.onPress();
    expect(sheets).toHaveLength(0);
  });
  test('the idle limit is picked from a sheet that marks the current one', () => {
    state.temporarySettings = { idle_ms: 3_600_000 };
    const r = render(<TemporarySessionsGroup />);
    const [idle, expired] = r.root.findAllByType('NavRow' as never);
    expect(idle.props.label).toBe('Expire after idle for');
    expect(idle.props.detail).toBe('1 hour');
    idle.props.onPress();
    const labels = sheets[0].items.map((i) => i.label);
    expect(labels).toEqual(['15 minutes', '1 hour', '4 hours', '1 day', '7 days']);
    expect(sheets[0].items.find((i) => i.selected)?.label).toBe('1 hour');
    TestRenderer.act(() => { sheets[0].items[2].onPress(); });
    expect(calls).toEqual([`idle ${4 * 3_600_000}`]);
    TestRenderer.act(() => { expired.props.onPress(); });
    expect(pushed).toEqual(['/recently-expired']);
  });
});

describe('settings group, a shorter limit', () => {
  test('asks before a limit that would expire a running session within the hour, and writes only when it is confirmed', () => {
    state.temporarySettings = { idle_ms: 4 * 3_600_000 };
    state.temporarySessions = { [ID]: { _id: ID, phase: 'active', created_at: Date.now() - 3 * 3_600_000 } };
    state.sessions = { [ID]: { updated_at: Date.now() - 3 * 3_600_000 } };
    const r = render(<TemporarySessionsGroup />);
    r.root.findAllByType('NavRow' as never)[0].props.onPress();
    TestRenderer.act(() => { sheets[0].items[0].onPress(); });
    expect(calls).toEqual([]);
    expect(alerts.at(-1)?.buttons?.map((b) => b.text)).toEqual(['Keep 4 hours', 'Shorten the limit']);
    TestRenderer.act(() => { alerts.at(-1)!.buttons![1].onPress!(); });
    expect(calls).toEqual([`idle ${15 * 60_000}`]);
  });
});

describe('new session switch', () => {
  test('is off by default and reports each toggle', () => {
    const seen: boolean[] = [];
    const r = render(<NewSessionTemporaryRow value={false} onValueChange={(v) => seen.push(v)} />);
    const [sw] = r.root.findAllByType('SettingsSwitch' as never);
    expect(sw.props.value).toBe(false);
    TestRenderer.act(() => { sw.props.onValueChange(true); });
    expect(seen).toEqual([true]);
  });

  // Nothing on the switch says "temporary" alone: it says what happens, from the person's own setting, and when it changes the
  // switch changes with it.
  test('says what happens from the person\'s own idle limit, and follows a change of it', () => {
    const r = render(<NewSessionTemporaryRow value={false} onValueChange={() => {}} />);
    const row = () => byId(r.root, 'new-session-temporary')[0];
    expect(textOf(row())).toBe('Delete after sitting idle');
    TestRenderer.act(() => { state.temporarySettings = { idle_ms: 4 * 3_600_000 }; (globalThis as any).__tempListeners.forEach((l: () => void) => l()); });
    expect(textOf(row())).toBe('Delete after 4 hours idle');
    expect(r.root.findAllByType('SettingsSwitch' as never)[0].props.accessibilityLabel).toBe('Delete after 4 hours idle');
  });
});

describe('what a new session carries for who sees it', () => {
  test('Temporary sends private and no team visibility, whatever Share summary was pressed or the folder says', async () => {
    const { startSharing } = await import('./temporaryStart');
    expect(startSharing(true, true)).toEqual({ private: true });
    expect(startSharing(true, false)).toEqual({ private: true });
    expect(startSharing(false, true)).toEqual({ team_visibility: 'summary' });
    expect(startSharing(false, false)).toEqual({});
  });
});

describe('a refused mark after the create', () => {
  const stamped: string[] = [];
  const store = (mark: () => Promise<unknown>) => ({ stampPostCreateTemporary: (id: string) => { stamped.push(id); }, clearPostCreateTemporary: () => {}, hasPostCreateTemporary: () => true, markTemporary: mark });
  const settle = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

  test('is told in an alert, in the person\'s language, since the phone mounts no toaster', async () => {
    const { markWhenCreated } = await import('@codecast/web/store/temporarySlice');
    await markWhenCreated(store(() => Promise.reject(new Error('Only a private session can be temporary: this one is shared or someone else can reach it'))), 'stub-1', Promise.resolve(ID));
    await settle();
    expect(stamped).toEqual(['stub-1']);
    expect(alerts).toEqual([{ title: 'Could not make this session temporary', message: 'Only a private session can be temporary: this one is shared or someone else can reach it', buttons: undefined }]);
    LOCALE = 'zh-CN';
    setActiveLocale('zh-CN');
    try {
      alerts.length = 0;
      await markWhenCreated(store(() => Promise.reject(new Error('Only a private session can be temporary: this one is shared or someone else can reach it'))), 'stub-2', Promise.resolve(ID));
      await settle();
      expect(alerts[0].message).toBe('只有私有会话才能设为临时：此会话已被分享，或其他人可以访问');
    } finally { LOCALE = 'en'; setActiveLocale('en'); }
  });
});

describe('a mark the server ignored because the session was kept since the person looked', () => {
  test('is told in an alert, in the person\'s language', async () => {
    const { reportMarkIgnored } = await import('@codecast/web/store/temporarySlice');
    alerts.length = 0;
    reportMarkIgnored();
    expect(alerts).toEqual([{ title: 'Could not make this session temporary', message: 'it was kept since you looked', buttons: undefined }]);
    LOCALE = 'zh-CN';
    setActiveLocale('zh-CN');
    try {
      alerts.length = 0;
      reportMarkIgnored();
      expect(alerts[0].message).toBe('自你查看后它已被保留');
    } finally { LOCALE = 'en'; setActiveLocale('en'); }
  });
});

describe('list row mark', () => {
  test('its accessibility label goes through the translator', () => {
    state.temporarySessions = { [ID]: active };
    LOCALE = 'zh-CN';
    try {
      expect(render(<TemporaryRowMark id={ID} color="c" />).root.findAllByType('FontAwesome' as never)[0].props.accessibilityLabel).toBe('临时');
    } finally { LOCALE = 'en'; }
  });

  test('draws a clock only while the session is active', () => {
    expect(render(<TemporaryRowMark id={ID} color="c" />).toJSON()).toBeNull();
    state.temporarySessions = { [ID]: { ...active, phase: 'expired' } };
    expect(render(<TemporaryRowMark id={ID} color="c" />).toJSON()).toBeNull();
    state.temporarySessions = { [ID]: active };
    expect(render(<TemporaryRowMark id={ID} color="c" />).root.findAllByType('FontAwesome' as never)).toHaveLength(1);
  });
});
