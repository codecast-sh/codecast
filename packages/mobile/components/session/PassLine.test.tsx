// The phone's gray line for passed turns, over host stand-ins for React Native.
// Run: bun test --isolate components/session/PassLine.test.tsx
import { beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import type { PassRun } from '@codecast/web/lib/passRuns';

const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
mock.module('react-native', () => ({ Pressable: host('Pressable') }));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
mock.module('@/components/EntityPill', () => ({ EntityPill: ({ fallback }: { fallback?: string }) => fallback ?? null }));
mock.module('@/constants/Theme', () => ({ useTheme: () => ({ textDim: '#999' }) }));

let TestRenderer: typeof import('react-test-renderer');
let PassLine: typeof import('./PassLine').PassLine;
let useOpenPasses: typeof import('./PassLine').useOpenPasses;
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  TestRenderer = await import('react-test-renderer');
  ({ PassLine, useOpenPasses } = await import('./PassLine'));
});

const run = (over: Partial<PassRun> = {}): PassRun => ({ head: 'm1', count: 3, at: Date.now(), senders: [{ name: 'Flights', sessionId: 'jx7aaaa' }, { name: 'Hotel inbox' }, { name: 'Calendar' }], ...over });

function Row({ of }: { of: PassRun }) {
  const { openPasses, togglePass } = useOpenPasses();
  const open = openPasses.has(of.head);
  return <PassLine run={of} open={open} onToggle={togglePass}>{open && React.createElement('Wake')}</PassLine>;
}
function render(of: PassRun) {
  let root!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { root = TestRenderer.create(<Row of={of} />); });
  const line = () => root.root.findByType('Pressable' as never);
  return { text: () => JSON.stringify(root.toJSON()), line, wakes: () => root.root.findAllByType('Wake' as never).length };
}

describe('PassLine', () => {
  test('names two senders, counts the rest and the wakes', () => {
    const text = render(run()).text();
    for (const part of ['Passed', 'Flights', 'Hotel inbox', ' +1', '×']) expect(text).toContain(part);
    expect(text).not.toContain('Calendar');
    expect(text).not.toContain('[pass]');
  });
  test('opens to the wake behind it and closes again', () => {
    const row = render(run());
    expect(row.wakes()).toBe(0);
    TestRenderer.act(() => { row.line().props.onPress(); });
    expect(row.wakes()).toBe(1);
    expect(row.line().props.accessibilityState).toEqual({ expanded: true });
    TestRenderer.act(() => { row.line().props.onPress(); });
    expect(row.wakes()).toBe(0);
  });
  test('a pass with nothing behind it cannot be pressed', () => {
    const line = render(run({ count: 0 })).line();
    expect(line.props.disabled).toBe(true);
    expect(line.props.onPress).toBeUndefined();
  });
});
