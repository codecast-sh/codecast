// The Biometric Unlock setting (Settings > Security) as it is stored, readable
// without a React hook: lib/auth keeps it in state for the screens that show it,
// and a file card reads it at the moment of a tap instead of re-rendering on
// every auth change.

import * as SecureStore from 'expo-secure-store';

export const BIOMETRIC_ENABLED_KEY = 'biometric_enabled';

/** The stored setting, or null when the keychain cannot be read, which is what
 *  a launch in the background of a locked phone gets. */
export async function readAppLock(): Promise<boolean | null> {
  try {
    return (await SecureStore.getItemAsync(BIOMETRIC_ENABLED_KEY)) === 'true';
  } catch {
    return null;
  }
}

/** Whether the app lock is on right now. A keychain that cannot be read counts
 *  as on, here and in lib/auth: the check it asks for passes with the phone's
 *  own passcode, while taking it for off would open the app to anybody. */
export async function isAppLockOn(): Promise<boolean> {
  return (await readAppLock()) ?? true;
}
