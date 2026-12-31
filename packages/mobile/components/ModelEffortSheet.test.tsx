// The phone's model sheet with a person's own arrangement: the pencil opens
// star, hide, pin and move controls on each row, a hidden model is reached from
// the eye-off count, and every control writes through the store the web picker
// reads, so the two apps show one list.
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import { profilesHeight, LIST_FADE_HEIGHT, MODEL_CONTROL_SIZE, MODEL_FONT_CAP, SHEET_BACKDROP_STRIP, clampScroll, hasMoreBelow, heldSheetHeight, keepPlaceAnchor, modelSheetMaxHeight } from '../lib/modelSheetLayout';
import fs from 'node:fs';
import React from 'react';

const host = (name: string) => name;
// The window the sheet is drawn in, and the top safe area: a test sets them to try another phone.
let screen = { width: 375, height: 667, fontScale: 1, scale: 2 };
let topInset = 20;
mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: topInset, bottom: 0, left: 0, right: 0 }) }));
mock.module('react-native', () => ({
  View: host('View'), Text: host('Text'), TextInput: host('TextInput'), Image: host('Image'), ScrollView: host('ScrollView'),
  TouchableOpacity: host('TouchableOpacity'), Pressable: host('Pressable'),
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios ?? o.default },
  Dimensions: { get: () => ({ width: 402, height: 874 }) },
  useWindowDimensions: () => screen,
  StyleSheet: { create: <T,>(s: T) => s, flatten: (s: unknown) => s, hairlineWidth: 1, absoluteFillObject: {}, absoluteFill: {} },
}));
mock.module('expo-haptics', () => ({ impactAsync: () => {}, ImpactFeedbackStyle: { Light: 'light' } }));
mock.module('@expo/vector-icons', () => ({ Feather: host('Feather'), FontAwesome: host('FontAwesome') }));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));
mock.module('@/components/Themed', () => ({ Text: host('Text'), TextInput: host('TextInput') }));
// The shell keeps the props it was given, so a test reads the cap the sheet asked for.
mock.module('@/components/BottomSheet', () => ({ BottomSheet: ({ children, maxHeight }: { children: React.ReactNode; maxHeight?: number }) => React.createElement('BottomSheet', { maxHeight }, children) }));
mock.module('@/components/ClaudeProfileSheetRows', () => ({ ClaudeProfileSheetRows: host('ProfileRows'), ClaudeProfileModelSheetRows: host('ProfileModelRows') }));

let TestRenderer: typeof import('react-test-renderer');
let store: typeof import('@codecast/web/store/inboxStore');
let sheet: typeof import('./ModelEffortSheet');
let contracts: typeof import('@codecast/shared/contracts');
let rails: typeof import('@codecast/shared/contracts/modelRail');
// Loaded after the mocks: the palette module reaches for react-native.
let palette: typeof import('../constants/Theme');

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  store = await import('@codecast/web/store/inboxStore');
  sheet = await import('./ModelEffortSheet');
  contracts = await import('@codecast/shared/contracts');
  rails = await import('@codecast/shared/contracts/modelRail');
  palette = await import('../constants/Theme');
}, 120_000);

const owner = {};
const st = () => store.useInboxStore.getState() as any;
const writes: Array<[string, unknown[]]> = [];
const mounted: import('react-test-renderer').ReactTestRenderer[] = [];

beforeEach(() => {
  for (const tree of mounted.splice(0)) TestRenderer.act(() => tree.unmount());
  writes.length = scrolls.length = 0;
  store.useInboxStore.setState({ currentUser: { _id: 'u_me', default_models: {} }, pending: {} } as any);
  st()._setDispatch(async (action: string, args: unknown[]) => { writes.push([action, args]); return null; }, { owner });
});

type ScrollMove = { y: number; animated: boolean };
/** Every scroll the sheet asked its list for. */
const scrolls: ScrollMove[] = [];
let setOpen: (open: boolean) => void = () => {};
function render(modelKey = 'default') {
  const Sheet = () => {
    const [open, setOpenState] = React.useState(true);
    setOpen = setOpenState;
    const pref = (store.useInboxStore((s: any) => s.currentUser?.model_preferences?.claude)) as any;
    const rail = rails.modelRail({ agentType: 'claude_code', launch: true, pref })!;
    return React.createElement(sheet.ModelEffortSheet, {
      visible: open, onClose: () => setOpenState(false), models: rail.models, hidden: rail.hidden, agentType: 'claude_code',
      efforts: rail.efforts, modelKey, effortKey: null, onSelect: () => {},
    });
  };
  let tree!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { tree = TestRenderer.create(React.createElement(Sheet), { createNodeMock: (el) => ((el.type as unknown) === 'ScrollView' ? { scrollTo: (to: ScrollMove) => scrolls.push(to) } : null) }); });
  mounted.push(tree);
  return tree;
}
// The model names in the order the sheet draws them: the listed rows, then the hidden ones when shown.
const labels = (tree: import('react-test-renderer').ReactTestRenderer) =>
  tree.root.findAll((n) => (n.type as unknown) === 'Text' && n.props.testID === 'model-label').map((n) => n.props.children as string);
const tool = (tree: import('react-test-renderer').ReactTestRenderer, label: string, index = 0) =>
  tree.root.findAll((n) => n.props.accessibilityLabel === label)[index]!;
