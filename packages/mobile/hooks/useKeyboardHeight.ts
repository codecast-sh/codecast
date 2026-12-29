import { useSyncExternalStore } from 'react';
import { keyboardFrame, subscribeKeyboardFrame } from '@/lib/keyboardFrame';

const off = () => () => {};
const height = () => keyboardFrame()?.height ?? 0;
const zero = () => 0;

/** The keyboard's height while it is up, else 0. iOS reports it before it moves. */
export function useKeyboardHeight(enabled = true): number {
  return useSyncExternalStore(enabled ? subscribeKeyboardFrame : off, enabled ? height : zero, zero);
}
