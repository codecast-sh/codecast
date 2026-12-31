// A sheet that picks several (lib/popups showPickSheet), as PopupHost draws
// it: a tap acts at once and the sheet stays with the new checks, Done takes
// it down. An ordinary sheet still goes with the tap. Drawn over host
// stand-ins for React Native.
import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
class Value { interpolate() { return 0; } setValue() {} }
mock.module('@/components/KeyboardAvoidingView', () => ({ KeyboardAvoidingView: host('KeyboardAvoidingView') }));
mock.module('react-native', () => ({
  Animated: {
    Value, View: host('View'), ScrollView: host('ScrollView'), add: () => 0,
    timing: () => ({ start: (then?: () => void) => then?.() }), spring: () => ({ start: () => {} }),
  },
  Easing: { out: () => 0, in: () => 0, cubic: 0 },
  Keyboard: { dismiss: () => {} }, KeyboardAvoidingView: host('View'), Modal: host('Modal'),
  PanResponder: { create: () => ({ panHandlers: {} }) }, Platform: { OS: 'ios' },
  Pressable: host('Pressable'), ScrollView: host('ScrollView'), View: host('View'),
  StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1, absoluteFill: {} },
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));
mock.module('expo-haptics', () => ({ selectionAsync: async () => {}, notificationAsync: async () => {}, NotificationFeedbackType: {} }));
mock.module('@/components/Themed', () => ({ Text: host('Text'), TextInput: host('TextInput') }));
const THEME = new Proxy({}, { get: () => '#777' }) as Record<string, string>;
mock.module('@/constants/Theme', () => ({ Spacing: {}, useTheme: () => THEME, themedStyles: (build: (t: unknown) => unknown) => build(THEME) }));
mock.module('@/lib/optionalNative', () => ({ optionalNative: () => null }));

let TestRenderer: typeof import('react-test-renderer');
let PopupHost: typeof import('./PopupHost').PopupHost;
let popups: typeof import('@/lib/popups');

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  popups = await import('@/lib/popups');
  ({ PopupHost } = await import('./PopupHost'));
}, 120_000);
beforeEach(() => popups.usePopups.setState({ queue: [], held: false }));
// A host left mounted would draw, and listen to, the next test's sheet too.
const mounted: import('react-test-renderer').ReactTestRenderer[] = [];
afterEach(() => TestRenderer.act(() => { while (mounted.length) mounted.pop()!.unmount(); }));

type Node = import('react-test-renderer').ReactTestInstance;
function mount() {
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(<PopupHost />); });
  mounted.push(r);
  const rows = () => r.root.findAll((n) => (n.type as unknown) === 'Pressable' && n.props.accessibilityRole === 'button');
  const words = (n: Node) => n.findAll((c) => (c.type as unknown) === 'Text').map((c) => c.props.children).join(' ');
  return {
    rows: () => rows().map((n) => [words(n), n.props.accessibilityState?.selected]),
    said: () => rows().map((n) => n.props.accessibilityLabel),
    field: () => r.root.findAll((n) => (n.type as unknown) === 'TextInput')[0]!,
    press: (label: string) => TestRenderer.act(() => { rows().find((n) => words(n) === label)!.props.onPress(); }),
  };
}

