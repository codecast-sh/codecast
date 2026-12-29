// A refused write on the phone, drawn: the root line the signed-in app mounts
// beside the undo bar (app/_layout), over host stand-ins for React Native.
import { afterEach, beforeAll, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
class Value { interpolate() { return 0; } setValue() {} }
const announced: string[] = [];
const keyboard = new Map<string, (e?: unknown) => void>();
mock.module('react-native', () => ({
  Animated: {
    Value, View: host('View'), add: () => 0,
    timing: () => ({ start: (done?: (r: { finished: boolean }) => void) => done?.({ finished: false }), stop: () => {} }),
    spring: () => ({ start: () => {} }),
  },
  AccessibilityInfo: { announceForAccessibility: (text: string) => announced.push(text) },
  AppState: { addEventListener: () => ({ remove: () => {} }) },
  Easing: { out: () => 0, in: () => 0, linear: 0, cubic: 0 },
  Keyboard: { isVisible: () => false, metrics: () => undefined, addListener: (name: string, run: (e?: unknown) => void) => { keyboard.set(name, run); return { remove: () => keyboard.delete(name) }; } },
  PanResponder: { create: () => ({ panHandlers: {} }) }, Platform: { OS: 'ios' },
  StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1, absoluteFill: {} },
  TouchableOpacity: host('TouchableOpacity'), View: host('View'),
}));
mock.module('expo-haptics', () => ({
  impactAsync: async () => {}, notificationAsync: async () => {}, ImpactFeedbackStyle: {}, NotificationFeedbackType: {},
}));
mock.module('expo-router', () => ({ router: { push: () => {} } }));
mock.module('@/components/Themed', () => ({ Text: host('Text'), TextInput: host('TextInput') }));
const THEME = new Proxy({}, { get: () => '#777' }) as Record<string, string>;
mock.module('@/constants/Theme', () => ({ Spacing: { sm: 8 }, TAB_BAR_HEIGHT: 0, useTheme: () => THEME, themedStyles: (build: (t: unknown) => unknown) => build(THEME) }));
const reports: unknown[][] = [];
mock.module('@/lib/captureWithoutConsole', () => ({ captureWithoutConsole: (...args: unknown[]) => reports.push(args) }));

let TestRenderer: typeof import('react-test-renderer');
let UndoBarHost: typeof import('./UndoBar').UndoBarHost;
let DispatchFailureNotice: typeof import('./DispatchFailureNotice').DispatchFailureNotice;
let applyDispatchFailure: typeof import('@codecast/web/lib/dispatchBinding').applyDispatchFailure;
let useInboxStore: typeof import('@codecast/web/store/inboxStore').useInboxStore;
let undoBar: typeof import('@/lib/undoBar');
let BURST_MS: number;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  undoBar = await import('@/lib/undoBar');
  ({ UndoBarHost } = await import('./UndoBar'));
  ({ DispatchFailureNotice } = await import('./DispatchFailureNotice'));
  ({ applyDispatchFailure } = await import('@codecast/web/lib/dispatchBinding'));
  ({ useInboxStore } = await import('@codecast/web/store/inboxStore'));
  ({ BURST_MS } = await import('@/lib/dispatchFailureNotice'));
}, 120_000);

const REFUSAL = 'Server Error Uncaught Error: convCommand setModel conv=x: Uncaught Error: Not authorized at handler (../../convex/dispatch.ts:1:1)';
const WORDS = "Set model didn't go through — you don't have access to that session";

function Root({ signedIn }: { signedIn: boolean }) {
  return (
    <>
      <UndoBarHost />
      {signedIn ? <DispatchFailureNotice /> : null}
    </>
  );
}

let r: import('react-test-renderer').ReactTestRenderer;
const mount = (signedIn = true) => TestRenderer.act(() => { r = TestRenderer.create(<Root signedIn={signedIn} />); });
const rerender = (signedIn: boolean) => TestRenderer.act(() => { r.update(<Root signedIn={signedIn} />); });
const refuse = (action = 'convCommand', args: unknown = ['a', 'setModel'], message = REFUSAL) =>
  TestRenderer.act(() => { applyDispatchFailure(action, new Error(message), args); });
const wait = () => TestRenderer.act(() => { jest.advanceTimersByTime(BURST_MS + 1); });
const lines = () => r.root.findAll((n) => (n.type as unknown) === 'Text').map((n) => ({ text: String(n.props.children), lines: n.props.numberOfLines }));

