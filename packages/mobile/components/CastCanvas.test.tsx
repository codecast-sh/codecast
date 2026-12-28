// What the phone's canvas puts in its WebView when it draws a closed picture.
import { beforeAll, expect, mock, test } from 'bun:test';
import React from 'react';

const asked: string[][] = [];
const BYTES = 'data:image/png;base64,UkVBREVS';
const box = (name: string) => name;
mock.module('react-native', () => ({ View: 'View', TouchableOpacity: 'TouchableOpacity', StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 } }));
mock.module('@/components/CoverModal', () => ({ CoverModal: ({ visible, children }: any) => (visible ? children : null) }));
mock.module('@/components/RecordingMask', () => ({ RecordingMask: ({ children }: any) => children }));
mock.module('@/components/Themed', () => ({ Text: 'Text' }));
mock.module('expo-haptics', () => ({ impactAsync() {}, ImpactFeedbackStyle: {} }));
mock.module('@expo/vector-icons/FontAwesome', () => ({ default: 'FontAwesome' }));
mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0 }) }));
mock.module('@/lib/clipboard', () => ({ copyToClipboard() {} }));
mock.module('@/lib/links', () => ({ openLink() {} }));
mock.module('@/lib/convex', () => ({ CONVEX_ORIGIN: 'https://convex.test' }));
mock.module('@/lib/optionalNative', () => ({ optionalNative: () => box('WebView') }));
mock.module('@/constants/Theme', () => {
  const Theme = new Proxy({}, { get: () => '#123456' });
  return { Theme, CHROME_FONT_CAP: 1, themedStyles: (make: any) => make(Theme), useTheme: () => Theme, useAppearanceKey: () => 'classic:dark', getActiveScheme: () => 'dark' };
});
mock.module('@codecast/web/hooks/useClosedPicture', () => ({
  useClosedPictures: (tokens: string[]) => { asked.push(tokens); return tokens.map(() => ({ state: 'ready', url: BYTES })); },
}));

let TestRenderer: typeof import('react-test-renderer');
let CastCanvas: typeof import('./CastCanvas').CastCanvas;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  TestRenderer = await import('react-test-renderer');
  ({ CastCanvas } = await import('./CastCanvas'));
});

const TOKEN = 'ab'.repeat(16);
async function documentOf(code: string): Promise<string> {
  asked.length = 0;
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<CastCanvas code={code} live />); });
  await TestRenderer.act(async () => { r.root.findAllByType('TouchableOpacity' as any)[0]!.props.onPress(); });
  return r.root.findByType('WebView' as any).props.source.html;
}

test('a canvas without a script draws a closed picture with the bytes its reader may open', async () => {
  expect(await documentOf(`<img src="https://codecast.sh/i/${TOKEN}">`)).toContain(BYTES);
  expect(asked.at(-1)).toEqual([TOKEN]);
});

test('a canvas with a script never gets one: a grey box says why, and nothing is asked for', async () => {
  const html = await documentOf(`<img src="https://codecast.sh/i/${TOKEN}"><script>window.leak = document.images[0].src</script>`);
  expect(html).toContain('window.leak');
  expect(html).not.toContain(BYTES);
  expect(html).not.toContain(TOKEN);
  expect(decodeURIComponent(html.replace(/%(?![0-9a-f]{2})/gi, '%25'))).toContain('Closed picture: not shown where a script runs');
  expect(asked.flat()).toEqual([]);
});
