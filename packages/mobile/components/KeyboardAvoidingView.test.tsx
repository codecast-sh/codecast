// The composer stays above the keyboard through a return to the app. The event
// orders are the ones an iPhone simulator sent (iOS 26, keyboard up, app left
// and reopened).
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';

const listeners: Record<string, Array<(e: unknown) => void>> = {};
const real = await import('react-native').catch(() => ({}));
mock.module('react-native', () => ({
  ...real,
  Platform: { OS: 'ios' },
  View: (p: Record<string, unknown>) => React.createElement('View', p),
  KeyboardAvoidingView: () => null,
  StyleSheet: { compose: (a: object, b: object) => ({ ...a, ...b }) },
  LayoutAnimation: { configureNext: () => {}, Types: {} },
  Keyboard: {
    metrics: () => undefined,
    addListener: (name: string, fn: (e: unknown) => void) => { (listeners[name] ??= []).push(fn); return { remove() {} }; },
  },
}));
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
const { act, create } = await import('react-test-renderer');
const { KeyboardAvoidingView } = await import('./KeyboardAvoidingView');
afterAll(() => { mock.restore(); });

const UP = { screenX: 0, screenY: 529, width: 402, height: 345 };
const BLANK = { screenX: 0, screenY: 0, width: 0, height: 0 };
const DOWN = { screenX: 0, screenY: 874, width: 402, height: 345 };
const emit = (name: string, endCoordinates: object) => act(() => { listeners[name]?.forEach((fn) => fn({ endCoordinates, duration: 0 })); });

function screen() {
  let r!: ReturnType<typeof create>;
  act(() => { r = create(<KeyboardAvoidingView style={{ flex: 1 }} />); });
  const view = () => r.root.findByType('View' as never);
  act(() => { view().props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 402, height: 874 } } }); });
  return { room: () => view().props.style.paddingBottom as number };
}

beforeEach(() => emit('keyboardWillHide', DOWN));

test('makes room when the keyboard comes and gives it back when it goes', () => {
  const s = screen();
  expect(s.room()).toBe(0);
  emit('keyboardWillShow', UP);
  expect(s.room()).toBe(345);
  emit('keyboardWillHide', DOWN);
  expect(s.room()).toBe(0);
});

test('blank readings on return to the app never move it', () => {
  const s = screen();
  emit('keyboardWillShow', UP);
  for (let i = 0; i < 4; i++) { emit('keyboardWillShow', BLANK); expect(s.room()).toBe(345); }
  emit('keyboardWillShow', UP);
  expect(s.room()).toBe(345);
});

test('a screen that opens with the keyboard already up starts above it', () => {
  screen();
  emit('keyboardWillShow', UP);
  expect(screen().room()).toBe(345);
});
