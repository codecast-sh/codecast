// The phone's gray line for passed turns, over host stand-ins for React Native.
// Run: bun test --isolate components/session/PassLine.test.tsx
import { beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { formatSessionMessage } from '@codecast/shared/contracts';
import { classifyUserRows } from '@codecast/web/lib/userRowKinds';
import type { PassRun } from '@codecast/web/lib/passRuns';

const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
mock.module('react-native', () => ({ Pressable: host('Pressable') }));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
mock.module('@/components/EntityPill', () => ({ EntityPill: ({ fallback }: { fallback?: string }) => fallback ?? null }));
mock.module('@/constants/Theme', () => ({ useTheme: () => ({ textDim: '#999' }) }));

let TestRenderer: typeof import('react-test-renderer');
let PassLine: typeof import('./PassLine').PassLine;
let usePassLines: typeof import('./PassLine').usePassLines;
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  TestRenderer = await import('react-test-renderer');
  ({ PassLine, usePassLines } = await import('./PassLine'));
});

const run = (over: Partial<PassRun> = {}): PassRun => ({ head: 'm1', count: 3, at: Date.now(), senders: [{ name: 'Flights', sessionId: 'jx7aaaa' }, { name: 'Hotel inbox' }, { name: 'Calendar' }], ...over });

const text = (node: React.ReactElement) => {
  let root!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { root = TestRenderer.create(node); });
  return { root: root.root, json: () => JSON.stringify(root.toJSON()) };
};

// A transcript as the session screen walks it: words, a wake passed on with a step, a second wake passed on.
const wake = formatSessionMessage('jx7bm3n', 'Checks are green.', { intent: 'inform' });
const messages = [['assistant', 'Shipped.'], ['user', wake], ['assistant', 'Checking.'], ['assistant', '[pass]'], ['user', wake], ['assistant', '[pass]']]
  .map(([role, content], i) => ({ _id: `m${i}`, role, content, timestamp: i * 60_000 })) as any[];
const timeline = messages.map((m) => ({ type: 'message' as const, data: m, timestamp: m.timestamp }));
const rows = { timeline, kinds: classifyUserRows(timeline, messages, {}) };
function Thread({ on = true, highlighted = null }: { on?: boolean; highlighted?: string | null }) {
  const lineFor = usePassLines(on, rows, messages);
  return <>{messages.map((m) => {
    const draw = () => React.createElement('Row', { id: m._id });
    const line = lineFor(m._id, highlighted, draw);
    return <React.Fragment key={m._id}>{line === undefined ? draw() : line}</React.Fragment>;
  })}</>;
}
const drawn = (root: import('react-test-renderer').ReactTestInstance) => root.findAllByType('Row' as never).map((r) => r.props.id);
const line = (root: import('react-test-renderer').ReactTestInstance) => root.findByType('Pressable' as never);

describe('PassLine', () => {
  test('names two senders, counts the rest and the wakes', () => {
    const shown = text(<PassLine run={run()} open={false} onToggle={() => {}} />).json();
    for (const part of ['Passed', 'Flights', 'Hotel inbox', ' +1', '×']) expect(shown).toContain(part);
    expect(shown).not.toContain('Calendar');
  });
  test('a pass with nothing behind it cannot be pressed', () => {
    const { root } = text(<PassLine run={run({ count: 0 })} open={false} onToggle={() => {}} />);
    expect(line(root).props.disabled).toBe(true);
    expect(line(root).props.onPress).toBeUndefined();
  });
});

describe('usePassLines', () => {
  test('two passed turns are one line, which opens to their rows and closes again', () => {
    const { root } = text(<Thread />);
    expect(drawn(root)).toEqual(['m0']);
    TestRenderer.act(() => { line(root).props.onPress(); });
    expect(drawn(root)).toEqual(messages.map((m) => m._id));
    expect(line(root).props.accessibilityState).toEqual({ expanded: true });
    TestRenderer.act(() => { line(root).props.onPress(); });
    expect(drawn(root)).toEqual(['m0']);
  });
  test('a highlighted message inside a run stands open', () => {
    expect(drawn(text(<Thread highlighted="m2" />).root)).toContain('m2');
  });
  test('off, every row draws as usual', () => {
    const { root } = text(<Thread on={false} />);
    expect(drawn(root)).toHaveLength(messages.length);
    expect(root.findAllByType('Pressable' as never)).toHaveLength(0);
  });
});
