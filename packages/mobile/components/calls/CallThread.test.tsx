// The huddle thread's message box on the phone, mounted with the real chat bar
// and the real composer under it, driven by typing and presses. A call's
// thread keeps only MAX_CALL_CHAT_TEXT characters of a line (callChat.post),
// so past that the send waits with the count beside it and the text stays in
// the box; nothing longer is ever posted, and nothing is cut on the way in.
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { MAX_CALL_CHAT_TEXT, MAX_CHAT_CONTENT } from '@codecast/convex/convex/chatText';

const host = (name: string) => name;
const none = () => null;
const pressable = (name: string) => (props: any) => React.createElement(name, props);
mock.module('@/components/KeyboardAvoidingView', () => ({ KeyboardAvoidingView: host('KeyboardAvoidingView') }));
mock.module('react-native', () => ({
  View: host('View'), FlatList: host('FlatList'), ScrollView: host('ScrollView'), Image: host('Image'),
  ActivityIndicator: host('ActivityIndicator'), KeyboardAvoidingView: host('KeyboardAvoidingView'),
  Pressable: pressable('Pressable'), TouchableOpacity: pressable('TouchableOpacity'),
  // The full-screen editor draws only while open, as on the phone.
  Modal: (props: any) => (props.visible ? React.createElement('Modal', props) : null),
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios ?? o.default },
  StyleSheet: { create: <T,>(s: T) => s, flatten: (s: unknown) => s, hairlineWidth: 1, absoluteFillObject: {} },
  Keyboard: { dismiss: () => {}, isVisible: () => false, addListener: () => ({ remove: () => {} }) },
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));
mock.module('@expo/vector-icons/FontAwesome', () => ({ default: host('FontAwesome') }));
mock.module('expo-haptics', () => ({ impactAsync: async () => {}, selectionAsync: async () => {}, ImpactFeedbackStyle: { Light: 'light' } }));

// What the thread posted, as callChat.post received it.
const posted: { room_key: string; text: string }[] = [];
mock.module('convex/react', () => ({
  useMutation: () => async (args: { room_key: string; text: string }) => void posted.push(args),
  useConvex: () => ({}),
}));
mock.module('@codecast/convex/convex/_generated/api', () => ({
  api: { callChat: { post: 'callChat:post' }, transcripts: { getLive: 'transcripts:getLive', webGetCall: 'transcripts:webGetCall' } },
}));
const storeState = { drafts: {} as Record<string, unknown>, setDraft: () => {}, clearDraft: () => {} };
mock.module('@codecast/web/store/inboxStore', () => ({
  useMyUserId: () => 'me',
  useInboxStore: Object.assign((selector: (s: typeof storeState) => unknown) => selector(storeState), { getState: () => storeState }),
}));
mock.module('@codecast/web/hooks/useQueryNoThrow', () => ({ useQueryNoThrow: () => ({ data: undefined }) }));
mock.module('@codecast/web/hooks/useCoarseNow', () => ({ useCoarseNow: () => 0 }));
mock.module('@codecast/web/hooks/useChatTyping', () => ({ useTypingReporter: () => ({ onTyping: () => {}, stop: () => {} }) }));
mock.module('@codecast/web/components/chat/chatTypes', () => ({ attachmentKind: () => 'image' }));
mock.module('@codecast/web/components/calls/roomThreadModel', () => ({
  buildPassages: () => [], callThreadRows: (rows: unknown[]) => rows, isEventRow: () => false, mergeTimeline: () => [], roomEventText: () => '',
}));
mock.module('@codecast/web/lib/pendingUploads', () => ({ awaitUpload: async () => null, releaseUpload: () => {} }));
mock.module('@codecast/web/lib/imagePlaceholder', () => ({ insertImagePlaceholder: (text: string) => ({ text }), dropImagePlaceholder: (text: string) => text }));

