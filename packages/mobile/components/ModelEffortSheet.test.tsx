// The phone's model sheet with a person's own arrangement: the pencil opens
// star, hide, pin and move controls on each row, a hidden model is reached from
// the eye-off count, and every control writes through the store the web picker
// reads, so the two apps show one list.
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('react-native', () => ({
  View: host('View'), Text: host('Text'), TextInput: host('TextInput'), Image: host('Image'), ScrollView: host('ScrollView'),
  TouchableOpacity: host('TouchableOpacity'), Pressable: host('Pressable'),
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios ?? o.default },
  Dimensions: { get: () => ({ width: 402, height: 874 }) },
  StyleSheet: { create: <T,>(s: T) => s, flatten: (s: unknown) => s, hairlineWidth: 1, absoluteFillObject: {} },
}));
mock.module('expo-haptics', () => ({ impactAsync: () => {}, ImpactFeedbackStyle: { Light: 'light' } }));
mock.module('@expo/vector-icons', () => ({ Feather: host('Feather'), FontAwesome: host('FontAwesome') }));
mock.module('@/components/Themed', () => ({ Text: host('Text'), TextInput: host('TextInput') }));
mock.module('@/components/BottomSheet', () => ({ BottomSheet: ({ children }: { children: React.ReactNode }) => React.createElement('View', null, children) }));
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
function render() {
  const Sheet = () => {
    const [open, setOpenState] = React.useState(true);
    setOpen = setOpenState;
    const pref = (store.useInboxStore((s: any) => s.currentUser?.model_preferences?.claude)) as any;
    const rail = rails.modelRail({ agentType: 'claude_code', launch: true, pref })!;
    return React.createElement(sheet.ModelEffortSheet, {
      visible: open, onClose: () => setOpenState(false), models: rail.models, hidden: rail.hidden, agentType: 'claude_code',
      efforts: rail.efforts, modelKey: 'default', effortKey: null, onSelect: () => {},
    });
  };
  let tree!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { tree = TestRenderer.create(React.createElement(Sheet)); });
  mounted.push(tree);
  return tree;
}
const labels = (tree: import('react-test-renderer').ReactTestRenderer) =>
  tree.root.findAll((n) => (n.type as unknown) === 'TouchableOpacity' && !!n.props.style && !n.props.accessibilityLabel).map((n) => n.findAllByType('Text' as never)[0]?.props.children as string)
    // The effort pills are rows too: lower-case levels.
    .filter((l) => l !== 'default' && !/ hidden$/.test(l) && !(contracts.AGENT_MODEL_CONFIG.claude.efforts as readonly string[]).includes(l));
const tool = (tree: import('react-test-renderer').ReactTestRenderer, label: string, index = 0) =>
  tree.root.findAll((n) => n.props.accessibilityLabel === label)[index]!;
// The foot of the list: an eye and "N hidden".
const hiddenToggle = (tree: import('react-test-renderer').ReactTestRenderer) => {
  const found = tree.root.findAll((n) => (n.type as unknown) === 'TouchableOpacity' && /^\d+ hidden$/.test(texts(n).join('')));
  if (!found[0]) throw new Error('no hidden toggle');
  return found[0];
};
const texts = (n: import('react-test-renderer').ReactTestInstance) => n.findAllByType('Text' as never).map((t) => String(t.props.children).replace(/,/g, ''));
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
  // Nothing fades a hidden row: the row's style carries no opacity, and its hint is the listed rows' tone.
  const flat = (style: unknown): Record<string, unknown> => Object.assign({}, ...[style].flat(3).filter(Boolean));
  for (const n of tree.root.findAll((x) => (x.type as unknown) === 'TouchableOpacity' && !!x.props.style && texts(x).some((t) => t === 'Haiku' || t === 'Fable'))) {
    expect(flat(n.props.style).opacity).toBeUndefined();
  }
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
