// What a phone transcript shows closed, over the real session screen and store with only React Native and Expo as stand-ins.
// Run: cd packages/mobile && bun test --isolate components/session/transcriptNoise.mount.test.tsx
import { afterEach, expect, mock, test } from 'bun:test';
import React from 'react';

(globalThis as Record<string, unknown>).__DEV__ = false;
const el = (name: string) => name;
const names = (list: string) => Object.fromEntries(list.split(' ').map((n) => [n, el(n)]));
const sub = () => ({ remove() {} });
const dims = { width: 402, height: 874, fontScale: 1, scale: 3 };
class AnimatedValue { constructor(public v = 0) {} setValue(v: number) { this.v = v; } interpolate() { return 0; } addListener() { return ''; } removeListener() {} removeAllListeners() {} stopAnimation() {} }
const motion = () => ({ start(done?: (r: object) => void) { done?.({ finished: true }); }, stop() {}, reset() {} });
const List = ({ data = [], renderItem, keyExtractor, ListHeaderComponent: H, ListFooterComponent: F }: any) => <>
  {typeof H === 'function' ? <H /> : H}
  {data.map((item: any, index: number) => <React.Fragment key={keyExtractor?.(item, index) ?? index}>{renderItem({ item, index })}</React.Fragment>)}
  {typeof F === 'function' ? <F /> : F}
