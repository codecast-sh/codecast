// The Biometric Unlock setting (Settings > Security) as it is stored, readable
// without a React hook: lib/auth keeps it in state for the screens that show it,
// and a file card reads it at the moment of a tap instead of re-rendering on
// every auth change.

import * as SecureStore from 'expo-secure-store';

export const BIOMETRIC_ENABLED_KEY = 'biometric_enabled';

/** Whether the app lock is on right now. A keychain that cannot be read counts
 *  as on: a cover on a viewer costs nothing, an uncovered one would. (lib/auth
 *  reads a failure the other way, so a lock never holds the app shut.) */
export async function isAppLockOn(): Promise<boolean> {
  try {
    return (await SecureStore.getItemAsync(BIOMETRIC_ENABLED_KEY)) === 'true';
  } catch {
    return true;
  }
}
