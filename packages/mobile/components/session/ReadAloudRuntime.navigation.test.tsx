// The conversation screen's Read aloud runtime inside the real navigation library (a stack that keeps the screens
// under a pushed one mounted, as the phone's does), not a stand-in for it: what the library says when a screen is
// popped, or covered, or its params change, is what decides whether the voice stops or is handed over.
import { afterEach, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
// What `@react-navigation/native` needs of react-native when it loads; the runtime itself draws a few hosts.
mock.module('react-native', () => ({
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios ?? o.default },
  Linking: { getInitialURL: async () => null, addEventListener: () => ({ remove() {} }) },
  BackHandler: { addEventListener: () => ({ remove() {} }) },
  Appearance: {},
  I18nManager: {},
  ActivityIndicator: host('ActivityIndicator'),
  StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 },
  TouchableOpacity: host('TouchableOpacity'),
  View: host('View'),
  Text: host('Text'),
}));
mock.module('convex/react', () => ({ useConvex: () => ({ id: 'client' }) }));
mock.module('@expo/vector-icons', () => ({ Feather: host('Feather') }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const palette = { textMuted: '#999', text: '#000', bgAlt: '#eee', border: '#ccc' };
mock.module('@/constants/Theme', () => ({
  Theme: palette,
  CHROME_FONT_CAP: 1.2,
  themedStyles: (build: (t: typeof palette) => Record<string, unknown>) => new Proxy({}, { get: (_t, key: string) => build(palette)[key] }),
  useTheme: () => palette,
}));
// The new-replies watcher is tested apart (ReadAloudRuntime.replies.test.tsx): it is not mounted here.
mock.module('./ReadNewReplies', () => ({ ReadNewReplies: () => null }));
mock.module('@/lib/readAloud/composerRoom', () => ({ PILL_BUTTON: 32, PILL_MARGIN: 6, PILL_PADDING: 4, setPillShowing: () => {} }));
mock.module('@/lib/readAloud/cover', () => ({ bindReadAloudCover: () => () => {} }));
mock.module('@/lib/popups', () => ({ appAlert: () => {} }));
mock.module('@/lib/calls/callManager', () => ({ subscribeCall: () => () => {} }));
mock.module('@/lib/recorder', () => ({ subscribeRecorder: () => () => {} }));
// A fork's temporary id, once the server answered, maps to the real one (the store's resolveLiveSessionId).
const aliases: Record<string, string> = {};
mock.module('@codecast/web/store/inboxStore', () => ({
  useInboxStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ currentUser: { read_aloud: 'on' } }),
    { getState: () => ({ resolveLiveSessionId: (id: string) => aliases[id] ?? id }) },
  ),
}));
// The player's slot as lib/readAloud/player keeps it: one voice, held for one conversation id.
const slot = { id: null as string | null, playing: false };
let state = { messageId: null as string | null, phase: 'idle', voice: null, error: null as string | null };
const listeners = new Set<() => void>();
const publish = () => {
  state = { ...state, messageId: slot.playing ? 'm' : null, phase: slot.playing ? 'playing' : 'idle' };
  listeners.forEach((l) => l());
};
const startFor = (id: string) => {
  slot.id = id;
  slot.playing = true;
  publish();
};
mock.module('@/lib/readAloud/player', () => ({
  bindReadAloudConvex: () => () => {},
  handReadAloudOver: (from: string, to: string) => {
    if (slot.id === from) slot.id = to;
  },
  readAloudBusy: () => null,
  readAloudIsAuto: () => false,
  readAloudState: () => state,
  stopReadAloud: () => {
    slot.playing = false;
    publish();
  },
  stopReadAloudFor: (id: string) => {
    if (slot.id === id) {
      slot.playing = false;
      publish();
    }
  },
  subscribeReadAloud: (l: () => void) => (listeners.add(l), () => listeners.delete(l)),
}));

type TR = typeof import('react-test-renderer');
type Nav = typeof import('@react-navigation/native');
let TestRenderer: TR;
let nav: Nav;
let ReadAloudRuntime: typeof import('./ReadAloudRuntime').ReadAloudRuntime;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  nav = await import('@react-navigation/native');
  ({ ReadAloudRuntime } = await import('./ReadAloudRuntime'));
});
beforeEach(() => {
  slot.id = null;
  slot.playing = false;
  state = { messageId: null, phase: 'idle', voice: null, error: null };
  for (const k of Object.keys(aliases)) delete aliases[k];
});
const mounted: Array<{ unmount: () => void }> = [];
afterEach(() => {
  for (const r of mounted.splice(0)) TestRenderer.act(() => r.unmount());
});