</>;
const pushed: string[] = [];
const router = { push: (r: string) => { pushed.push(typeof r === 'string' ? r : JSON.stringify(r)); }, replace() {}, back() {}, setParams() {}, canGoBack: () => true };
mock.module('react-native', () => ({
  ...names('View Text Pressable TouchableOpacity TouchableWithoutFeedback ScrollView ActivityIndicator KeyboardAvoidingView Image ImageBackground TextInput Modal Switch SafeAreaView RefreshControl'),
  FlatList: List, SectionList: List,
  unstable_TextAncestorContext: React.createContext(false),
  Animated: { Value: AnimatedValue, View: el('View'), Text: el('Text'), ScrollView: el('ScrollView'), Image: el('Image'), timing: motion, spring: motion, parallel: motion, sequence: motion, loop: motion, delay: motion, event: () => () => {}, createAnimatedComponent: (c: unknown) => c, add: () => 0, multiply: () => 0 },
  Easing: new Proxy({}, { get: () => () => () => 0 }),
  StyleSheet: { compose: (...s: unknown[]) => s, create: <T,>(s: T) => s, flatten: (s: unknown) => Object.assign({}, ...[s].flat(9).filter(Boolean) as object[]), hairlineWidth: 1, absoluteFill: {}, absoluteFillObject: {} },
  Platform: { OS: 'ios', Version: '26', select: (o: Record<string, unknown>) => o.ios ?? o.default },
  Keyboard: { isVisible: () => false, metrics: () => undefined, addListener: sub, dismiss() {} },
  Appearance: { getColorScheme: () => 'light', addChangeListener: sub, setColorScheme() {} },
  AppState: { currentState: 'active', addEventListener: sub },
  AccessibilityInfo: { isReduceMotionEnabled: async () => false, isScreenReaderEnabled: async () => false, addEventListener: sub, announceForAccessibility() {} },
  Dimensions: { get: () => dims, addEventListener: sub }, useWindowDimensions: () => dims, useColorScheme: () => 'light',
  InteractionManager: { runAfterInteractions: () => ({ cancel() {} }) },
  PixelRatio: { get: () => 3, getFontScale: () => 1, roundToNearestPixel: (n: number) => n },
  PanResponder: { create: () => ({ panHandlers: {} }) },
  Linking: { openURL: async () => {}, addEventListener: sub, getInitialURL: async () => null }, Alert: { alert() {} }, Share: { share: async () => ({}) }, Vibration: { vibrate() {} },
  NativeModules: {}, NativeEventEmitter: class { addListener = sub; removeAllListeners() {} }, TurboModuleRegistry: { get: () => null, getEnforcing: () => null }, DeviceEventEmitter: { addListener: sub }, findNodeHandle: () => null, LayoutAnimation: { configureNext() {}, Presets: {} }, UIManager: {},
}));
mock.module('expo', () => ({ requireOptionalNativeModule: () => null, requireNativeModule: () => null }));
mock.module('expo-router', () => ({ useRouter: () => router, router, useLocalSearchParams: () => ({}), useGlobalSearchParams: () => ({}), useSegments: () => [], usePathname: () => '/', useNavigation: () => ({ setOptions() {}, addListener: () => () => {}, getState: () => ({ routes: [], index: 0 }) }), useFocusEffect: (f: () => void) => React.useEffect(f, [f]), useIsFocused: () => true, Stack: { Screen: () => null }, Link: el('Link'), Redirect: () => null }));
mock.module('@react-navigation/native', () => ({ NavigationContext: React.createContext(undefined), useNavigation: () => ({ setOptions() {}, addListener: () => () => {}, getState: () => ({ routes: [], index: 0 }), getParent: () => undefined, isFocused: () => true }), useRoute: () => ({ key: 'k', name: 'session/[id]', params: {} }), useIsFocused: () => true, useFocusEffect: (f: () => void) => React.useEffect(f, [f]) }));
mock.module('expo-haptics', () => ({ selectionAsync: async () => {}, impactAsync: async () => {}, notificationAsync: async () => {}, ImpactFeedbackStyle: {}, NotificationFeedbackType: {} }));
mock.module('expo-web-browser', () => ({ openBrowserAsync: async () => ({}), openAuthSessionAsync: async () => ({}), maybeCompleteAuthSession() {}, WebBrowserPresentationStyle: {} }));
mock.module('expo-device', () => ({ modelName: 'iPhone', isDevice: false, deviceName: 'phone' }));
mock.module('expo-notifications', () => ({ setNotificationHandler() {}, addNotificationResponseReceivedListener: sub, dismissNotificationAsync: async () => {}, getPresentedNotificationsAsync: async () => [], setBadgeCountAsync: async () => {} }));
mock.module('expo-secure-store', () => ({ getItemAsync: async () => null, setItemAsync: async () => {}, deleteItemAsync: async () => {}, getItem: () => null, setItem() {} }));
mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }), SafeAreaView: el('SafeAreaView'), SafeAreaProvider: el('SafeAreaProvider') }));
for (const icons of ['Feather', 'FontAwesome', 'Ionicons']) mock.module(`@expo/vector-icons/${icons}`, () => ({ default: el(icons) }));
mock.module('@expo/vector-icons', () => names('Feather FontAwesome Ionicons'));
mock.module('react-native-svg', () => ({ default: el('Svg'), ...names('Svg Path Circle Line Rect G Polyline Polygon Text Defs ClipPath SvgXml LinearGradient RadialGradient Stop Ellipse Mask TSpan') }));
const entering: any = new Proxy(() => entering, { get: () => entering });
mock.module('react-native-reanimated', () => ({
  default: { View: el('View'), Text: el('Text'), ScrollView: el('ScrollView'), FlatList: List, createAnimatedComponent: (c: unknown) => c }, createAnimatedComponent: (c: unknown) => c,
  ...Object.fromEntries('Easing FadeIn FadeOut FadeInDown FadeInUp FadeOutDown FadeOutUp LinearTransition Layout Keyframe SlideInDown SlideOutDown ReduceMotion Extrapolation'.split(' ').map((n) => [n, entering])),
  useSharedValue: (value: unknown) => React.useRef({ value, get() { return this.value; }, set(v: unknown) { this.value = v; } }).current, useAnimatedStyle: () => ({}), useAnimatedProps: () => ({}), useDerivedValue: (f: () => unknown) => ({ value: f() }), useAnimatedRef: () => React.useRef(null), useAnimatedScrollHandler: () => () => {}, useAnimatedReaction() {}, useReducedMotion: () => true,
  withTiming: (v: unknown) => v, withSpring: (v: unknown) => v, withDelay: (_: number, v: unknown) => v, withRepeat: (v: unknown) => v, withDecay: () => 0, withSequence: (...v: unknown[]) => v.at(-1), cancelAnimation() {}, runOnJS: (f: unknown) => f, runOnUI: (f: unknown) => f, interpolate: () => 0, interpolateColor: () => '#000',
}));

const { fixtureId, installMissingBackend, seedViewer, VIEWER_ID } = await import('../../../web/test-helpers/missingBackend');
// Every read stays unanswered, so the screen draws what its store holds.
await installMissingBackend({ answers: new Proxy({}, { has: () => true }) });
const { useInboxStore } = await import('@codecast/web/store/inboxStore');
const { GIST_VERSION } = await import('@codecast/shared/contracts/messageGist');
await seedViewer();
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
const TestRenderer = await import('react-test-renderer');
const { SessionScreen } = await import('../../app/session/[id]');
type Node = import('react-test-renderer').ReactTestInstance;

const CONV = fixtureId('noisyconversation');
const AT = Date.now() - 5 * 3_600_000;
const row = (id: string, second: number, role: string, content: string, over = {}) => ({ _id: fixtureId(id), message_uuid: id, role, content, timestamp: AT + second * 1000, ...over });

