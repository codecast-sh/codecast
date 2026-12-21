// A session row's repo mark on the phone: the repo's icon in place of the
// project's colored dot, and the dot itself when the repo has none or the
// person chose the plain dot.
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';

// The guess is a storage object: its address resolves through useStorageImageUrl, as an uploaded pick's does.
let resolved: string | null | undefined = 'https://files.test/api/storage/guessobject1';
mock.module('@codecast/web/hooks/useStorageImageUrl', () => ({ useStorageImageUrl: () => resolved }));
// The glyph's drawing is the profile set's own (and tested there); a host stand-in shows which glyph was asked for.
mock.module('@/components/ClaudeProfileMark', () => ({ ClaudeProfileMark: 'ClaudeProfileMark' }));
mock.module('react-native-svg', () => ({ SvgXml: 'SvgXml', default: 'Svg', Path: 'Path' }));
mock.module('react-native', () => ({
  View: 'View',
  Image: 'Image',
  Text: 'Text',
  TextInput: 'TextInput',
  TurboModuleRegistry: { get: () => null, getEnforcing: () => ({}) },
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios ?? o.default },
  StyleSheet: { create: <T,>(s: T) => s, flatten: (s: unknown) => s, hairlineWidth: 1 },
}));

let TestRenderer: typeof import('react-test-renderer');
let marks: typeof import('./RepoIconMark');
let useInboxStore: typeof import('@codecast/web/store/inboxStore').useInboxStore;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  marks = await import('./RepoIconMark');
  ({ useInboxStore } = await import('@codecast/web/store/inboxStore'));
}, 120_000);

const KEY = 'github.com/a/b';
const repo = { git_remote_url: 'git@github.com:a/b.git', user_id: 'me' };
const put = (over: Record<string, unknown> | null) => TestRenderer.act(() => {
  useInboxStore.setState({
    currentUser: { _id: 'me' },
    userRepoIcons: over ? { r: { _id: 'r', user_id: 'me', repo_key: KEY, choice: 'guess', has_guess: true, guess_image: 'guessobject1', updated_at: 1, ...over } } : {},
  } as never);
});
const dot = React.createElement('View', { testID: 'dot' });
function render(node: React.ReactElement) {
  let tree!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { tree = TestRenderer.create(node); });
  return tree;
}
beforeEach(() => { resolved = 'https://files.test/api/storage/guessobject1'; put(null); });

test('a repo with no icon keeps the dot', () => {
  const tree = render(<marks.RepoIconOrDot repo={repo} fallback={dot} />);
  expect(tree.root.findAllByProps({ testID: 'dot' }).length).toBeGreaterThan(0);
  expect(tree.root.findAllByType('Image' as never).length).toBe(0);
});

test("the guessed PNG replaces the dot, drawn as an Image of its storage address", () => {
  put({});
  const tree = render(<marks.RepoIconOrDot repo={repo} fallback={dot} />);
  expect(tree.root.findAllByProps({ testID: 'dot' }).length).toBe(0);
  expect(tree.root.findByType('Image' as never).props.source).toMatchObject({ uri: 'https://files.test/api/storage/guessobject1' });
});

test('while the guess resolves, or when its object is gone, the dot stays', () => {
  put({});
  for (const state of [undefined, null]) {
    resolved = state;
    const tree = render(<marks.RepoIconOrDot repo={repo} fallback={dot} />);
    expect(tree.root.findAllByProps({ testID: 'dot' }).length).toBeGreaterThan(0);
    expect(tree.root.findAllByType('Image' as never).length).toBe(0);
  }
});

test('an emoji pick draws the emoji, and the plain dot choice brings the dot back', () => {
  put({ choice: 'emoji:🚀', guess_image: undefined });
  expect(JSON.stringify(render(<marks.RepoIconOrDot repo={repo} fallback={dot} />).toJSON())).toContain('🚀');
  put({ choice: 'letter' });
  const tree = render(<marks.RepoIconOrDot repo={repo} fallback={dot} />);
  expect(tree.root.findAllByProps({ testID: 'dot' }).length).toBeGreaterThan(0);
  expect(tree.root.findAllByType('Image' as never).length).toBe(0);
});

test('a glyph pick draws that glyph', () => {
  put({ choice: 'glyph:zap', guess_image: undefined });
  const tree = render(<marks.RepoIconOrDot repo={repo} fallback={dot} />);
  expect(tree.root.findByType('ClaudeProfileMark' as never).props.icon).toBe('zap');
});

test('a session with no remote never takes a repo icon', () => {
  put({});
  const tree = render(<marks.RepoIconOrDot repo={{ user_id: 'me' }} fallback={dot} />);
  expect(tree.root.findAllByType('Image' as never).length).toBe(0);
});