// The foot of the list: an eye and "N hidden".
const hiddenToggle = (tree: import('react-test-renderer').ReactTestRenderer) => {
  const found = tree.root.findAll((n) => (n.type as unknown) === 'TouchableOpacity' && /^\d+ hidden$/.test(texts(n).join('')));
  if (!found[0]) throw new Error('no hidden toggle');
  return found[0];
};
const texts = (n: import('react-test-renderer').ReactTestInstance) => n.findAllByType('Text' as never).map((t) => String(t.props.children).replace(/,/g, ''));
const flat = (style: unknown): Record<string, any> => Object.assign({}, ...[style].flat(3).filter(Boolean));
type Tree = import('react-test-renderer').ReactTestRenderer;
const scroller = (tree: Tree) => tree.root.findByType('ScrollView' as never);
const press = (el: { props: { onPress: () => void } }) => TestRenderer.act(() => { el.props.onPress(); });

test('the pencil opens the arrangement controls, and star, hide and move write the preference', () => {
  const tree = render();
  expect(labels(tree)).toEqual(['Default', 'Fable', 'Opus', 'Sonnet', 'Haiku']);
  press(tool(tree, 'Arrange models'));
  // Controls are per row: the first model row (Fable) is the first Star.
  press(tool(tree, 'Star', 2));
  expect(st().currentUser.model_preferences.claude).toEqual({ starred: ['sonnet'] });
  expect(labels(tree)).toEqual(['Default', 'Sonnet', 'Fable', 'Opus', 'Haiku']);
  press(tool(tree, 'Hide', 0));
  press(tool(tree, 'Move down', 0));
  // Each control sends the operation it means, never the whole list.
  expect(writes.map((w) => w[1])).toEqual([
    ['claude', { op: 'star', key: 'sonnet' }],
    ['claude', { op: 'hide', key: 'sonnet' }],
    ['claude', { op: 'move', key: 'fable', before: 'haiku', shown: ['fable', 'opus', 'haiku'], after: 'opus' }],
  ]);
});

test('a hidden model leaves the list and comes back from the hidden count', () => {
  st().setModelPreference('claude', { op: 'hide', key: 'fable' });
  const tree = render();
  expect(labels(tree)).toEqual(['Default', 'Opus', 'Sonnet', 'Haiku']);
  press(hiddenToggle(tree));
  expect(JSON.stringify(tree.toJSON())).toContain('Fable');
  press(tool(tree, 'Arrange models'));
  press(tool(tree, 'Show'));
  expect(st().currentUser.model_preferences).toEqual({});
});

test('the hidden row says "N hidden", and a hidden row shows Show without arranging and keeps full colour', () => {
  st().setModelPreference('claude', { op: 'hide', key: 'fable' });
  st().setModelPreference('claude', { op: 'hide', key: 'haiku' });
  const tree = render();
  expect(texts(hiddenToggle(tree))).toEqual(['2 hidden']);
  press(hiddenToggle(tree));
  // Show is on the row with no pencil pressed, and pressing it writes the preference.
  expect(tool(tree, 'Show', 0)).toBeDefined();
  expect(tree.root.findAll((n) => n.props.accessibilityLabel === 'Show').length).toBe(2);
  expect(JSON.stringify(tree.toJSON())).toContain('Fastest');
  press(tool(tree, 'Show', 0));
  expect(st().currentUser.model_preferences.claude.hidden.length).toBe(1);
  // Nothing fades a hidden row: no opacity on it or on what sits in it.
  const faded = scroller(tree).findAll((x) => !!x.props.style && flat(x.props.style).opacity !== undefined && flat(x.props.style).opacity !== 1);
  expect(faded.length).toBe(0);
});

test('an arrow that would change nothing is off: at an end, and across the line under the starred models', () => {
  st().setModelPreference('claude', { op: 'star', key: 'opus' });
  const tree = render();
  press(tool(tree, 'Arrange models'));
  // Listed: Opus (starred), Fable, Sonnet, Haiku.
  const off = (label: string) => [0, 1, 2, 3].map((i) => tool(tree, label, i).props.accessibilityState.disabled);
  expect(off('Move up')).toEqual([true, true, false, false]);
  expect(off('Move down')).toEqual([true, false, false, true]);
});

test('pinning writes the default model, as on the web', () => {
  const tree = render();
  press(tool(tree, 'Arrange models'));
  press(tool(tree, 'Make default', 1));
  expect(st().currentUser.default_models).toEqual({ claude: 'opus' });
  expect(writes.at(-1)).toEqual(['setDefaultModel', ['claude', 'opus']]);
});

test('a sheet opens plain: closing it leaves arranging and the hidden list', () => {
  st().setModelPreference('claude', { op: 'hide', key: 'fable' });
  const tree = render();
  press(tool(tree, 'Arrange models'));
  press(hiddenToggle(tree));
  expect(tree.root.findAll((n) => n.props.accessibilityLabel === 'Star').length).toBeGreaterThan(0);
  TestRenderer.act(() => setOpen(false));
  TestRenderer.act(() => setOpen(true));
  // No arrange controls, and the hidden model is not listed until the count is pressed again.
  expect(tree.root.findAll((n) => n.props.accessibilityLabel === 'Star').length).toBe(0);
  expect(JSON.stringify(tree.toJSON())).not.toContain('Fable');
  press(hiddenToggle(tree));
  expect(JSON.stringify(tree.toJSON())).toContain('Fable');
});

test('Move down on the last starred row puts it below the one under it, and is off at the end of the group', () => {
  // Opus was moved up once, then Sonnet and Haiku starred: the list reads Sonnet, Haiku, Opus, Fable.
  st().setModelPreference('claude', { op: 'move', key: 'opus', before: 'fable', shown: ['fable', 'opus', 'sonnet', 'haiku'], after: null });
  st().setModelPreference('claude', { op: 'star', key: 'sonnet' });
  st().setModelPreference('claude', { op: 'star', key: 'haiku' });
  const tree = render();
  expect(labels(tree)).toEqual(['Default', 'Sonnet', 'Haiku', 'Opus', 'Fable']);
  press(tool(tree, 'Arrange models'));
  press(tool(tree, 'Move down', 0));
  expect(labels(tree)).toEqual(['Default', 'Haiku', 'Sonnet', 'Opus', 'Fable']);
  // Sonnet now ends the starred group: its Move down is off.
  expect(tool(tree, 'Move down', 1).props.accessibilityState.disabled).toBe(true);
});

