import { Keyboard, Platform, type KeyboardEvent, type KeyboardMetrics } from 'react-native';

// Where the keyboard is, for everything that makes room for it: the one place
// its events are read (components/KeyboardAvoidingView, useKeyboardHeight).
//
// Coming back to the app with the keyboard up, iOS says "shown" several times
// before the app has a window again. React Native measures the frame against
// that window, so those readings are all zeros; a correct one follows. An
// all-zero reading says nothing about the keyboard and is dropped here.

export type KeyboardFrame = Pick<KeyboardMetrics, 'screenY' | 'height'>;
type Listener = (frame: KeyboardFrame | null, event?: KeyboardEvent) => void;

let frame: KeyboardFrame | null = null;
let started = false;
const listeners = new Set<Listener>();

/** A reading taken with no window to measure against. */
const isBlank = (m: KeyboardMetrics) => m.width === 0 && m.height === 0;

function publish(next: KeyboardFrame | null, event?: KeyboardEvent) {
  if (next?.screenY === frame?.screenY && next?.height === frame?.height) return;
  frame = next;
  listeners.forEach((l) => l(next, event));
}

function start() {
  if (started) return;
  started = true;
  const now = Keyboard.metrics();
  if (now && !isBlank(now)) frame = { screenY: now.screenY, height: now.height };
  // iOS reports the keyboard before it moves, Android once it has.
  const ios = Platform.OS === 'ios';
  Keyboard.addListener(ios ? 'keyboardWillShow' : 'keyboardDidShow', (e) => {
    const m = e.endCoordinates;
    if (!isBlank(m)) publish({ screenY: m.screenY, height: m.height }, e);
  });
  Keyboard.addListener(ios ? 'keyboardWillHide' : 'keyboardDidHide', (e) => publish(null, e));
}

/** The keyboard's place on the screen while it is up, else null. */
export function keyboardFrame(): KeyboardFrame | null {
  start();
  return frame;
}

/** Called when the keyboard comes, goes or changes size. */
export function subscribeKeyboardFrame(listener: Listener): () => void {
  start();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
