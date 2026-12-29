// What the phone's canvas puts in its WebView when it draws a closed picture.
import { beforeAll, expect, mock, test } from 'bun:test';
import React from 'react';

const asked: string[][] = [];
/** Links opened through the app, and links handed straight to the system browser. */
const opened: string[] = [];
const system: string[] = [];
const BYTES = 'data:image/png;base64,UkVBREVS';
const box = (name: string) => name;
mock.module('react-native', () => ({ View: 'View', TouchableOpacity: 'TouchableOpacity', StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 }, Platform: { OS: 'ios' }, ActivityIndicator: 'ActivityIndicator', Text: 'Text', Linking: { canOpenURL: async () => true, openURL: async (url: string) => { system.push(url); } } }));
mock.module('@/components/CoverModal', () => ({ CoverModal: ({ visible, children }: any) => (visible ? children : null) }));
mock.module('@/components/RecordingMask', () => ({ RecordingMask: ({ children }: any) => children }));
mock.module('@/components/Themed', () => ({ Text: 'Text' }));
mock.module('expo-haptics', () => ({ impactAsync() {}, ImpactFeedbackStyle: {} }));
mock.module('@expo/vector-icons/FontAwesome', () => ({ default: 'FontAwesome' }));
mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0 }) }));
mock.module('@/lib/clipboard', () => ({ copyToClipboard() {} }));
mock.module('@/lib/links', () => ({ openLink: async (url: string) => { opened.push(url); }, opensInApp: (url: string) => url.startsWith('https://codecast.sh/') }));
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
let r: import('react-test-renderer').ReactTestRenderer;
const shown = () => r.root.findAllByType('WebView' as any).length;
async function webViewOf(code: string): Promise<any> {
  asked.length = 0;
  await TestRenderer.act(async () => { r = TestRenderer.create(<CastCanvas code={code} live />); });
  await TestRenderer.act(async () => { r.root.findAllByType('TouchableOpacity' as any)[0]!.props.onPress(); });
  return r.root.findByType('WebView' as any).props;
}
const documentOf = async (code: string): Promise<string> => (await webViewOf(code)).source.html;

test('a canvas without a script draws a closed picture with the bytes its reader may open, as a whole page too', async () => {
  const img = `<img src="https://codecast.sh/i/${TOKEN}">`;
  for (const code of [img, `<!doctype html><html><body>${img}</body></html>`]) {
    expect(await documentOf(code)).toContain(BYTES);
    expect(asked.at(-1)).toEqual([TOKEN]);
  }
});

test('a canvas with a script never gets one: a grey box says why, and nothing is asked for', async () => {
  const html = await documentOf(`<img src="https://codecast.sh/i/${TOKEN}"><script>window.leak = document.images[0].src</script>`);
  expect(html).toContain('window.leak');
  expect(html).not.toContain(BYTES);
  expect(html).not.toContain(TOKEN);
  expect(decodeURIComponent(html.replace(/%(?![0-9a-f]{2})/gi, '%25'))).toContain('Closed picture: not shown where a script runs');
  expect(asked.flat()).toEqual([]);
});

test('a tapped link opens through the app, never the system browser, and the canvas stays', async () => {
  const { createOnShouldStartLoadWithRequest } = await import('react-native-webview/lib/WebViewShared');
  const props = await webViewOf('<a href="https://codecast.sh/tasks/ct-4102">task</a><script>1</script>');
  const loads: Array<[string, boolean]> = [];
  const ask = createOnShouldStartLoadWithRequest((ok, url) => { loads.push([url, ok]); }, props.originWhitelist, props.onShouldStartLoadWithRequest);
  const urls = ['about:blank', 'about:srcdoc', 'https://codecast.sh/tasks/ct-4102', 'mailto:alex@acme.dev', 'data:text/html,x', 'file:///etc/hosts'];
  const press = (url: string) => TestRenderer.act(async () => { ask({ nativeEvent: { url, lockIdentifier: 1 } } as any); });
  await press('https://example.com/');
  expect(shown()).toBe(1);
  loads.length = opened.length = 0;
  for (const url of urls) await press(url);
  expect(loads).toEqual(urls.map((url, i) => [url, i < 2]));
  expect(opened).toEqual(['https://codecast.sh/tasks/ct-4102', 'mailto:alex@acme.dev']);
  expect(system).toEqual([]);
  // Its screen would open under the canvas, so the canvas is gone.
  expect(shown()).toBe(0);
});

test("the closed card of a canvas with a script never shows text from before the script ran", async () => {
  const card = async (code: string) => {
    await TestRenderer.act(async () => { r = TestRenderer.create(<CastCanvas code={code} live />); });
    return r.root.findAllByType('Text' as any).map((t) => t.props.children);
  };
  const body = '<p>NOT RUNNING, frames 0</p>';
  expect(await card(`<div data-canvas-title="Owl">${body}</div><script>1</script>`)).toEqual(['Owl']);
  expect(await card(`${body}<script>1</script>`)).toEqual(['Interactive']);
  expect(await card(`<div data-canvas-title="Owl">${body}</div>`)).toEqual(['Owl', 'NOT RUNNING, frames 0']);
});