// ---- A long list scrolls, and the sheet keeps its place while arranging ----

const inside = (root: import('react-test-renderer').ReactTestInstance, node: import('react-test-renderer').ReactTestInstance) => {
  for (let up = node.parent; up; up = up.parent) if (up === root) return true;
  return false;
};
const content = (tree: Tree) => tree.root.findAll((n) => typeof n.props.onLayout === 'function' && (n.type as unknown) === 'View')[0]!;
const layoutOf = (tree: Tree, height: number) => TestRenderer.act(() => { content(tree).props.onLayout({ nativeEvent: { layout: { height } } }); });

test('the height rule: the window under the top inset and a strip of backdrop, never under a floor', () => {
  // The smallest phone (375x667, 20 points of status bar): the sheet leaves the strip and the bar.
  expect(modelSheetMaxHeight(667, 20)).toBe(667 - 20 - SHEET_BACKDROP_STRIP);
  // A tall phone with a notch gets more room, a taller window more still.
  expect(modelSheetMaxHeight(874, 59)).toBe(874 - 59 - SHEET_BACKDROP_STRIP);
  expect(modelSheetMaxHeight(874, 59)).toBeGreaterThan(modelSheetMaxHeight(667, 20));
  // There is always backdrop left to tap above the sheet.
  for (const [h, top] of [[667, 20], [812, 47], [932, 59]]) expect(modelSheetMaxHeight(h, top) + top).toBeLessThan(h);
  // A window too small to say anything better still gets a usable sheet.
  expect(modelSheetMaxHeight(300, 20)).toBe(240);
});

test('the sheet asks the shell for the cap of its window, and a short list is only capped, never stretched', () => {
  const tree = render();
  const shell = tree.root.findByType('BottomSheet' as never);
  expect(shell.props.maxHeight).toBe(modelSheetMaxHeight(667, 20));
  // The content has no fixed height of its own while at rest: a short list keeps its natural height.
  expect(flat(content(tree).props.style).height).toBeUndefined();
  screen = { ...screen, height: 874 }; topInset = 59;
  const big = render();
  expect(big.root.findByType('BottomSheet' as never).props.maxHeight).toBe(modelSheetMaxHeight(874, 59));
  screen = { ...screen, height: 667 }; topInset = 20;
});

test('only the model rows scroll: the heading with the pencil and Effort stay outside the scroll view', () => {
  st().setModelPreference('claude', { op: 'hide', key: 'fable' });
  const tree = render();
  const scroll = scroller(tree);
  const rowsInScroll = tree.root.findAll((n) => n.props.testID === 'model-label').every((n) => inside(scroll, n));
  expect(rowsInScroll).toBe(true);
  expect(inside(scroll, hiddenToggle(tree))).toBe(true);
  // The heading, the pencil and the effort section are not in it.
  expect(inside(scroll, tool(tree, 'Arrange models'))).toBe(false);
  const outside = (text: string) => tree.root.findAll((n) => (n.type as unknown) === 'Text' && n.props.children === text);
  expect(outside('Model').length).toBe(1);
  expect(inside(scroll, outside('Model')[0]!)).toBe(false);
  expect(outside('Effort').length).toBe(1);
  expect(inside(scroll, outside('Effort')[0]!)).toBe(false);
  // The rows' scroll view is the part that gives way: it shrinks, and takes the room a held height leaves. No least height, which would show as a gap under a short list.
  const style = flat(scroll.props.style);
  expect(style.flexShrink).toBe(1);
  expect(style.minHeight).toBeUndefined();
});

test('the sheet holds its height while arranging, and lets go when arranging ends', () => {
  const tree = render();
  layoutOf(tree, 410);
  expect(flat(content(tree).props.style).height).toBeUndefined();
  press(tool(tree, 'Arrange models'));
  // The rows change height with their controls: the height measured at the press is kept exactly, so the pencil stays.
  expect(flat(content(tree).props.style).height).toBe(410);
  layoutOf(tree, 410);
  expect(flat(content(tree).props.style).height).toBe(410);
  // Leaving restores the natural height, which is the same as at rest, so the pencil is where it was.
  press(tool(tree, 'Done'));
  expect(flat(content(tree).props.style).height).toBeUndefined();
  // Closing the sheet while arranging lets go too.
  press(tool(tree, 'Arrange models'));
  expect(flat(content(tree).props.style).height).toBe(410);
  TestRenderer.act(() => setOpen(false));
  expect(flat(content(tree).props.style).height).toBeUndefined();
  expect(heldSheetHeight(true, null)).toBeUndefined();
  expect(heldSheetHeight(false, 410)).toBeUndefined();
  expect(heldSheetHeight(true, 410)).toBe(410);
});

test('taller rows and the hidden list scroll inside the held height, they never grow the sheet', () => {
  st().setModelPreference('claude', { op: 'hide', key: 'fable' });
  const tree = render();
  layoutOf(tree, 380);
  press(tool(tree, 'Arrange models'));
  const style = flat(content(tree).props.style);
  // An exact height, not a least one: an arranged row is taller than a plain one, and a sheet that grew would lift the pencil.
  expect(style.height).toBe(380);
  expect(style.minHeight).toBeUndefined();
  // On a window that turned smaller it still gives way to the cap.
  expect(style.flexShrink).toBe(1);
});

