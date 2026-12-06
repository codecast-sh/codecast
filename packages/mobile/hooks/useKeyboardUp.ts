import { useEffect, useState } from 'react';
import { Keyboard, Platform } from 'react-native';

/** Whether the keyboard is up. iOS reports it before it moves, so whatever
 *  follows it changes with the slide instead of after it. */
export function useKeyboardUp(enabled = true): boolean {
  const [up, setUp] = useState(() => enabled && Keyboard.isVisible());
  useEffect(() => {
    if (!enabled) return;
    const showEvt = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvt = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const a = Keyboard.addListener(showEvt, () => setUp(true));
    const b = Keyboard.addListener(hideEvt, () => setUp(false));
    return () => { a.remove(); b.remove(); };
  }, [enabled]);
  return up;
}