beforeEach(() => {
  jest.useFakeTimers();
  announced.length = 0;
  reports.length = 0;
  undoBar.useUndoBar.setState({ item: null, heldKillId: null });
  useInboxStore.setState({ sessions: {}, conversations: {}, messages: {}, pendingMessages: {}, pending: {}, lastDispatchFailure: null } as any);
  useInboxStore.getState()._setDispatch(async () => null);
  spyOn(console, 'error').mockImplementation(() => {});
  spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  TestRenderer.act(() => { r?.unmount(); });
  useInboxStore.getState()._clearRuntimeBindings();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('the line on the phone', () => {
  test('shows a refused write once, in full, and tells VoiceOver', () => {
    mount();
    refuse();
    expect(lines()).toEqual([]);
    wait();
    expect(lines()).toEqual([{ text: WORDS, lines: 8 }]);
    expect(announced).toEqual([WORDS]);
  });

  test('is reported by its action and command only', () => {
    mount();
    refuse('convCommand', ['a', 'setModel', { typed: 'private words' }]);
    expect(reports).toHaveLength(1);
    expect(JSON.stringify(reports)).not.toContain('private words');
    expect(String((reports[0][0] as Error).message)).toBe('dispatch failed: convCommand');
    expect(reports[0][1]).toEqual({ source: 'dispatch-failure', dispatch_action: 'convCommand', dispatch_command: 'setModel' });
  });

  test('does not show the same failure again when the store changes', () => {
    mount();
    refuse();
    wait();
    TestRenderer.act(() => { useInboxStore.setState({ dispatchErrors: 7 } as any); });
    wait();
    expect(lines()).toHaveLength(1);
    expect(announced).toHaveLength(1);
  });

  test('a burst is one line', () => {
    mount();
    for (let i = 0; i < 5; i++) refuse();
    wait();
    expect(lines()).toEqual([{ text: WORDS, lines: 8 }]);
    expect(announced).toHaveLength(1);
  });

  test('the count of the others has its own line, which long words cannot cut off', () => {
    mount();
    refuse();
    refuse('renameSession', ['a', 'x']);
    refuse('renameTeam', ['a', 'x']);
    wait();
    expect(lines()).toEqual([{ text: WORDS, lines: 8 }, { text: '+2 more', lines: 1 }]);
    expect(announced).toEqual([`${WORDS}. +2 more`]);
  });

  test('its words stop growing before the reason is cut, and a gesture\'s bar still grows freely', () => {
    mount();
    refuse();
    wait();
    const caps = () => r.root.findAll((n) => (n.type as unknown) === 'Text').map((n) => n.props.maxFontSizeMultiplier);
    expect(caps()).toEqual([undoBar.FAILURE_FONT_CAP]);
    TestRenderer.act(() => { undoBar.dismissUndoBar(undoBar.useUndoBar.getState().item!.key); undoBar.showNotice('Copied'); });
    expect(caps()).toEqual([undefined]);
  });

  test('stays above the keyboard over an ordinary field', () => {
    TestRenderer.act(() => {
      r = TestRenderer.create(<Root signedIn />, { createNodeMock: () => ({ measureInWindow: (cb: (...n: number[]) => void) => cb(0, 0, 390, 800) }) });
    });
    TestRenderer.act(() => { r.root.findAll((n) => typeof n.props.onLayout === 'function')[0]!.props.onLayout(); });
    refuse();
    wait();
    const bottom = () => Object.assign({}, ...r.root.find((n) => (n.type as unknown) === 'View' && n.props.accessibilityLiveRegion === 'polite').props.style).bottom;
    expect(bottom()).toBe(8);
    TestRenderer.act(() => keyboard.get('keyboardDidShow')!({ endCoordinates: { screenY: 500 } }));
    expect(bottom()).toBe(308);
    TestRenderer.act(() => keyboard.get('keyboardDidHide')!());
    expect(bottom()).toBe(8);
  });

  test('goes away by itself and can be swiped away', () => {
    mount();
    refuse();
    wait();
    const item = undoBar.useUndoBar.getState().item!;
    expect(item.durationMs).toBeGreaterThanOrEqual(5000);
    TestRenderer.act(() => { undoBar.dismissUndoBar(item.key); });
    expect(lines()).toEqual([]);
  });

  test('waits behind a bar that still holds an Undo', () => {
    mount();
    undoBar.showUndo('Closed “First”', 'h1');
    refuse();
    wait();
    expect(lines().some((l) => l.text === WORDS)).toBe(false);
    const key = undoBar.useUndoBar.getState().item!.key;
    TestRenderer.act(() => { undoBar.dismissUndoBar(key); });
    expect(lines()).toEqual([{ text: WORDS, lines: 8 }]);
  });
});

describe('one failure after another', () => {
  const OTHER = `Rename session didn't go through`;
  const shownNow = () => undoBar.useUndoBar.getState().item;
  const drop = () => TestRenderer.act(() => { undoBar.dismissUndoBar(shownNow()!.key); });

  test('a write that keeps being refused is one bar, not one for every try', () => {
    mount();
    for (let i = 0; i < 4; i++) { refuse(); wait(); }
    expect(announced).toHaveLength(1);
    drop();
    expect(lines()).toEqual([]);
  });

  test('the same failure waiting behind an Undo waits once', () => {
    mount();
    undoBar.showUndo('Closed “First”', 'h2');
    for (let i = 0; i < 3; i++) { refuse(); wait(); }
    drop();
    expect(lines()).toEqual([{ text: WORDS, lines: 8 }]);
    drop();
    expect(lines()).toEqual([]);
  });

  test('a different failure waits its turn and is then shown once', () => {
    mount();
    refuse();
    wait();
    refuse('renameSession', ['a', 'x']);
    wait();
    expect(lines()).toEqual([{ text: WORDS, lines: 8 }]);
    drop();
    expect(lines()).toHaveLength(1);
    expect(lines()[0]!.text).toStartWith(OTHER);
    drop();
    expect(lines()).toEqual([]);
  });
});

describe('signed in and signed out', () => {
  test('shows nothing before the person is signed in', () => {
    mount(false);
    refuse();
    wait();
    expect(lines()).toEqual([]);
    expect(reports).toEqual([]);
  });

  test('a failure from before sign-in is not shown when the line mounts', () => {
    mount(false);
    refuse();
    rerender(true);
    TestRenderer.act(() => { useInboxStore.setState({ dispatchErrors: 7 } as any); });
    wait();
    expect(lines()).toEqual([]);
  });

  // From boot the line runs while the server still verifies the sign-in: the phone may turn out to be signed out.
  test('the sign-in screen shows no line that was up, and none that waited behind it', () => {
    mount();
    refuse();
    wait();
    refuse('renameSession', ['a', 'x']);
    wait();
    expect(lines()).toHaveLength(1);
    rerender(false);
    expect(lines()).toEqual([]);
  });

  test('a bar that is not a failure stays when the line ends', () => {
    mount();
    TestRenderer.act(() => { undoBar.showNotice('Copied'); });
    rerender(false);
    expect(lines()).toEqual([{ text: 'Copied', lines: 1 }]);
  });

  test('a line still waiting goes with the account, though the sign-out unmounts it only later', async () => {
    const { resetUndoHistory } = await import('@platform/engine');
    mount();
    refuse();
    TestRenderer.act(() => { resetUndoHistory(); });
    wait();
    expect(lines()).toEqual([]);
  });

  test('sign-out drops a line still waiting', () => {
    mount();
    refuse();
    rerender(false);
    wait();
    expect(lines()).toEqual([]);
  });

  test('the next account does not see the last one\'s failure', () => {
    mount();
    refuse();
    wait();
    rerender(false);
    TestRenderer.act(() => { undoBar.useUndoBar.setState({ item: null }); });
    rerender(true);
    TestRenderer.act(() => { useInboxStore.setState({ dispatchErrors: 7 } as any); });
    wait();
    expect(lines()).toEqual([]);
  });
});

describe('what stays silent', () => {
  test.each([
    ['a quiet action', 'saveQuoteDrafts', undefined, REFUSAL],
    ['an action whose caller reports it', 'setRoomRecording', undefined, REFUSAL],
    ['a send the server already holds', 'sendMessage', ['a', 'hi', undefined, 'c'], 'COMMAND_ID_REUSED'],
    ['a refusal that is not permanent', 'convCommand', ['a', 'setModel'], 'network timeout'],
  ])('%s', (_name, action, args, message) => {
    mount();
    refuse(action as string, args, message as string);
    wait();
    expect(lines()).toEqual([]);
  });
});