test('with a profile chosen its models scroll in the same place, the profiles scroll above, and no arranging height is held', () => {
  const profile = { id: 'glm', name: 'GLM', models: [{ id: 'glm-5' }] };
  const at = (chosen: string | null) => React.createElement(sheet.ModelEffortSheet, {
    visible: true, onClose: () => {}, models: rails.modelRail({ agentType: 'claude_code', launch: true })!.models, agentType: 'claude_code', efforts: ['default', 'high'],
    modelKey: 'default', effortKey: null, onSelect: () => {}, profileScope: { profiles: [profile], profile: chosen, model: null, onPick: () => {} } as any,
  });
  let tree!: Tree;
  TestRenderer.act(() => { tree = TestRenderer.create(at(null)); });
  mounted.push(tree);
  const scrolls = () => tree.root.findAllByType('ScrollView' as never);
  layoutOf(tree, 400);
  press(tool(tree, 'Arrange models'));
  expect(flat(content(tree).props.style).height).toBe(400);
  TestRenderer.act(() => tree.update(at('glm')));
  expect(scrolls().length).toBe(2);
  expect(inside(scrolls()[0]!, tree.root.findByType('ProfileRows' as never))).toBe(true);
  expect(flat(scrolls()[0]!.props.style)).toMatchObject({ flexGrow: 0, flexShrink: 0, maxHeight: 197 });
  expect(inside(scrolls()[1]!, tree.root.findByType('ProfileModelRows' as never))).toBe(true);
  // There is no pencil here to keep in place, and no Done to let the height go.
  expect(flat(content(tree).props.style).height).toBeUndefined();
});

test('hiding the model in use, or the default, is off and says why, and presses write nothing', () => {
  st().setDefaultModel?.('claude', 'sonnet');
  store.useInboxStore.setState({ currentUser: { _id: 'u_me', default_models: { claude: 'sonnet' } } } as any);
  const tree = render('opus');
  press(tool(tree, 'Arrange models'));
  writes.length = 0;
  const inUse = tool(tree, "Can't hide the model in use");
  const pinned = tool(tree, "Can't hide your default");
  for (const el of [inUse, pinned]) {
    expect(el.props.accessibilityState.disabled).toBe(true);
    expect(flat(el.props.style).opacity).toBeLessThan(1);
    press(el);
  }
  expect(writes).toEqual([]);
  expect(st().currentUser.model_preferences).toBeUndefined();
  // Every other row keeps a working Hide.
  const hides = tree.root.findAll((n) => n.props.accessibilityLabel === 'Hide');
  expect(hides.length).toBe(2);
  expect(hides.every((h) => h.props.accessibilityState.disabled === false)).toBe(true);
  press(hides[0]!);
  expect(writes.length).toBe(1);
});

test('each control is a 44 point square with no hit slop, and five of them fit beside no name at 375 wide', () => {
  const tree = render();
  const pencil = tool(tree, 'Arrange models');
  // The heading's control is as wide as the word Done needs, and never under the square.
  expect(flat(pencil.props.style)).toMatchObject({ width: 'auto', minWidth: MODEL_CONTROL_SIZE });
  expect(flat(pencil.props.style).height).toBeGreaterThanOrEqual(44);
  expect(pencil.props.hitSlop).toBeUndefined();
  press(pencil);
  const controls = tree.root.findAll((n) => ['Star', 'Hide', 'Make default', 'Move up', 'Move down'].includes(n.props.accessibilityLabel) && (n.type as unknown) === 'TouchableOpacity');
  expect(controls.length).toBe(4 * 5);
  for (const c of controls) {
    expect(flat(c.props.style).width).toBeGreaterThanOrEqual(44);
    expect(flat(c.props.style).height).toBeGreaterThanOrEqual(44);
    expect(c.props.hitSlop).toBeUndefined();
  }
  expect(MODEL_CONTROL_SIZE).toBe(44);
  // The five side by side, with their gaps, are narrower than the sheet's content on the smallest phone: the name sits above them.
  const viewAbove = (n: import('react-test-renderer').ReactTestInstance) => { let up = n.parent!; while ((up.type as unknown) !== 'View') up = up.parent!; return up; };
  const row = viewAbove(tool(tree, 'Star', 0));
  const gap = flat(row.props.style).gap ?? 0;
  expect(5 * 44 + 4 * gap).toBeLessThanOrEqual(375 - 40);
  const names = viewAbove(row).findAll((n) => n.props.testID === 'model-label');
  expect(names.length).toBe(1);
  expect(viewAbove(row).findAll((n) => (n.type as unknown) === 'Text')[0] === names[0]).toBe(true);
});

test('while arranging a row is a plain View, so each control is its own element, and at rest the row is one button', () => {
  const tree = render();
  const rowsAtRest = tree.root.findAll((n) => (n.type as unknown) === 'TouchableOpacity' && n.findAll((c) => c.props.testID === 'model-label').length > 0);
  expect(rowsAtRest.length).toBe(5);
  press(tool(tree, 'Arrange models'));
  // Fable's Star has no touchable above it but the control's own.
  const star = tool(tree, 'Star', 0);
  let touchables = 0;
  for (let up: any = star.parent; up; up = up.parent) if ((up.type as unknown) === 'TouchableOpacity') touchables++;
  expect(touchables).toBe(0);
  // The rows being arranged are no touchable at all: only the Default row still picks.
  const pickable = tree.root.findAll((n) => (n.type as unknown) === 'TouchableOpacity' && n.findAll((c) => c.props.testID === 'model-label').length > 0);
  expect(pickable.length).toBe(1);
  expect(pickable[0]!.props.disabled).toBeUndefined();
});