let root: import('react-test-renderer').ReactTestRenderer | undefined;
const settle = () => TestRenderer.act(async () => { await new Promise((r) => setTimeout(r, 50)); });
afterEach(async () => { await TestRenderer.act(async () => root?.unmount()); root = undefined; });
async function show(messages: unknown[], over: Record<string, unknown> = {}, agent_type = 'claude_code') {
  pushed.length = 0;
  const conversation = { _id: CONV, user_id: VIEWER_ID, is_own: true, owned_by_me: true, title: 'Noisy', status: 'active', agent_type, started_at: AT, updated_at: AT, message_count: messages.length };
  useInboxStore.setState({ sessions: { [CONV]: conversation }, conversations: { [CONV]: conversation }, messages: { [CONV]: messages }, commits: {}, pullRequests: {}, messageGists: {}, ...over } as any);
  await TestRenderer.act(async () => { root = TestRenderer.create(<SessionScreen id={CONV} />); });
  await settle();
}
const words = (n: Node | string = root!.root): string => (typeof n === 'string' ? n : n.children.map((c) => words(c as Node | string)).join(''));
/** The innermost thing to press that draws these words. */
const pressable = (said: string | RegExp) => {
  const hits = root!.root.findAll((n) => typeof n.type === 'string' && !!n.props.onPress && !n.props.disabled && (typeof said === 'string' ? words(n).includes(said) : said.test(words(n))));
  return hits.find((n) => !hits.some((m) => m !== n && n.findAll((x) => x === m).length));
};
const press = async (said: string | RegExp) => {
  const at = pressable(said);
  if (!at) throw new Error(`nothing to press that says ${said}`);
  await TestRenderer.act(async () => { at.props.onPress({ stopPropagation() {} }); });
  await settle();
};

const SHA = { retry: 'a1b2c3d4e5f60718', receipt: 'b2c3d4e5f6071829' };
const commit = (sha: string, second: number, message: string) => ({ [fixtureId(sha)]: { _id: fixtureId(sha), conversation_id: CONV, sha, repository: 'acme/shop', message, timestamp: AT + second * 1000, author_name: 'Dana', author_email: '', files_changed: 1, insertions: 2, deletions: 1, files: [] } });
const commits = { ...commit(SHA.retry, 10, 'Retry a failed payment once'), ...commit(SHA.receipt, 30, 'Show the refund on the receipt') };
const pr = { _id: fixtureId('pull47'), number: 47, title: 'Refunds for every shop', body: '', state: 'open', repository: 'acme/shop', author_github_username: 'dana', head_ref: 'refunds', created_at: AT + 20_000, updated_at: AT + 20_000, linked_session_ids: [CONV] };

test('commits and a pull request with nothing said between them are one line, which opens to each one', async () => {
  await show([row('m1', 1, 'assistant', 'Starting on refunds.'), row('m2', 60, 'assistant', 'Refunds are in.')], { commits, pullRequests: { [pr._id]: pr } });
  expect(words()).toContain('Show the refund on the receipt');
  expect(words()).not.toContain('Retry a failed payment once');
  expect(words()).not.toContain('Refunds for every shop');
  expect(words(pressable('Show the refund on the receipt')!)).toMatch(/[×+]\s?[23]\b|\b[23] (more|others?|commits?|changes?)/);
  await press('Show the refund on the receipt');
  for (const title of ['Retry a failed payment once', 'Refunds for every shop']) expect(words()).toContain(title);
  await press('Retry a failed payment once');
  expect(pushed.at(-1)).toBe(`/commit/acme/shop/${SHA.retry}`);
  await press('Refunds for every shop');
  expect(pushed.at(-1)).toBe('/pr/acme/shop/47');
});

test('words the reader sees between commits keep them on their own sides', async () => {
  const later = commit('c3d4e5f607182930', 50, 'Email the receipt');
  await show([row('m1', 1, 'assistant', 'Starting on refunds.'), row('m2', 40, 'assistant', 'Refunds are in.')], { commits: { ...commits, ...later } });
  expect(words()).toContain('Show the refund on the receipt');
  expect(words()).toContain('Email the receipt');
  expect(words()).not.toContain('Retry a failed payment once');
});

