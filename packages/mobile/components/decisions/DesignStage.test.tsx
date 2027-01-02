// A design card on the phone (contracts/designCard): answered from its pictures, and shown at full size in the gallery.
import { beforeAll, expect, mock, test } from 'bun:test';
import React, { useState } from 'react';

const host = (name: string) => name;
const Pressable = (props: any) => React.createElement('Pressable', { ...props, style: undefined, onPress: props.disabled ? undefined : props.onPress });
const TextInput = React.forwardRef((props: any, ref: any) => { React.useImperativeHandle(ref, () => ({ focus: () => {} })); return React.createElement('TextInput', props); });
mock.module('react-native', () => ({ View: host('View'), Image: host('Image'), ScrollView: host('ScrollView'), ActivityIndicator: host('ActivityIndicator'), Pressable, TextInput, useWindowDimensions: () => ({ width: 390, height: 844 }), StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1, absoluteFill: {} } }));
mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
mock.module('convex/react', () => ({ useConvexAuth: () => ({ isAuthenticated: true }) }));
mock.module('@/components/Themed', () => ({ Text: host('Text'), TextInput }));
mock.module('@/components/ClosedPicture', () => ({ ClosedPictureBox: host('ClosedPictureBox') }));
mock.module('@/components/RecordingMask', () => ({ RecordingMask: ({ children, style }: any) => React.createElement('Mask', { style }, children) }));
// The gallery's own paging and zoom are its own tests; here it is its slots at the page it is on.
mock.module('@/components/ImageGallery', () => ({
  ImageGallery: ({ items, initialIndex, foot, cover }: any) => {
    const [at, go] = useState(initialIndex);
    return React.createElement('Gallery', { alt: items[at].shot?.alt }, cover(at), foot(at, go));
  },
}));
mock.module('expo-haptics', () => ({ selectionAsync: async () => {} }));
mock.module('@expo/vector-icons/FontAwesome', () => ({ default: host('FontAwesome') }));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));
const palette = new Proxy({}, { get: () => '#000' });
mock.module('@/constants/Theme', () => ({ Spacing: { sm: 8, md: 12, lg: 16 }, BorderRadius: { sm: 4, md: 8, lg: 12, pill: 99 }, useTheme: () => palette, getActiveScheme: () => 'light', themedStyles: (f: any) => f(palette) }));
mock.module('@/lib/links', () => ({ openLink: () => {} }));
mock.module('@/lib/solColor', () => ({ mixColor: (a: string) => a }));
mock.module('@/lib/convex', () => ({ CONVEX_ORIGIN: 'https://convex.test' }));
mock.module('@/lib/optionalNative', () => ({ optionalNative: () => host('WebView') }));
mock.module('@/lib/serverSources', () => ({ serverImageSource: (uri: string) => ({ uri }), serverWebSource: (uri: string) => ({ uri }), serverWebNavigationAllowed: () => true }));
mock.module('@codecast/web/hooks/useClosedPicture', () => ({ useClosedPicture: () => ({ picture: { state: 'loading' }, retry: () => {} }) }));
mock.module('@codecast/web/hooks/pageEmbedQuery', () => ({ usePageEmbedQuery: () => ({}), pageGateKeys: () => '' }));
const state = { pageEmbeds: { proto: { slug: 'proto', version: 2 } } };
mock.module('@codecast/web/store/inboxStore', () => ({ useInboxStore: (f: any) => f(state) }));
mock.module('@codecast/web/hooks/useDecisionDraft', () => ({
  useDecisionDraft: () => { const [d, set] = useState<Record<string, any>>({}); return [d, (p: any) => set((cur) => ({ ...cur, ...(typeof p === 'function' ? p(cur) : p) }))]; },
}));

let TestRenderer: typeof import('react-test-renderer');
let AnswerControls: typeof import('./AnswerControls').AnswerControls;
let DesignStrip: typeof import('./DesignStage').DesignStrip;
beforeAll(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ AnswerControls } = await import('./AnswerControls'));
  ({ DesignStrip } = await import('./DesignStage'));
});

const look: any = new Proxy({ radius: 8 }, { get: (t: any, k) => t[k] ?? '#000' });
const shot = (name: string, width = 390, height = 760) => ({ src: `https://pics.test/${name}.png`, alt: name, width, height });
const versions = { kind: 'single' as const, options: [{ label: 'Big photo', shots: [shot('photo')] }, { label: 'Name card', shots: [shot('name')], page_slug: 'proto' }, { label: 'Neither' }], today_shots: [shot('today')] };