test('the pencil becomes the word Done, in the same place, and Done ends arranging', () => {
  const tree = render();
  const pencil = tool(tree, 'Arrange models');
  expect(pencil.findByType('Feather' as never).props.name).toBe('edit-2');
  const place = flat(pencil.props.style);
  press(pencil);
  expect(tree.root.findAll((n) => n.props.accessibilityLabel === 'Arrange models').length).toBe(0);
  const done = tool(tree, 'Done');
  // The word alone: a tick is the mark of the chosen model right below it.
  expect(texts(done)).toEqual(['Done']);
  expect(done.findAll((n) => ['Feather', 'FontAwesome'].includes(n.type as string)).length).toBe(0);
  // The same element in the same row of the heading, with the same box, against the right edge where the ticks are.
  expect(flat(done.props.style)).toEqual(place);
  expect(place).toMatchObject({ height: 44, minWidth: 44, alignItems: 'flex-end' });
  press(done);
  expect(tree.root.findAll((n) => n.props.accessibilityLabel === 'Star').length).toBe(0);
  expect(tool(tree, 'Arrange models')).toBeDefined();
});

// ---- Dragging the list, and keeping its place ----

test('a drag that starts on a name or beside the icons is the list\'s: everything in a scroll view sits in a view that takes the touch', () => {
  const taken = (tree: Tree) => tree.root.findAllByType('ScrollView' as never).map((s) => s.children.map((c) => typeof c !== 'string' && c.findAll((n) => (n.type as unknown) === 'View')[0]!.props.onStartShouldSetResponder?.()));
  st().setModelPreference('claude', { op: 'hide', key: 'fable' });
  const tree = render();
  expect(taken(tree)).toEqual([[true]]);
  press(tool(tree, 'Arrange models'));
  expect(taken(tree)).toEqual([[true]]);
  // The profiles above the models scroll on their own, so they need it too.
  let both!: Tree;
  TestRenderer.act(() => { both = TestRenderer.create(React.createElement(sheet.ModelEffortSheet, {
    visible: true, onClose: () => {}, models: rails.modelRail({ agentType: 'claude_code', launch: true })!.models, agentType: 'claude_code', efforts: ['default'],
    modelKey: 'default', effortKey: null, onSelect: () => {}, profileScope: { profiles: [], profile: null, model: null, onPick: () => {} } as any,
  })); });
  mounted.push(both);
  expect(taken(both)).toEqual([[true], [true]]);
});

const VIEWPORT = 100;
/** Lays the list out as the phone would: rows of these heights one under another. Reports the rows from the last up, since no order is promised. */
const layRows = async (tree: Tree, plain: number, arranged = plain) => {
  const reports: Array<() => void> = [];
  let y = 0;
  for (const row of scroller(tree).findAll((n) => typeof n.props.onLayout === 'function' && ['View', 'TouchableOpacity'].includes(n.type as string)).slice(1)) {
    const height = row.findAll((n) => n.props.accessibilityLabel === 'Star').length ? arranged : plain;
    const box = { y, height };
    reports.unshift(() => row.props.onLayout({ nativeEvent: { layout: box } }));
    y += height;
  }
  const area = scroller(tree).findAll((n) => (n.type as unknown) === 'View')[0]!;
  await TestRenderer.act(async () => {
    area.props.onLayout({ nativeEvent: { layout: { height: y } } });
    for (const report of reports) report();
    scroller(tree).props.onLayout({ nativeEvent: { layout: { height: VIEWPORT } } });
    await new Promise((done) => setTimeout(done, 5));
  });
};
const dragTo = (tree: Tree, y: number) => TestRenderer.act(() => {
  scroller(tree).props.onScrollBeginDrag();
  scroller(tree).props.onScroll({ nativeEvent: { contentOffset: { y } } });
});

test('the pencil pressed partway down keeps the row at the top edge where it is, and so does Done', async () => {
  const tree = render();
  // Default, Fable, Opus, Sonnet, Haiku at 40 each.
  await layRows(tree, 40);
  dragTo(tree, 70);
  press(tool(tree, 'Arrange models'));
  // Nothing moves before the taller rows are laid out.
  expect(scrolls).toEqual([]);
  await layRows(tree, 40, 80);
  // Opus was 10 under the edge at 80. Its row now starts at 120.
  expect(scrolls).toEqual([{ y: 110, animated: false }]);
  press(tool(tree, 'Done'));
  await layRows(tree, 40);
  expect(scrolls.at(-1)).toEqual({ y: 70, animated: false });
  expect(scrolls.length).toBe(2);
});

test('at the top of the list the pencil scrolls nothing, and a drag wins over a move still waiting', async () => {
  const tree = render();
  await layRows(tree, 40);
  press(tool(tree, 'Arrange models'));
  await layRows(tree, 40, 80);
  press(tool(tree, 'Done'));
  await layRows(tree, 40);
  expect(scrolls).toEqual([]);
  dragTo(tree, 70);
  press(tool(tree, 'Arrange models'));
  dragTo(tree, 60);
  await layRows(tree, 40, 80);
  // Nor does a later change of the rows, such as a star, move the list.
  press(tool(tree, 'Star', 1));
  await layRows(tree, 40, 80);
  expect(scrolls).toEqual([]);
});

test('a sheet closed partway down opens at the top, where the pencil scrolls nothing', async () => {
  const tree = render();
  await layRows(tree, 40);
  dragTo(tree, 70);
  TestRenderer.act(() => setOpen(false));
  TestRenderer.act(() => setOpen(true));
  await layRows(tree, 40);
  press(tool(tree, 'Arrange models'));
  await layRows(tree, 40, 80);
  expect(scrolls).toEqual([]);
});