const THEME = new Proxy({}, { get: () => '#123456' }) as Record<string, string>;
mock.module('@/components/Themed', () => ({ Text: host('Text'), TextInput: host('TextInput') }));
mock.module('@/constants/Theme', () => ({
  CHROME_FONT_CAP: 1.2, chipText: {}, Theme: THEME, Spacing: new Proxy({}, { get: () => 8 }),
  themedStyles: (build: (t: typeof THEME, look: string) => unknown) => build(THEME, 'classic'), useTheme: () => THEME,
}));
mock.module('@/lib/solColor', () => ({ mixColor: (a: string) => a }));
mock.module('@/lib/popups', () => ({ appAlert: () => {}, showActionSheet: () => {} }));
mock.module('@/lib/gestureHandler', () => ({ GestureHandlerRootView: host('GestureHandlerRootView'), NativePressable: pressable('NativePressable') }));
mock.module('@/lib/uploadToStorage', () => ({ uploadUriToStorage: async () => null }));
mock.module('@/lib/screenRecordingSend', () => ({
  beginScreenRecording: async () => null, discardScreenRecording: () => {}, pickScreenRecording: async () => null,
  recordingUpload: async () => null, screenRecordingContent: () => '',
}));
// No microphone here: a send goes straight through, as with dictation off.
mock.module('@/lib/dictation', () => ({
  useDictation: () => ({ send: (fn: () => void) => fn(), placeholder: (p: string) => p, onSelectionChange: undefined, active: false, shown: false, sendWaiting: false }),
}));
mock.module('@/components/DictateControls', () => ({ DICTATE_SEND_SLOP: {}, DictateControls: none, sendSlotIsStop: (canSend: boolean, canStop: boolean) => !canSend && canStop }));
mock.module('@/hooks/useKeyboardUp', () => ({ useKeyboardUp: () => false }));
mock.module('@/hooks/useUndoBarAnchor', () => ({ useUndoBarAnchor: () => ({ ref: undefined, onLayout: undefined }) }));
mock.module('@/components/SessionItem', () => ({ PulsingDot: none }));
mock.module('@/components/ImageGallery', () => ({ ImageGallery: none }));
mock.module('@/components/chat/ImageViewer', () => ({ ImageViewer: none }));
mock.module('@/components/chat/MessageRow', () => ({ MessageRow: none }));
mock.module('@/components/chat/MentionStrip', () => ({ MentionStrip: none }));
mock.module('@/components/chat/chatUpload', () => ({
  composerAttachments: () => [], startUpload: async () => null, forgetUpload: () => {},
  chooseImageSource: () => {}, pickImages: async () => [], pickFiles: async () => [],
}));

let TestRenderer: typeof import('react-test-renderer');
let CallThread: typeof import('./CallThread').CallThread;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as any).requestAnimationFrame ??= (fn: () => void) => setTimeout(fn, 0);
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ CallThread } = await import('./CallThread'));
});
beforeEach(() => { posted.length = 0; });

function mount() {
  let tree!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { tree = TestRenderer.create(<CallThread roomKey="room:1" rows={[]} />); });
  const box = () => tree.root.findByType('TextInput' as any);
  const send = () => tree.root.findByProps({ accessibilityLabel: 'Send' });
  const count = () => tree.root.findAllByProps({ testID: 'composer-over-limit' }).find((n) => typeof n.type === 'string') ?? null;
  const paste = (text: string) => TestRenderer.act(() => box().props.onChangeText(text));
  const press = async () => { await TestRenderer.act(async () => { send().props.onPress(); }); };
  return { box, send, count, paste, press };
}

test("a call thread's limit is its own, shorter than team chat's", () => {
  expect(MAX_CALL_CHAT_TEXT).toBe(4_000);
  expect(MAX_CALL_CHAT_TEXT).toBeLessThan(MAX_CHAT_CONTENT);
});

test('the box keeps every character of a paste, however long', () => {
  const ui = mount();
  expect(ui.box().props.maxLength).toBeUndefined();
  const pasted = 'x'.repeat(9_000);
  ui.paste(pasted);
  expect(ui.box().props.value).toBe(pasted);
});

test('a line at the limit posts whole', async () => {
  const ui = mount();
  const line = 'x'.repeat(MAX_CALL_CHAT_TEXT);
  ui.paste(line);
  expect(ui.count()).toBeNull();
  await ui.press();
  expect(posted).toEqual([{ room_key: 'room:1', text: line, attachments: undefined } as any]);
  expect(posted[0].text.length).toBe(4_000);
});

test('one character past it the send waits, the count shows, and nothing is posted or cut', async () => {
  const ui = mount();
  const line = 'x'.repeat(MAX_CALL_CHAT_TEXT + 1);
  ui.paste(line);
  expect(ui.count()!.props.children).toBe('4,001 / 4,000');
  expect(ui.send().props.accessibilityState).toEqual({ disabled: true });
  await ui.press();
  expect(posted).toEqual([]);
  expect(ui.box().props.value).toBe(line);
});

test("team chat's 6,000-character message is held here: the thread would keep only 4,000 of it", async () => {
  const ui = mount();
  ui.paste('x'.repeat(6_000));
  expect(ui.count()!.props.children).toBe('6,000 / 4,000');
  await ui.press();
  expect(posted).toEqual([]);

  // Shortened to what the count asks for, it goes, all of it.
  ui.paste('x'.repeat(3_999));
  expect(ui.count()).toBeNull();
  await ui.press();
  expect(posted.map((p) => p.text.length)).toEqual([3_999]);
});