function mount(decision: any, ui?: (sent: any[]) => React.ReactElement, width = 358) {
  const sent: any[] = [];
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(ui ? ui(sent) : <AnswerControls decisionId="d1" decision={decision} onAnswer={(a) => sent.push(a)} look={look} ownWords />); });
  // The stage draws once it knows its width.
  const stage = () => r.root.findAll((n) => (n.type as unknown) === 'View' && n.props.testID === 'design-stage')[0];
  if (width && stage()) TestRenderer.act(() => { stage()!.props.onLayout({ nativeEvent: { layout: { width } } }); });
  const all = (type: string) => r.root.findAll((n) => (n.type as unknown) === type);
  const says = (n: any, words: string) => n.findAll((c: any) => (c.type as unknown) === 'Text' && [c.props.children].flat().join('') === words).length > 0;
  const button = (words: string, within = r.root) => within.findAll((n) => (n.type as unknown) === 'Pressable' && says(n, words)).at(-1)!;
  const named = (label: string) => r.root.findAll((n) => (n.type as unknown) === 'Pressable' && n.props.accessibilityLabel === label)[0]!;
  const press = (n: any) => TestRenderer.act(() => { n.props.onPress(); });
  return { r, sent, all, masks: () => all('Mask').map((n) => n.props.style), button, named, press, images: () => all('Image').map((i) => i.props.source.uri.split('/').pop()) };
}

test('versions swipe side by side with their answer under each; a press answers', () => {
  const m = mount(versions);
  const column = m.r.root.findAll((n) => n.props.testID === 'design-option-1')[0]!;
  expect(m.r.root.findAll((n) => n.props.testID === 'design-versions').length).toBeGreaterThan(0);
  m.press(m.button('Name card', column));
  expect(m.sent).toEqual([{ index: 1 }]);
  // One without a picture is under them, once.
  m.press(m.button('Neither'));
  expect(m.sent).toEqual([{ index: 1 }, { index: 2 }]);
});

test('today and new flip in the same frames', () => {
  const m = mount(versions);
  expect(m.images()).toEqual(['photo.png', 'name.png']);
  m.press(m.button('Today'));
  expect(m.images()).toEqual(['today.png', 'today.png']);
});

test('today shows over a prototype too, and a new screen that is not there today says so', () => {
  const m = mount({ kind: 'single', options: [{ label: 'A', shots: [], page_slug: 'proto' }, { label: 'B', shots: [shot('b'), shot('b2')] }], today_shots: [shot('old')] });
  m.press(m.button('Today'));
  expect(m.all('WebView')).toHaveLength(0);
  expect(m.images()).toEqual(['old.png', 'old.png']);
  m.press(m.button('New'));
  expect(m.all('WebView')).toHaveLength(1);
  const one = mount({ kind: 'single', options: [{ label: 'Ship', shots: [shot('new'), shot('extra')] }, { label: 'No' }], today_shots: [shot('old')] });
  one.press(one.button('Today'));
  expect(one.images()).toEqual(['old.png']);
  expect(one.button('Ship')).toBeDefined();
});

test('full size: labels step between versions, a page is tried there, and the one on screen is picked', () => {
  const m = mount(versions);
  m.press(m.named('photo'));
  const gallery = () => m.all('Gallery')[0]!;
  expect(gallery().props.alt).toBe('photo');
  m.press(m.button('Name card', gallery()));
  expect(gallery().props.alt).toBe('name');
  m.press(m.button('Try it', gallery()));
  expect(m.all('WebView')[0]!.props.source.uri).toContain('/cli/a/proto?');
  // Away from it the page stays mounted and laid out, out of reach, so what was done in it is there on the way back.
  const page = () => m.all('View', gallery()).find((v) => v.props.testID === 'design-page-proto')!.props;
  const reach = () => [page().pointerEvents, page().accessibilityElementsHidden, JSON.stringify(page().style).includes('"opacity":0')];
  expect(reach()).toEqual(['auto', false, false]);
  m.press(m.button('Picture', gallery()));
  expect(reach()).toEqual(['none', true, true]);
  expect(JSON.stringify(page().style)).not.toContain('display');
  m.press(m.button('Pick Name card', gallery()));
  expect(m.sent).toEqual([{ index: 1 }]);
  expect(m.all('Gallery')).toHaveLength(0);
});