test('"N hidden" at the end of a long list scrolls the hidden models into view, never past the end', async () => {
  st().setModelPreference('claude', { op: 'hide', key: 'fable' });
  const tree = render();
  // Default, Opus, Sonnet, Haiku and the count: 200 in a window of 100, scrolled to its end.
  await layRows(tree, 40);
  dragTo(tree, 100);
  press(hiddenToggle(tree));
  expect(scrolls).toEqual([]);
  await layRows(tree, 40);
  // The count sits at 160, but the list, now 240, ends 100 after 140.
  expect(scrolls).toEqual([{ y: 140, animated: true }]);
  // Closing them asks for nothing.
  press(hiddenToggle(tree));
  await layRows(tree, 40);
  expect(scrolls.length).toBe(1);
});

test('while arranging the hidden models are already listed, so "N hidden" goes to them at once and says it is open', async () => {
  st().setModelPreference('claude', { op: 'hide', key: 'fable' });
  const tree = render();
  await layRows(tree, 40);
  press(tool(tree, 'Arrange models'));
  await layRows(tree, 40, 80);
  expect(hiddenToggle(tree).props.accessibilityState.expanded).toBe(true);
  press(hiddenToggle(tree));
  // Default 40, three arranged at 80, the count at 280, the hidden row to 360.
  expect(scrolls).toEqual([{ y: 260, animated: true }]);
  // It is no switch here: Done closes the list again.
  press(tool(tree, 'Done'));
  expect(hiddenToggle(tree).props.accessibilityState.expanded).toBe(false);
});

test('the rules for the place: the first row whose top is in view, and no offset past either end', () => {
  const rows = new Map([['a', { y: 0, height: 40 }], ['b', { y: 40, height: 40 }], ['c', { y: 80, height: 40 }]]);
  expect(keepPlaceAnchor(['a', 'b', 'c'], rows, 0)).toBeNull();
  expect(keepPlaceAnchor(['a', 'b', 'c'], rows, 30)).toEqual({ key: 'b', above: 10 });
  expect(keepPlaceAnchor(['a', 'b', 'c'], rows, 40)).toEqual({ key: 'b', above: 0 });
  // Only a cut row is left: it is held by the same distance above the edge.
  expect(keepPlaceAnchor(['a', 'b', 'c'], rows, 90)).toEqual({ key: 'c', above: -10 });
  // A row not drawn yet is no anchor.
  expect(keepPlaceAnchor(['a', 'new'], rows, 30)).toEqual({ key: 'a', above: -30 });
  expect(keepPlaceAnchor([], rows, 30)).toBeNull();
  expect([clampScroll(50, 200, 100), clampScroll(150, 200, 100), clampScroll(-5, 200, 100), clampScroll(50, 80, 100)]).toEqual([50, 100, 0, 0]);
});

// ---- The list goes on: a fade over the lower edge ----

/** The fade over the rows' lower edge: the one view with pointerEvents none after the scroll view. */
const fadeOf = (tree: Tree) => tree.root.findAll((n) => (n.type as unknown) === 'View' && n.props.pointerEvents === 'none' && flat(n.props.style).marginTop === -LIST_FADE_HEIGHT);
/** Reports the list at rest as a phone with this content and viewport would: the heights and where the finger left it. */
const measure = (tree: Tree, content: number, viewport: number, offset = 0) => TestRenderer.act(() => {
  const area = scroller(tree).findAll((n) => (n.type as unknown) === 'View')[0]!;
  area.props.onLayout({ nativeEvent: { layout: { height: content } } });
  scroller(tree).props.onLayout({ nativeEvent: { layout: { height: viewport } } });
  scroller(tree).props.onScroll({ nativeEvent: { contentOffset: { y: offset } } });
});

test('the rule for more below: rows under the lower edge, a point of slack, nothing before the list is measured', () => {
  expect([hasMoreBelow(0, 300, 100), hasMoreBelow(198, 300, 100), hasMoreBelow(199, 300, 100), hasMoreBelow(0, 100, 100), hasMoreBelow(0, 300, 0)]).toEqual([true, true, false, false, false]);
});

test('a list longer than its window fades over its lower edge, and the fade is gone at the end and when the list fits', () => {
  const tree = render();
  // Not measured yet, and a list that fits: no fade.
  expect(fadeOf(tree).length).toBe(0);
  measure(tree, 100, 100);
  expect(fadeOf(tree).length).toBe(0);
  measure(tree, 300, 100);
  expect(fadeOf(tree).length).toBe(1);
  // Dragged part of the way it stays, at the end it goes, and back up it returns.
  measure(tree, 300, 100, 120);
  expect(fadeOf(tree).length).toBe(1);
  measure(tree, 300, 100, 200);
  expect(fadeOf(tree).length).toBe(0);
  measure(tree, 300, 100, 150);
  expect(fadeOf(tree).length).toBe(1);
});

test('the fade takes no touch and no room: it lies after the rows, over their edge, and Effort stays where it was', () => {
  const tree = render();
  measure(tree, 300, 100);
  const [fade] = fadeOf(tree);
  // Taken by no touch: neither it nor anything in it is a target, so a press or a drag goes to the row under it.
  expect(fade!.props.pointerEvents).toBe('none');
  // The margin cancels the height, so the sheet is as tall with it as without.
  const style = flat(fade!.props.style);
  expect(style.height + style.marginTop).toBe(0);
  expect(style.position).toBeUndefined();
  expect(style.flexShrink).toBe(0);
  // Laid out right after the scroll view, in the same column, before the Effort heading.
  const column = scroller(tree).parent!;
  const kids = column.children.filter((c) => typeof c !== 'string') as import('react-test-renderer').ReactTestInstance[];
  const at = (n: import('react-test-renderer').ReactTestInstance) => kids.findIndex((k) => k.findAll((x) => x === n).length > 0);
  expect(at(fade!) - at(scroller(tree))).toBe(1);
});

