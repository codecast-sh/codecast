// The session header's model chip on the phone, with a person's arrangement of
// the list: the rail it hands the sheet comes from modelRail, the one function
// the web picker calls, with the viewer's preference, the keys that stay (the
// session's own model, the pinned default) and, for a dynamic client, the
// inventory of the session's machine.
import { afterEach, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('react-native', () => ({
  View: host('View'), Text: host('Text'), TextInput: host('TextInput'), Image: host('Image'), ScrollView: host('ScrollView'),
  TouchableOpacity: host('TouchableOpacity'), Pressable: host('Pressable'),
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios ?? o.default },
  Dimensions: { get: () => ({ width: 402, height: 874 }) },
  StyleSheet: { create: <T,>(s: T) => s, flatten: (s: unknown) => s, hairlineWidth: 1, absoluteFillObject: {} },
}));
mock.module('@expo/vector-icons', () => ({ Feather: host('Feather'), FontAwesome: host('FontAwesome') }));
mock.module('@/components/Themed', () => ({ Text: host('Text'), TextInput: host('TextInput') }));
mock.module('@/components/SessionAgentBadge', () => ({ ProfileBadge: host('ProfileBadge') }));
// The sheet is drawn in ModelEffortSheet.test.tsx: here it only shows what the chip hands it.
const sheetProps: Array<Record<string, any>> = [];
mock.module('@/components/ModelEffortSheet', () => ({
  ModelEffortSheet: (props: Record<string, any>) => { sheetProps.push(props); return null; },
}));

let TestRenderer: typeof import('react-test-renderer');
let store: typeof import('@codecast/web/store/inboxStore');
let chip: typeof import('./ModelSwitcherChip');
const mounted: import('react-test-renderer').ReactTestRenderer[] = [];

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  store = await import('@codecast/web/store/inboxStore');
  chip = await import('./ModelSwitcherChip');
}, 120_000);

const device = (device_id: string, clients: Record<string, string[]>) => ({ device_id, model_inventory: { hash: 'h', collected_at: 1, clients } });
const setState = (patch: Record<string, unknown>) => store.useInboxStore.setState({
  currentUser: { _id: 'u_me', default_models: {}, model_preferences: {} },
  machineRoster: [],
  ...patch,
} as any);

beforeEach(() => { sheetProps.length = 0; setState({}); });
afterEach(() => { for (const tree of mounted.splice(0)) TestRenderer.act(() => tree.unmount()); });

function mount(props: Record<string, unknown>) {
  const element = React.createElement(chip.ModelSwitcherChip, {
    conversationId: 'c1', sessionId: 's1', agentType: 'claude_code', model: 'sonnet', effort: null,
    messageCount: 4, canEdit: true, showToast: () => {}, ...props,
  } as any);
  let tree!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { tree = TestRenderer.create(element); });
  mounted.push(tree);
  return () => sheetProps.at(-1)!;
}
const keys = (rows: Array<{ key: string }>) => rows.map((m) => m.key);

test('the session\'s own hidden model stays listed, and every other hidden one is under hidden', () => {
  setState({ currentUser: { _id: 'u_me', default_models: {}, model_preferences: { claude: { hidden: ['fable', 'haiku'] } } } });
  const sheet = mount({ model: 'fable' });
  expect(keys(sheet().models)).toContain('fable');
  expect(keys(sheet().models)).not.toContain('haiku');
  expect(keys(sheet().hidden)).toEqual(['haiku']);
});

test('the pinned default stays listed even when hidden', () => {
  setState({ currentUser: { _id: 'u_me', default_models: { claude: 'haiku' }, model_preferences: { claude: { hidden: ['haiku', 'fable'] } } } });
  const sheet = mount({ model: 'sonnet' });
  expect(keys(sheet().models)).toContain('haiku');
  expect(keys(sheet().models)).not.toContain('fable');
});

test('a starred model leads the list the sheet is handed', () => {
  setState({ currentUser: { _id: 'u_me', default_models: {}, model_preferences: { claude: { starred: ['haiku'] } } } });
  const sheet = mount({ messageCount: 0, model: undefined });
  expect(keys(sheet().models).slice(0, 2)).toEqual(['default', 'haiku']);
  expect(sheet().efforts[0]).toBe('default');
});

test('a dynamic client lists its own machine\'s models, arranged, as the web does', () => {
  const roster = [device('d1', { opencode: ['acme/foo', 'acme/bar'] }), device('d2', { opencode: ['mistral/mistral-large'] })];
  // Only models the featured families miss, one starred: Default and that model, on the phone as on the web.
  setState({ machineRoster: roster, currentUser: { _id: 'u_me', default_models: {}, model_preferences: { opencode: { starred: ['acme/foo'] } } } });
  const sheet = mount({ agentType: 'opencode', model: 'acme/foo', ownerDeviceId: 'd1', messageCount: 0 });
  expect(keys(sheet().models)).toEqual(['default', 'acme/foo']);
  // Another machine's models are not this session's.
  setState({ machineRoster: roster, currentUser: { _id: 'u_me', default_models: {}, model_preferences: { opencode: { starred: ['mistral/mistral-large'] } } } });
  const other = mount({ agentType: 'opencode', model: 'acme/foo', ownerDeviceId: 'd1', messageCount: 0 });
  expect(keys(other().models)).not.toContain('mistral/mistral-large');
});

test('a hidden provider/model the blank session is on stays listed, and one it is not on does not', () => {
  setState({
    machineRoster: [device('d1', { opencode: ['anthropic/claude-sonnet-5', 'openai/gpt-5'] })],
    currentUser: { _id: 'u_me', default_models: {}, model_preferences: { opencode: { hidden: ['anthropic/claude-sonnet-5'] } } },
  });
  const on = mount({ agentType: 'opencode', model: 'anthropic/claude-sonnet-5', ownerDeviceId: 'd1', messageCount: 0 });
  expect(keys(on().models)).toContain('anthropic/claude-sonnet-5');
  const off = mount({ agentType: 'opencode', model: 'openai/gpt-5', ownerDeviceId: 'd1', messageCount: 0 });
  expect(keys(off().models)).not.toContain('anthropic/claude-sonnet-5');
  expect(keys(off().hidden)).toContain('anthropic/claude-sonnet-5');
});