describe('a sheet that picks several', () => {
  test('stays up with the new checks after each tap, and Done takes it down', () => {
    const picked = new Set<string>();
    const toggle = (k: string) => () => { if (!picked.delete(k)) picked.add(k); };
    popups.showPickSheet('Tracker', () => ['GitHub', 'Linear'].map((k) => ({ label: k, selected: picked.has(k), onPress: toggle(k) })));
    const s = mount();
    expect(s.rows()).toEqual([['GitHub', false], ['Linear', false], ['Done', undefined]]);
    s.press('GitHub');
    s.press('Linear');
    expect(s.rows()).toEqual([['GitHub', true], ['Linear', true], ['Done', undefined]]);
    s.press('Done');
    expect(s.rows()).toEqual([]);
    expect([...picked]).toEqual(['GitHub', 'Linear']);
  });

  test('after the app lock it comes back with the checks as they are, so a tap does what the row says', () => {
    const picked = new Set<string>();
    const toggle = (k: string) => () => { if (!picked.delete(k)) picked.add(k); };
    popups.showPickSheet('Tracker', () => [
      { label: 'Any', selected: picked.size === 0, onPress: () => picked.clear() },
      ...['GitHub', 'Linear'].map((k) => ({ label: k, selected: picked.has(k), onPress: toggle(k) })),
    ]);
    const s = mount();
    s.press('GitHub');
    // What BiometricGate does on the way to the background and back.
    TestRenderer.act(() => popups.holdPopups(true));
    expect(s.rows()).toEqual([]);
    TestRenderer.act(() => popups.holdPopups(false));
    expect(s.rows()).toEqual([['Any', false], ['GitHub', true], ['Linear', false], ['Done', undefined]]);
    s.press('Linear');
    expect([...picked]).toEqual(['GitHub', 'Linear']);
  });

  test('a pick reads as its words alone, whatever mark sits beside it', () => {
    popups.showPickSheet('Tracker', () => [{ label: 'GitHub (4)', mark: 'mark', selected: true, onPress: () => {} }]);
    expect(mount().said()).toEqual(['GitHub (4)', undefined]);
  });

  test('a menu row reads its words and their detail, never its icon', () => {
    popups.showActionSheet('Change', [{ label: 'Drop', icon: 'trash-2', onPress: () => {} }, { label: 'Merge', detail: 'main', icon: 'git-merge', onPress: () => {} }]);
    expect(mount().said().slice(0, 2)).toEqual(['Drop', 'Merge, main']);
  });

  test('an ordinary sheet goes with the tap and offers Cancel', () => {
    let ran = 0;
    popups.showActionSheet('Sort By', [{ label: 'Priority', onPress: () => { ran += 1; } }]);
    const s = mount();
    expect(s.rows().map(([label]) => label)).toEqual(['Priority', 'Cancel']);
    s.press('Priority');
    expect(ran).toBe(1);
    expect(s.rows()).toEqual([]);
  });

  test('rows that change under it are drawn again while it is up, and nothing listens once it is down', () => {
    let count = 1;
    let tell = () => {};
    let listening = 0;
    popups.showPickSheet('Tracker', () => [{ label: `GitHub (${count})`, onPress: () => {} }], (redraw) => {
      listening += 1;
      tell = redraw;
      return () => { listening -= 1; };
    });
    expect(listening).toBe(0); // nothing listens before the sheet is on screen
    const s = mount();
    expect(listening).toBe(1);
    count = 2;
    TestRenderer.act(() => tell());
    expect(s.rows()).toEqual([['GitHub (2)', false], ['Done', undefined]]);
    s.press('Done');
    expect(listening).toBe(0);
  });

  test('a sheet that does not follow its rows listens to nothing', () => {
    popups.showActionSheet('Sort By', [{ label: 'Priority', onPress: () => {} }]);
    const s = mount();
    expect(s.rows().map(([label]) => label)).toEqual(['Priority', 'Cancel']);
    expect((popups.usePopups.getState().queue[0] as { subscribe?: unknown }).subscribe).toBeUndefined();
  });
});

describe('Return in a prompt', () => {
  const ask = (o: object) => {
    const sent: string[] = [];
    popups.appPrompt('Why', { confirm: 'Go', onSubmit: (t: string) => { sent.push(t); }, ...o } as never);
    const s = mount();
    TestRenderer.act(() => { s.field().props.onChangeText('because'); });
    TestRenderer.act(() => { s.field().props.onSubmitEditing(); });
    return { sent, up: s.rows().length > 0, press: s.press };
  };

  test('sends the words it asked for', () => {
    const p = ask({});
    expect([p.sent, p.up]).toEqual([['because'], false]);
  });

  test('never drops a change: the reason may be left out, and the button is what acts', () => {
    const p = ask({ optional: true, destructive: true });
    expect([p.sent, p.up]).toEqual([[], true]);
    p.press('Go');
    expect(p.sent).toEqual(['because']);
  });
});