test('the fade is painted in the sheet\'s own colour, from clear to solid, in both palettes', () => {
  // The shell paints the sheet in Theme.cardBg; the fade has to end in that colour or it shows as a band.
  expect(fs.readFileSync(new URL('./BottomSheet.tsx', import.meta.url), 'utf8')).toMatch(/sheet: \{\s*backgroundColor: Theme\.cardBg/);
  // The fade stack reads a #rrggbb colour and mixes it with an alpha suffix; both palettes give one.
  for (const p of [palette.SolarizedLight, palette.SolarizedDark]) expect(p.cardBg).toMatch(/^#[0-9a-f]{6}$/i);
  const tree = render();
  measure(tree, 300, 100);
  // The stack's first layer is clear, its last the solid sheet colour.
  const layers = fadeOf(tree)[0]!.findAll((n) => (n.type as unknown) === 'View' && typeof flat(n.props.style).backgroundColor === 'string').map((n) => flat(n.props.style).backgroundColor as string);
  expect(layers.length).toBeGreaterThan(2);
  const hex = (c: string) => { const [r, g, b] = c.slice(1).match(/../g)!.map((x) => parseInt(x, 16)); return `rgba(${r},${g},${b},1)`; };
  expect(layers[0]).toMatch(/,0\)$/);
  expect(layers.at(-1)).toBe(hex(palette.Theme.cardBg));
});

test('the profile list above the models has the same fade over its own edge, and each list fades on its own', () => {
  const profileScope = { profiles: [], profile: null, model: null, onPick: () => {} } as any;
  let tree!: Tree;
  TestRenderer.act(() => {
    tree = TestRenderer.create(React.createElement(sheet.ModelEffortSheet, { visible: true, onClose: () => {}, models: [{ key: 'default', label: 'Default' }], hidden: [], agentType: 'claude_code', efforts: [], modelKey: 'default', effortKey: null, onSelect: () => {}, profileScope } as any));
  });
  mounted.push(tree);
  const lists = tree.root.findAllByType('ScrollView' as never);
  expect(lists.length).toBe(2);
  const [profiles, models] = lists as [typeof lists[number], typeof lists[number]];
  const report = (list: typeof lists[number], content: number, viewport: number, offset = 0) => TestRenderer.act(() => {
    list.findAll((n) => (n.type as unknown) === 'View')[0]!.props.onLayout({ nativeEvent: { layout: { height: content } } });
    list.props.onLayout({ nativeEvent: { layout: { height: viewport } } });
    list.props.onScroll({ nativeEvent: { contentOffset: { y: offset } } });
  });
  /** Which lists a fade lies right after. */
  const faded = () => {
    const kids = profiles.parent!.children.filter((c) => typeof c !== 'string') as import('react-test-renderer').ReactTestInstance[];
    const at = (n: import('react-test-renderer').ReactTestInstance) => kids.findIndex((k) => k === n || k.findAll((x) => x === n).length > 0);
    const after = fadeOf(tree).map((f) => at(f) - 1);
    return [profiles, models].map((l) => after.includes(at(l)));
  };
  report(profiles, 200, 200);
  report(models, 100, 100);
  expect(faded()).toEqual([false, false]);
  report(profiles, 300, 200);
  expect(faded()).toEqual([true, false]);
  report(models, 300, 100);
  expect(faded()).toEqual([true, true]);
  report(profiles, 300, 200, 100);
  expect(faded()).toEqual([false, true]);
});

test('a profile list past its share ends in the middle of a row, so the fade always cuts a name', () => {
  // Rows as the largest text size lays them out: Default, then a name over an id.
  const rows = [{ y: 28, height: 50 }, { y: 78, height: 80 }, { y: 158, height: 80 }, { y: 238, height: 80 }, { y: 318, height: 80 }];
  // The share ends between two rows: down to the middle of the next, or back to the middle of the one before.
  expect([profilesHeight(241, rows), profilesHeight(230, rows), profilesHeight(200, rows)]).toEqual([278, 198, 198]);
  // Near its end the list shows whole, and one within its share keeps it.
  expect([profilesHeight(390, rows), profilesHeight(398, rows), profilesHeight(500, rows)]).toEqual([398, 398, 500]);
  // Not all measured yet, or nothing to measure: the share.
  expect([profilesHeight(241, [...rows.slice(0, 4), undefined]), profilesHeight(241, [])]).toEqual([241, 241]);
});

test('the sheet gives the profile list that height once its rows report, and a profile that goes no longer counts', () => {
  const profiles = [1, 2, 3, 4].map((n) => ({ id: `p${n}`, name: `P${n}`, models: [] }));
  const at = (shown: typeof profiles) => React.createElement(sheet.ModelEffortSheet, { visible: true, onClose: () => {}, models: [{ key: 'default', label: 'Default' }], hidden: [], agentType: 'claude_code', efforts: [], modelKey: 'default', effortKey: null, onSelect: () => {}, profileScope: { profiles: shown, profile: null, model: null, onPick: () => {} } } as any);
  let tree!: Tree;
  TestRenderer.act(() => { tree = TestRenderer.create(at(profiles)); });
  mounted.push(tree);
  const height = () => flat(tree.root.findAllByType('ScrollView' as never)[0]!.props.style).maxHeight;
  const share = height();
  const report = (index: number, y: number, h: number) => TestRenderer.act(() => tree.root.findByType('ProfileRows' as never).props.onRow(index, { nativeEvent: { layout: { y, height: h } } }));
  for (const i of [0, 1, 2, 3]) report(i, i * 66, 66);
  expect(height()).toBe(share);
  report(4, 264, 66);
  // 197 of share, and the rows' middles at 165 and 231.
  expect([share, height()]).toEqual([197, 165]);
  TestRenderer.act(() => tree.update(at(profiles.slice(0, 1))));
  expect(height()).toBe(share);
});

// ---- The largest text size ----

test('the sheet\'s text holds to a cap, so the Effort labels stay whole words and the models keep room', () => {
  st().setModelPreference('claude', { op: 'hide', key: 'fable' });
  const tree = render();
  const allText = () => tree.root.findAll((n) => (n.type as unknown) === 'Text');
  const capOf = (t: { props: { maxFontSizeMultiplier?: number } }) => t.props.maxFontSizeMultiplier;
  const words = (t: import('react-test-renderer').ReactTestInstance) => [t.props.children].flat().join('');
  for (const level of ['default', 'low', 'medium', 'high', 'xhigh', 'max']) {
    const pill = allText().filter((t) => words(t) === level);
    expect(pill.length).toBe(1);
    expect(capOf(pill[0]!)).toBe(palette.CHROME_FONT_CAP);
  }
  for (const heading of ['Model', 'Effort', '1 hidden']) expect(capOf(allText().find((t) => words(t) === heading)!)).toBe(palette.CHROME_FONT_CAP);
  // A model's name and hint grow too, further, and still stop: free, one row fills the list at the largest size.
  const names = allText().filter((t) => t.props.testID === 'model-label');
  expect(names.length).toBe(4);
  for (const name of names) expect(capOf(name)).toBe(MODEL_FONT_CAP);
  expect(allText().filter((t) => ['Your saved default model', 'Best for everyday, complex tasks'].includes(words(t))).map(capOf)).toEqual([MODEL_FONT_CAP, MODEL_FONT_CAP]);
  expect(MODEL_FONT_CAP).toBeGreaterThan(palette.CHROME_FONT_CAP);
  // Arranging: the word Done, the names of the rows with controls, and the hidden row.
  press(tool(tree, 'Arrange models'));
  expect(capOf(allText().find((t) => words(t) === 'Done')!)).toBe(palette.CHROME_FONT_CAP);
  for (const name of allText().filter((t) => t.props.testID === 'model-label')) expect(capOf(name)).toBe(MODEL_FONT_CAP);
  // No text of the sheet is left to grow without a limit.
  for (const t of allText()) expect(capOf(t)).toBeLessThanOrEqual(MODEL_FONT_CAP);
});

// ---- Scrolling in the step of the layout ----

/** One layout pass, reported in this order (the content, then each row by its position, then the viewport) with no turn between. */
const layPass = (tree: Tree, plain: number, arranged: number, order: (steps: Array<() => void>) => Array<() => void>) => {
  const steps: Array<() => void> = [];
  let y = 0;
  for (const row of scroller(tree).findAll((n) => typeof n.props.onLayout === 'function' && ['View', 'TouchableOpacity'].includes(n.type as string)).slice(1)) {
    const height = row.findAll((n) => n.props.accessibilityLabel === 'Star').length ? arranged : plain;
    const box = { y, height };
    steps.push(() => row.props.onLayout({ nativeEvent: { layout: box } }));
    y += height;
  }
  const area = scroller(tree).findAll((n) => (n.type as unknown) === 'View')[0]!;
  steps.push(() => area.props.onLayout({ nativeEvent: { layout: { height: y } } }));
  steps.push(() => scroller(tree).props.onLayout({ nativeEvent: { layout: { height: VIEWPORT } } }));
  TestRenderer.act(() => { for (const step of order(steps)) step(); });
};

test('the move runs in the layout report that completes it, in whatever order the reports come, before any later turn', () => {
  const orders: Record<string, (s: Array<() => void>) => Array<() => void>> = {
    'as drawn': (s) => s,
    'last first': (s) => [...s].reverse(),
    'content first': (s) => [s[s.length - 2]!, ...s.slice(0, -2), s[s.length - 1]!],
    'content last': (s) => [...s.slice(0, -2).reverse(), s[s.length - 2]!, s[s.length - 1]!],
  };
  for (const [name, order] of Object.entries(orders)) {
    const tree = render();
    layPass(tree, 40, 40, (s) => s);
    dragTo(tree, 70);
    scrolls.length = 0;
    press(tool(tree, 'Arrange models'));
    layPass(tree, 40, 80, order);
    // Nothing waited for a timer: the move is already made, once, from the numbers of that layout.
    expect({ name, scrolls }).toEqual({ name, scrolls: [{ y: 110, animated: false }] });
    press(tool(tree, 'Done'));
    layPass(tree, 40, 40, order);
    expect({ name, scrolls: scrolls.slice(1) }).toEqual({ name, scrolls: [{ y: 70, animated: false }] });
  }
});

test('a layout report that never comes leaves the move to the next turn, with what was reported', async () => {
  const tree = render();
  layPass(tree, 40, 40, (s) => s);
  dragTo(tree, 70);
  scrolls.length = 0;
  press(tool(tree, 'Arrange models'));
  // The content reports, the row it is waiting for does not: nothing moves in this step.
  layPass(tree, 40, 80, (s) => s.slice(-2, -1));
  expect(scrolls).toEqual([]);
  await TestRenderer.act(async () => { await new Promise((done) => setTimeout(done, 5)); });
  expect(scrolls.length).toBe(1);
});

test('"N hidden" opening rows is made in the report of the list\'s new height, not before and not a turn later', () => {
  st().setModelPreference('claude', { op: 'hide', key: 'fable' });
  const tree = render();
  layPass(tree, 40, 40, (s) => s);
  scrolls.length = 0;
  press(hiddenToggle(tree));
  expect(scrolls).toEqual([]);
  layPass(tree, 40, 40, (s) => s);
  expect(scrolls.length).toBe(1);
});
