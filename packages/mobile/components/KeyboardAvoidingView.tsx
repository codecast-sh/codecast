import { useEffect, useState } from 'react';
import {
  KeyboardAvoidingView as NativeKeyboardAvoidingView, LayoutAnimation, Platform, StyleSheet, View,
  type KeyboardAvoidingViewProps, type KeyboardEvent, type LayoutChangeEvent,
} from 'react-native';
import { keyboardFrame, subscribeKeyboardFrame } from '@/lib/keyboardFrame';

/**
 * Keeps its content above the keyboard. Use this and never React Native's own:
 * lib/keyboardAvoiding.guard.test.ts fails on a file that imports it.
 *
 * On iOS, React Native's acts on the blank readings that come with a return to
 * the app (lib/keyboardFrame), and with Prefer Cross-Fade Transitions on it
 * looks each one up asynchronously, so "no room needed" could land after the
 * correct reading and leave the composer behind the keyboard. It also starts
 * at the bottom of the screen when it mounts with the keyboard already up.
 * Here the room is worked out while rendering, from where the keyboard is.
 *
 * iOS always pads the bottom; Android keeps React Native's, by `behavior`.
 */
export function KeyboardAvoidingView(props: KeyboardAvoidingViewProps) {
  return Platform.OS === 'ios' ? <PaddedAboveKeyboard {...props} /> : <NativeKeyboardAvoidingView {...props} />;
}

function PaddedAboveKeyboard({
  behavior: _behavior, contentContainerStyle: _contentContainerStyle, enabled = true, keyboardVerticalOffset = 0, style, onLayout, ...rest
}: KeyboardAvoidingViewProps) {
  const [keyboard, setKeyboard] = useState(keyboardFrame);
  // This view's bottom edge, as its parent lays it out.
  const [bottom, setBottom] = useState<number | null>(null);

  useEffect(() => {
    // The keyboard may have moved between the first render and here.
    setKeyboard(keyboardFrame());
    return subscribeKeyboardFrame((next, event) => {
      if (enabled) moveWithKeyboard(event);
      setKeyboard(next);
    });
  }, [enabled]);

  const measure = (e: LayoutChangeEvent) => {
    const { y, height } = e.nativeEvent.layout;
    setBottom(y + height);
    onLayout?.(e);
  };

  const paddingBottom = enabled && keyboard && bottom !== null
    ? Math.max(0, bottom + keyboardVerticalOffset - keyboard.screenY)
    : 0;
  return <View {...rest} onLayout={measure} style={StyleSheet.compose(style, { paddingBottom })} />;
}

/** The next layout change slides at the keyboard's own pace. */
function moveWithKeyboard(event?: KeyboardEvent) {
  if (!event?.duration || !event.easing) return;
  const duration = Math.max(10, event.duration);
  LayoutAnimation.configureNext({ duration, update: { duration, type: LayoutAnimation.Types[event.easing] ?? 'keyboard' } });
}