/** A stack that keeps every screen of its state mounted, as the phone's does for the screens under a pushed one. */
function StackView(props: { children: React.ReactNode; initialRouteName?: string }) {
  const { state: st, descriptors, NavigationContent } = nav.useNavigationBuilder(nav.StackRouter, props);
  return <NavigationContent>{st.routes.map((r) => <React.Fragment key={r.key}>{descriptors[r.key]!.render()}</React.Fragment>)}</NavigationContent>;
}

/** Home, then the conversation screen pushed over it under a fork's temporary id. */
function setup() {
  const Stack = nav.createNavigatorFactory(StackView)();
  // The phone's conversation screen: the runtime keyed by the id the route carries.
  const Session = ({ route }: { route: { params?: { id?: string } } }) => <ReadAloudRuntime key={route.params?.id} conversationId={route.params?.id ?? ''} />;
  const Blank = () => null;
  const ref = nav.createNavigationContainerRef();
  const tree = (
    <nav.BaseNavigationContainer ref={ref}>
      <Stack.Navigator initialRouteName="Home">
        <Stack.Screen name="Home" component={Blank} />
        <Stack.Screen name="Session" component={Session as never} />
        <Stack.Screen name="Other" component={Blank} />
      </Stack.Navigator>
    </nav.BaseNavigationContainer>
  );
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => {
    r = TestRenderer.create(tree);
  });
  mounted.push(r);
  const go = (fn: () => void) => TestRenderer.act(fn);
  const t = {
    push: (name: string, params?: object) => go(() => ref.dispatch(nav.StackActions.push(name, params))),
    back: () => go(() => ref.goBack()),
    setId: (id: string) => go(() => ref.dispatch(nav.CommonActions.setParams({ id }))),
    start: (id: string) => go(() => startFor(id)),
    pill: () => r.root.findAll((n) => n.props.accessibilityLabel === 'Stop reading').length,
  };
  t.push('Session', { id: 'stub' });
  return t;
}

test('the library: a screen that is popped still reads as focused when it unmounts, and the navigation says it is not', () => {
  // The reason the runtime asks the navigation and does not keep the `focused` of its last render.
  const seen: Array<{ hook: boolean; asked: boolean }> = [];
  function Probe() {
    const focused = nav.useIsFocused();
    const navigation = nav.useNavigation();
    const last = React.useRef({ focused, navigation });
    last.current = { focused, navigation };
    React.useEffect(() => () => void seen.push({ hook: last.current.focused, asked: last.current.navigation.isFocused() }), []);
    return null;
  }
  const Blank = () => null;
  const Stack = nav.createNavigatorFactory(StackView)();
  const ref = nav.createNavigationContainerRef();
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => {
    r = TestRenderer.create(
      <nav.BaseNavigationContainer ref={ref}>
        <Stack.Navigator>
          <Stack.Screen name="A" component={Blank} />
          <Stack.Screen name="B" component={Probe} />
        </Stack.Navigator>
      </nav.BaseNavigationContainer>,
    );
  });
  mounted.push(r);
  TestRenderer.act(() => ref.dispatch(nav.StackActions.push('B')));
  TestRenderer.act(() => ref.goBack());
  expect(seen).toEqual([{ hook: true, asked: false }]);
});

test('pressing Back as the real id arrives stops the voice: it is not handed over to a screen that is gone', () => {
  const t = setup();
  t.start('stub');
  expect(t.pill()).toBe(1);
  aliases.stub = 'real';
  t.back();
  expect(slot.playing).toBe(false);
  expect(t.pill()).toBe(0);
});

test('the normal handover: the id changing in place keeps the voice, now for the real id', () => {
  const t = setup();
  t.start('stub');
  aliases.stub = 'real';
  t.setId('real');
  expect(slot).toEqual({ id: 'real', playing: true });
  expect(t.pill()).toBe(1);
  // And leaving from there stops it.
  t.back();
  expect(slot.playing).toBe(false);
});

test('a fork read under the real id, the route still carrying the temporary one: leaving the screen stops it', () => {
  const t = setup();
  // Another screen is opened before the server answers, and closed again.
  t.push('Other');
  t.back();
  aliases.stub = 'real';
  t.start('real');
  expect(t.pill()).toBe(1);
  t.back();
  expect(slot.playing).toBe(false);
});

test('a fork read under the real id: another screen coming over it stops it', () => {
  const t = setup();
  aliases.stub = 'real';
  t.start('real');
  t.push('Other');
  expect(slot.playing).toBe(false);
});
