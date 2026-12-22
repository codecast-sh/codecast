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

function render() {
  const cfg = contracts.AGENT_MODEL_CONFIG.claude;
  const Sheet = () => {
    const pref = (store.useInboxStore((s: any) => s.currentUser?.model_preferences?.claude)) as any;
    const rail = rails.launchRailOptions(cfg, pref);
    return React.createElement(sheet.ModelEffortSheet, {
      visible: true, onClose: () => {}, models: rail.models, hidden: rail.hidden, agentType: 'claude_code',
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
    .filter((l) => l !== 'default' && !(contracts.AGENT_MODEL_CONFIG.claude.efforts as readonly string[]).includes(l));
const tool = (tree: import('react-test-renderer').ReactTestRenderer, label: string, index = 0) =>
  tree.root.findAll((n) => n.props.accessibilityLabel === label)[index]!;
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
  expect(writes.map((w) => w[0])).toEqual(['setModelPreference', 'setModelPreference', 'setModelPreference']);
});

test('a hidden model leaves the list and comes back from the hidden count', () => {
  st().setModelPreference('claude', { hidden: ['fable'] });
  const tree = render();
  expect(labels(tree)).toEqual(['Default', 'Opus', 'Sonnet', 'Haiku']);
  press(tool(tree, 'Hidden models'));
  expect(JSON.stringify(tree.toJSON())).toContain('Fable');
  press(tool(tree, 'Arrange models'));
  press(tool(tree, 'Show'));
  expect(st().currentUser.model_preferences).toEqual({});
});

test('an arrow that would change nothing is off: at an end, and across the line under the starred models', () => {
  st().setModelPreference('claude', { starred: ['opus'] });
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
