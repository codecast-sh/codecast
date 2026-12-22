// The phone's model sheet with a person's own arrangement: the pencil opens
// star, hide, pin and move controls on each row, a hidden model is reached from
// the eye-off count, and every control writes through the store the web picker
// reads, so the two apps show one list.
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import { MODEL_CONTROL_SIZE, SHEET_BACKDROP_STRIP, heldSheetHeight, modelSheetMaxHeight } from '../lib/modelSheetLayout';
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
  StyleSheet: { create: <T,>(s: T) => s, flatten: (s: unknown) => s, hairlineWidth: 1, absoluteFillObject: {} },
}));
mock.module('expo-haptics', () => ({ impactAsync: () => {}, ImpactFeedbackStyle: { Light: 'light' } }));
mock.module('@expo/vector-icons', () => ({ Feather: host('Feather'), FontAwesome: host('FontAwesome') }));
mock.module('@/components/Themed', () => ({ Text: host('Text'), TextInput: host('TextInput') }));
// The shell keeps the props it was given, so a test reads the cap the sheet asked for.
mock.module('@/components/BottomSheet', () => ({ BottomSheet: ({ children, maxHeight }: { children: React.ReactNode; maxHeight?: number }) => React.createElement('BottomSheet', { maxHeight }, children) }));
mock.module('@/components/ClaudeProfileSheetRows', () => ({ ClaudeProfileSheetRows: host('ProfileRows'), ClaudeProfileModelSheetRows: host('ProfileModelRows') }));

let TestRenderer: typeof import('react-test-renderer');
let store: typeof import('@codecast/web/store/inboxStore');
let sheet: typeof import('./ModelEffortSheet');
let contracts: typeof import('@codecast/shared/contracts');
let rails: typeof import('@codecast/shared/contracts/modelRail');

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  store = await import('@codecast/web/store/inboxStore');
  sheet = await import('./ModelEffortSheet');
  contracts = await import('@codecast/shared/contracts');
  rails = await import('@codecast/shared/contracts/modelRail');
}, 120_000);

const owner = {};
const st = () => store.useInboxStore.getState() as any;
const writes: Array<[string, unknown[]]> = [];
const mounted: import('react-test-renderer').ReactTestRenderer[] = [];

beforeEach(() => {
  for (const tree of mounted.splice(0)) TestRenderer.act(() => tree.unmount());
  writes.length = 0;
  store.useInboxStore.setState({ currentUser: { _id: 'u_me', default_models: {} }, pending: {} } as any);
  st()._setDispatch(async (action: string, args: unknown[]) => { writes.push([action, args]); return null; }, { owner });
});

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
  TestRenderer.act(() => { tree = TestRenderer.create(React.createElement(Sheet)); });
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
  expect(flat(pencil.props.style).width).toBeGreaterThanOrEqual(44);
  expect(flat(pencil.props.style).height).toBeGreaterThanOrEqual(44);
  expect(pencil.props.hitSlop).toBeUndefined();
  press(pencil);
  const controls = tree.root.findAll((n) => ['Star', 'Hide', 'Make default', 'Move up', 'Move down', 'Done'].includes(n.props.accessibilityLabel) && (n.type as unknown) === 'TouchableOpacity');
  expect(controls.length).toBe(1 + 4 * 5);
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

test('the pencil becomes a check mark named Done, in the same place, and Done ends arranging', () => {
  const tree = render();
  const pencil = tool(tree, 'Arrange models');
  expect(pencil.findByType('Feather' as never).props.name).toBe('edit-2');
  press(pencil);
  expect(tree.root.findAll((n) => n.props.accessibilityLabel === 'Arrange models').length).toBe(0);
  const done = tool(tree, 'Done');
  expect(done.findByType('Feather' as never).props.name).toBe('check');
  // The same element in the same row of the heading, the same 44 point box.
  expect(flat(done.props.style).width).toBe(44);
  expect(flat(done.props.style).height).toBe(44);
  press(done);
  expect(tree.root.findAll((n) => n.props.accessibilityLabel === 'Star').length).toBe(0);
  expect(tool(tree, 'Arrange models')).toBeDefined();
});
