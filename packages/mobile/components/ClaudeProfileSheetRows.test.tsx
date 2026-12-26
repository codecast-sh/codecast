// The profile rows of the model sheet hold to the caps of the model rows beside them. React Native keeps a measured text
// under its words and style without the cap, so the same words with another cap get a box of the wrong height.
import { beforeAll, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('react-native', () => ({
  View: host('View'), Text: host('Text'), TextInput: host('TextInput'), Image: host('Image'), TouchableOpacity: host('TouchableOpacity'),
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios ?? o.default },
  Dimensions: { get: () => ({ width: 402, height: 874 }) },
  StyleSheet: { create: <T,>(s: T) => s, flatten: (s: unknown) => s, hairlineWidth: 1, absoluteFillObject: {}, absoluteFill: {} },
}));
mock.module('@expo/vector-icons/FontAwesome', () => ({ default: host('FontAwesome') }));
mock.module('@/components/Themed', () => ({ Text: host('Text'), TextInput: host('TextInput') }));
mock.module('@/components/ClaudeProfileMark', () => ({ ClaudeProfileMark: host('ClaudeProfileMark') }));

let TestRenderer: typeof import('react-test-renderer');
let rows: typeof import('./ClaudeProfileSheetRows');
let caps: { chrome: number; model: number };

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  TestRenderer = await import('react-test-renderer');
  rows = await import('./ClaudeProfileSheetRows');
  caps = { chrome: (await import('../constants/Theme')).CHROME_FONT_CAP, model: (await import('../lib/modelSheetLayout')).MODEL_FONT_CAP };
}, 120_000);

/** Each text drawn, with its cap. */
function capsOf(element: React.ReactElement): Array<[string, number | undefined]> {
  let tree!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { tree = TestRenderer.create(element); });
  const drawn = tree.root.findAll((n) => (n.type as unknown) === 'Text').map((t): [string, number | undefined] => [[t.props.children].flat().join(''), t.props.maxFontSizeMultiplier]);
  TestRenderer.act(() => tree.unmount());
  return drawn;
}

const scope = (profile: string | null) => ({
  profiles: [{ id: 'go', name: 'Go plan', icon: 'bolt', color: 'cyan', models: [{ id: 'model-a', name: 'Model A' }] }],
  profile, model: null, onPick: () => {},
}) as unknown as import('./ClaudeProfileSheetRows').ClaudeProfileScope;

test('the profile list: its heading holds to the cap of headings, names and ids to the cap of model names', () => {
  expect(capsOf(<rows.ClaudeProfileSheetRows scope={scope(null)} />)).toEqual([['Profile', caps.chrome], ['Default', caps.model], ['Go plan', caps.model], ['go', caps.model]]);
});

test('each row says where it lies, by its place in the list', () => {
  const heard: Array<[number, unknown]> = [];
  let tree!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { tree = TestRenderer.create(<rows.ClaudeProfileSheetRows scope={scope(null)} onRow={(i, e) => heard.push([i, e])} />); });
  tree.root.findAll((n) => (n.type as unknown) === 'TouchableOpacity').forEach((row, i) => row.props.onLayout(`report ${i}`));
  expect(heard).toEqual([[0, 'report 0'], [1, 'report 1']]);
  TestRenderer.act(() => tree.unmount());
});

test('a chosen profile\'s own models hold to the same caps', () => {
  expect(capsOf(<rows.ClaudeProfileModelSheetRows scope={scope('go')} onDone={() => {}} />)).toEqual([['Model', caps.chrome], ['Default', caps.model], ['model-a', caps.model], ['Model A', caps.model]]);
});
