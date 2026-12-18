// The `msg N` chip (MsgChip), drawn over host stand-ins for React Native.
// Proves: inside a MsgJumpProvider a tap hands the cited message id to the
// provider's jump, once; outside one the chip is plain text with nothing to
// press, so a stray `#ask-cite-` link in an ordinary message is never a dead control.
import { beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';

mock.module('react-native', () => ({ StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1 } }));
mock.module('expo-haptics', () => ({ selectionAsync: () => Promise.resolve() }));
mock.module('@/components/Themed', () => ({ Text: 'Text' }));
const THEME = { cyan: '#2aa198' };
mock.module('@/constants/Theme', () => ({ useTheme: () => THEME, themedStyles: (build: (t: typeof THEME) => unknown) => build(THEME) }));

let TestRenderer: typeof import('react-test-renderer');
let chip: typeof import('./MsgChip');

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  chip = await import('./MsgChip');
});

function render(node: React.ReactElement) {
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(node); });
  return r.root.findByType('Text' as never);
}

describe('MsgChip', () => {
  test('a tap jumps to the cited message, once', () => {
    const jumped: string[] = [];
    const node = render(<chip.MsgJumpProvider onJump={(id) => jumped.push(id)}><chip.MsgChip messageId="m12">msg 12</chip.MsgChip></chip.MsgJumpProvider>);
    expect(typeof node.props.onPress).toBe('function');
    expect(node.props.accessibilityLabel).toBe('Jump to msg 12');
    TestRenderer.act(() => { node.props.onPress(); });
    expect(jumped).toEqual(['m12']);
  });

  test('outside a provider the chip is plain text with nothing to press', () => {
    const node = render(<chip.MsgChip messageId="m12">msg 12</chip.MsgChip>);
    expect(node.props.onPress).toBeUndefined();
  });
});