test('one design to ship: its screens swipe, and what should change goes back as Revise', () => {
  const m = mount({ kind: 'single', options: [{ label: 'Build it', shots: [shot('wide', 1280, 800), shot('phone')] }, { label: 'No' }, { label: 'Revise' }] });
  expect(m.images()).toEqual(['wide.png', 'phone.png']);
  expect(m.button('Revise')).toBeUndefined();
  TestRenderer.act(() => { m.all('TextInput')[0]!.props.onChangeText('Bigger map'); });
  m.press(m.button('Send'));
  // The words go with any other answer too.
  m.press(m.button('Build it'));
  m.press(m.button('No'));
  expect(m.sent).toEqual([{ index: 2, text: 'Revise: Bigger map' }, { index: 0, text: 'Build it: Bigger map' }, { index: 1, text: 'No: Bigger map' }]);
});

test('an option with only a page shows the page', () => {
  const m = mount({ kind: 'single', options: [{ label: 'A', shots: [], page_slug: 'proto' }, { label: 'B', shots: [shot('b')] }] });
  expect(m.all('WebView')).toHaveLength(1);
});

test('a multi ticks under the pictures and sends them together', () => {
  const m = mount({ ...versions, kind: 'multi' });
  m.press(m.button('Name card'));
  m.press(m.button('Send this answer'));
  expect(m.sent).toEqual([{ json: [1] }]);
});

test('a version and its answer fit one screen, whatever shape its picture is', () => {
  for (const [w, h] of [[390, 844], [1280, 800], [390, 2400]] as const) {
    const m = mount({ kind: 'single', options: [{ label: 'A', shots: [shot('a', w, h)] }, { label: 'B', shots: [shot('b', w, h)] }] });
    const stage = m.r.root.findAll((n) => (n.type as unknown) === 'View' && n.props.testID === 'design-stage')[0]!;
    TestRenderer.act(() => { stage.props.onLayout({ nativeEvent: { layout: { width: 358 } } }); });
    const column = m.r.root.findAll((n) => (n.type as unknown) === 'View' && n.props.testID === 'design-option-0')[0]!;
    const box = column.findAll((n) => (n.type as unknown) === 'View' && n.props.style?.width && n.props.style.alignSelf === 'center')[0]!.props.style;
    // A third of the screen for what stands above, and an answer row under it; the next version shows at the edge.
    expect(box.width / (w / h)).toBeLessThanOrEqual(844 * 0.7 - 56);
    expect(column.props.style[0].width).toBeLessThanOrEqual(Math.round(358 * 0.78));
    expect(column.props.style[0].width).toBeGreaterThanOrEqual(180);
  }
});

test('a docked card names each version, opens it full size, and is answered there', () => {
  const m = mount(null, (sent) => <DesignStrip decision={versions as any} decisionId="d1" pick={{ onPick: (i) => sent.push(i) }} />);
  expect(m.images()).toEqual(['photo.png', 'name.png']);
  m.press(m.button('Name card'));
  const gallery = m.all('Gallery')[0]!;
  expect(gallery.props.alt).toBe('name');
  m.press(m.button('Pick Name card', gallery));
  expect(m.sent).toEqual([1]);
});

test("one design's own answer comes first, before the others", () => {
  const m = mount({ kind: 'single', options: [{ label: 'Drop' }, { label: 'Build', shots: [shot('wide', 1280, 800)] }, { label: 'Change' }] });
  const words = m.all('Text').map((n) => [n.props.children].flat().join(''));
  const order = ['Drop', 'Build', 'Change'].sort((a, b) => words.indexOf(a) - words.indexOf(b));
  expect(order).toEqual(['Build', 'Drop', 'Change']);
});

test('nothing is laid out before the width is known, and a label says its name without the recommended mark', () => {
  const d = { kind: 'single', options: [{ label: 'A (recommended)', shots: [shot('a')] }, { label: 'B', shots: [shot('b')] }] };
  expect(mount(d, undefined, 0).images()).toEqual([]);
  const m = mount(d);
  expect(m.images()).toEqual(['a.png', 'b.png']);
  expect(m.button('A')).toBeDefined();
});

test('a docked picture fills its tile', () => {
  const m = mount(null, () => <DesignStrip decision={versions as any} decisionId="d1" />);
  expect(m.masks()).toEqual([{ width: '100%', height: '100%' }, { width: '100%', height: '100%' }]);
});
