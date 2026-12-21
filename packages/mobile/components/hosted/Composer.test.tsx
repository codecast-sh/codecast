// The hosted assistant's first ask on the phone, driven by typing and presses:
// the box keeps every character of a paste, and past the most the assistant
// takes, send waits with the count beside it instead of sending a message the
// server refuses.
import { beforeAll, expect, mock, test } from 'bun:test';
import React from 'react';
import { HOSTED_INPUT_MAX_CHARS } from '@codecast/shared/contracts/assistant';

const host = (name: string) => name;
// A disabled Pressable has no press, as on the phone.
function Pressable(props: any) {
  const style = typeof props.style === 'function' ? props.style({ pressed: false }) : props.style;
  return React.createElement('Pressable', { ...props, style, onPress: props.disabled ? undefined : props.onPress });
}
mock.module('react-native', () => ({ View: host('View'), Pressable }));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));
mock.module('expo-haptics', () => ({ impactAsync: async () => {}, ImpactFeedbackStyle: { Light: 'light' } }));
mock.module('@/components/Themed', () => ({ Text: host('Text'), TextInput: host('TextInput') }));
mock.module('@/constants/Theme', () => ({ CHROME_FONT_CAP: 1.3 }));
mock.module('@codecast/web/components/simple/lane', () => ({ LANE_COPY: { conversation: { send: 'Send' } } }));
const COLORS = { sheet: '#fff', line: '#ddd', lineStrong: '#bbb', faint: '#999', ink: '#111', danger: '#dc322f', accent: '#268bd2', accentPressed: '#1f6fa8', wash: '#eee', onSolid: '#fff' };
mock.module('./hostedTheme', () => ({
  HOSTED_RADIUS: 18,
  useHostedTheme: () => ({ c: COLORS }),
  sendDisc: (c: typeof COLORS, ready: boolean) => ({ style: { backgroundColor: ready ? c.accent : c.wash }, icon: ready ? c.onSolid : c.faint }),
}));

let TestRenderer: typeof import('react-test-renderer');
let Composer: typeof import('./Composer').Composer;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ Composer } = await import('./Composer'));
});

function mount() {
  const sent: string[] = [];
  let tree!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { tree = TestRenderer.create(<Composer placeholder="Ask anything" onSend={(t) => sent.push(t)} />); });
  const box = () => tree.root.findByType('TextInput' as any);
  const send = () => tree.root.findByProps({ accessibilityLabel: 'Send' });
  const count = () => tree.root.findAllByProps({ testID: 'composer-over-limit' })[0] ?? null;
  const paste = (text: string) => TestRenderer.act(() => box().props.onChangeText(text));
  const press = () => TestRenderer.act(() => send().props.onPress?.());
  return { sent, box, send, count, paste, press };
}

test('the box has no ceiling of its own: a paste of any length is all there', () => {
  const ui = mount();
  expect(ui.box().props.maxLength).toBeUndefined();
  const pasted = 'word '.repeat(50_000);
  ui.paste(pasted);
  expect(ui.box().props.value).toBe(pasted);
  expect(ui.box().props.value.length).toBe(250_000);
});

test('a first ask at the limit sends whole', () => {
  const ui = mount();
  const ask = 'x'.repeat(HOSTED_INPUT_MAX_CHARS);
  ui.paste(ask);
  expect(ui.count()).toBeNull();
  expect(ui.send().props.disabled).toBe(false);
  ui.press();
  expect(ui.sent).toEqual([ask]);
  expect(ui.box().props.value).toBe('');
});

test('past the limit send waits, the count shows, and the text stays for shortening', () => {
  const ui = mount();
  const ask = 'x'.repeat(HOSTED_INPUT_MAX_CHARS + 1);
  ui.paste(ask);
  expect(ui.count()!.props.children).toBe('32,001 / 32,000');
  expect(ui.count()!.props.style.color).toBe(COLORS.danger);
  expect(ui.send().props.disabled).toBe(true);
  expect(ui.send().props.accessibilityState).toEqual({ disabled: true });
  ui.press();
  expect(ui.sent).toEqual([]);
  expect(ui.box().props.value).toBe(ask);

  // One character shorter and it goes.
  ui.paste(ask.slice(1));
  expect(ui.count()).toBeNull();
  ui.press();
  expect(ui.sent).toEqual([ask.slice(1)]);
});