const FIRST = 'The checkout fix can go on because the payment change it waited for has landed.';
const REST = 'Read the new refund rules in the payments folder before touching the form, then run the whole checkout against the test shop and say what it charged.';
const machine = {
  'Automatic update': row('wake', 10, 'user', `${FIRST}\n\n${REST}`, { client_id: 'task-wait:ct-7:cleared' }),
  'Workflow task': row('brief', 10, 'user', `[Workflow harness — computed task] Written by the workflow script.\n  ${FIRST}\n\n  ${REST}`),
};
for (const [label, message] of Object.entries(machine)) {
  test(`${label}: one line with its first sentence, or its summary once written, which opens to the whole text`, async () => {
    await show([message, row('m2', 20, 'assistant', 'On it.')]);
    expect(words()).toContain(label);
    expect(words()).toContain(FIRST);
    expect(words()).not.toContain(REST);
    await press(FIRST);
    expect(words()).toContain(REST);
    await TestRenderer.act(async () => root!.unmount());

    await show([message, row('m2', 20, 'assistant', 'On it.')], { messageGists: { [message._id]: { _id: message._id, conversation_id: CONV, gist: 'Checkout is unblocked; test a refund', version: GIST_VERSION } } });
    expect(words()).toContain('Checkout is unblocked; test a refund');
    expect(words()).not.toContain(REST);
  });
}

const NOTE = '[internal]Checked the worker and told it to rebase.[/internal]';
const SAID = 'The refund form is ready to try.';
for (const [order, content] of [['before', `${NOTE}\n\n${SAID}`], ['after', `${SAID}\n\n${NOTE}`]]) {
  test(`a working note ${order} words for the person folds to a line that opens, and the words stay`, async () => {
    await show([row('m1', 10, 'assistant', content)]);
    expect(words()).toContain(SAID);
    expect(words()).not.toMatch(/\[\/?internal\]/);
    expect(words()).not.toContain('told it to rebase');
    await press(/internal note/i);
    expect(words()).toContain('Checked the worker and told it to rebase.');
    expect(words()).not.toMatch(/\[\/?internal\]/);
    expect(words()).toContain(SAID);
  });
}

test('a note that is the whole message, or comes before a pass, is one line that opens to its words', async () => {
  for (const content of [NOTE, `${NOTE}\n\n[pass]`]) {
    await show([row('m1', 10, 'assistant', content)]);
    expect(words()).not.toContain('told it to rebase');
    await press(/internal note|nothing for you|checked|update/i);
    expect(words()).toContain('Checked the worker and told it to rebase.');
    expect(words()).not.toMatch(/\[\/?(internal|pass)\]/);
    await TestRenderer.act(async () => root!.unmount());
  }
});

test('a tag in code, named in a sentence or never closed loses no words', async () => {
  for (const content of ['Write `[internal]a note[/internal]` to fold it.', 'Put [internal]a note[/internal] around it.', '[internal]Checking the queue.\n\nThe form is ready.']) {
    await show([row('m1', 10, 'assistant', content)]);
    for (const line of content.replace(/`/g, '').split('\n\n')) expect(words()).toContain(line);
    expect(words()).not.toMatch(/internal note/i);
    await TestRenderer.act(async () => root!.unmount());
  }
});

test('a short update is whole on its line', async () => {
  await show([row('wake', 10, 'user', 'The payment change is in, so go on.', { client_id: 'task-wait:ct-7:cleared' })]);
  expect(words()).toContain('The payment change is in, so go on.');
});

test('commits with only a closed run of tool calls between them are one line, and apart once it is open', async () => {
  const call = { tool_calls: [{ id: 't1', name: 'Bash', input: JSON.stringify({ command: 'bun test' }) }] };
  await show([row('m1', 1, 'assistant', 'Starting on refunds.'), row('m2', 5, 'assistant', '', call), row('m3', 20, 'assistant', '', { tool_calls: [{ ...call.tool_calls[0], id: 't2' }] })], { commits });
  expect(words()).toContain('Show the refund on the receipt+1 more');
  await press(/ran /i);
  expect(words()).toContain('Retry a failed payment once');
  expect(words()).not.toContain('+1 more');
});

test('a hosted session, which draws no pass lines, still keeps a note behind its own line', async () => {
  await show([row('m1', 10, 'assistant', NOTE)], {}, 'codecast');
  expect(words()).not.toContain('told it to rebase');
  await press(/internal note/i);
  expect(words()).toContain('told it to rebase');
});

test('a comment on words beside a note still draws under them', async () => {
  const m1 = row('m1', 10, 'assistant', `It is live.\n\n${NOTE}\n\nTry it now.`);
  await show([m1], { reviewComments: { [CONV]: [{ id: 'c1', messageId: m1._id, quote: 'Try it now.', body: 'Where do I find it?', blockIndex: 1, createdAt: AT }] } });
  expect(words().split('Where do I find it?')).toHaveLength(2);
});
