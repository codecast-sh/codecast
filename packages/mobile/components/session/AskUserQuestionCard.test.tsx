// The phone's question card after its answer: closed while the answer stands, and
// open again once the daemon says it pressed nothing for that call.
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('react-native', () => ({
  View: host('View'), Text: host('Text'), Pressable: host('Pressable'), ScrollView: host('ScrollView'), Platform: { OS: 'ios' },
  StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1, absoluteFill: {} },
}));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const palette = new Proxy({}, { get: (_t, k) => `color:${String(k)}` });
mock.module('@/constants/Theme', () => ({ themedStyles: (build: (t: unknown) => unknown) => build(palette), useTheme: () => palette }));
mock.module('expo-haptics', () => ({ impactAsync: () => {}, ImpactFeedbackStyle: { Light: 'l' } }));
mock.module('@expo/vector-icons/FontAwesome', () => ({ default: host('Icon') }));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
const { default: TestRenderer, act } = await import('react-test-renderer');
const { useInboxStore } = await import('@codecast/web/store/inboxStore');
const { noteCallRefused, resetLateRefusalsForTest } = await import('@codecast/web/lib/lateRefusals');
const { AskUserQuestionBlock } = await import('./AskUserQuestionCard');

const sends: string[] = [];
let view: import('react-test-renderer').ReactTestRenderer;
beforeEach(() => {
  sends.length = 0;
  resetLateRefusalsForTest();
  useInboxStore.setState({ messages: {}, pendingMessages: {}, sessions: { c1: { _id: 'c1' } }, sendMessageWhenReady: (_c: string, content: string) => { sends.push(content); } } as never);
});
afterEach(() => act(() => view.unmount()));

const input = JSON.stringify({ questions: [{ question: 'Which database?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] }] });
const options = () => view.root.findAll((n) => (n.type as unknown) === 'Pressable');

test('an answered question closes, and opens again when the daemon refuses that answer', () => {
  act(() => { view = TestRenderer.create(<AskUserQuestionBlock tool={{ id: 'toolu_ask', input }} conversationId="c1" />); });
  expect(options()).toHaveLength(2);
  act(() => options()[0].props.onPress());
  expect(sends).toHaveLength(1);
  expect(options()).toHaveLength(0);
  act(() => noteCallRefused('toolu_other', Date.now() + 5));
  act(() => noteCallRefused('toolu_ask', Date.now() - 60_000));
  expect(options()).toHaveLength(0);
  act(() => noteCallRefused('toolu_ask', Date.now()));
  expect(options()).toHaveLength(2);
  const later = Date.now() + 5;
  while (Date.now() < later);
  act(() => options()[1].props.onPress());
  expect(sends).toHaveLength(2);
  expect(options()).toHaveLength(0);
});
