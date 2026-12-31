// The pulse beside "Writing the note": it runs while mounted and stops when it
// unmounts, and holds still under Reduce Motion.
// Run: bun test --isolate components/session/RecapPulse.test.tsx
import { beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';

let reduce = false;
const log: string[] = [];
const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
class Value { constructor(public v: number) {} }
mock.module('react-native', () => ({
  StyleSheet: { create: <T,>(s: T) => s },
  AccessibilityInfo: { isReduceMotionEnabled: () => Promise.resolve(reduce) },
  Animated: {
    Value,
    View: host('Animated.View'),
    timing: () => ({}),
    sequence: () => ({}),
    loop: () => ({ start: () => log.push('start'), stop: () => log.push('stop') }),
  },
}));
const THEME = { textMuted: '#666' };
mock.module('@/constants/Theme', () => ({ themedStyles: (build: (t: typeof THEME) => unknown) => build(THEME), useTheme: () => THEME }));

let TestRenderer: typeof import('react-test-renderer');
let RecapPulse: typeof import('./RecapPulse').RecapPulse;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ RecapPulse } = await import('./RecapPulse'));
});
beforeEach(() => { reduce = false; log.length = 0; });

const mount = async () => {
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<RecapPulse />); });
  return r;
};

describe('the recap pulse', () => {
  test('runs while it is mounted and stops when it goes', async () => {
    const r = await mount();
    expect(log).toEqual(['start']);
    await TestRenderer.act(async () => { r.unmount(); });
    expect(log).toEqual(['start', 'stop']);
  });

  test('holds still with Reduce Motion on', async () => {
    reduce = true;
    const r = await mount();
    expect(log).toEqual([]);
    await TestRenderer.act(async () => { r.unmount(); });
    expect(log).toEqual([]);
  });

  test('unmounted before the setting is known, it never starts', async () => {
    let r!: import('react-test-renderer').ReactTestRenderer;
    TestRenderer.act(() => { r = TestRenderer.create(<RecapPulse />); });
    TestRenderer.act(() => { r.unmount(); });
    await Promise.resolve();
    await Promise.resolve();
    expect(log).toEqual([]);
  });
});
