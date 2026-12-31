// A plan's notes belong to the plan's card. Proves the phone's two touch points of
// the shared batch leave them alone: the tray above the composer does not list or
// count them, and a send carries the other comments and clears only those, so the
// notes stay for Request changes.
import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('react-native', () => ({ View: host('View'), Pressable: host('Pressable'), StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1 } }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const palette = new Proxy({}, { get: (_t, k) => `color:${String(k)}` });
mock.module('@/constants/Theme', () => ({ themedStyles: (build: (t: unknown) => unknown) => build(palette), useTheme: () => palette }));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Icon') }));
mock.module('@/lib/popups', () => ({ appAlert: () => {} }));
mock.module('./CommentEditor', () => ({ openCommentEditor: () => {} }));

const CONV = 'k57conversation';
const note = (id: string, messageId: string, body = 'words') => ({ id, messageId, blockIndex: 0, quote: `quote ${id}`, body, createdAt: 1 });

let TestRenderer: typeof import('react-test-renderer');
let CommentTray: typeof import('./CommentTray').CommentTray;
let withComments: typeof import('./messageComments').withComments;
let useInboxStore: typeof import('@codecast/web/store/inboxStore').useInboxStore;
const mounted: import('react-test-renderer').ReactTestRenderer[] = [];

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ useInboxStore } = await import('@codecast/web/store/inboxStore'));
  ({ CommentTray } = await import('./CommentTray'));
  ({ withComments } = await import('./messageComments'));
});
beforeEach(() => { useInboxStore.setState({ reviewComments: {} } as never); });
afterEach(() => { mounted.splice(0).forEach((r) => TestRenderer.act(() => r.unmount())); });

const textOf = (n: import('react-test-renderer').ReactTestInstance): string => n.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');
function tray() {
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(<CommentTray conversationId={CONV} />); });
  mounted.push(r);
  return r;
}

describe('the comment tray', () => {
  test('shows nothing when only a plan\'s notes are staged', () => {
    useInboxStore.setState({ reviewComments: { [CONV]: [note('p1', 'm1#plan')] } } as never);
    expect(tray().toJSON()).toBeNull();
  });

  test('counts the other comments and not the plan\'s', () => {
    useInboxStore.setState({ reviewComments: { [CONV]: [note('p1', 'm1#plan'), note('b1', 'm1'), note('p2', 'm2#plan')] } } as never);
    expect(textOf(tray().root)).toContain('1 comment');
  });
});

describe('a send from the phone', () => {
  test('carries the other comments and leaves a plan\'s notes in the batch', () => {
    useInboxStore.setState({ reviewComments: { [CONV]: [note('p1', 'm1#plan', 'too vague'), note('b1', 'm1', 'about the prose')] } } as never);
    const { text } = withComments(CONV, 'typed', []);
    expect(text).toContain('about the prose');
    expect(text).toContain('typed');
    expect(text).not.toContain('too vague');
    expect(useInboxStore.getState().reviewComments[CONV]?.map((c) => c.id)).toEqual(['p1']);
  });
});
