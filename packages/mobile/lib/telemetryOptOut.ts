// This phone's copy of "turn off telemetry" (users.telemetry_opt_out is the
// server's source of truth). PostHog and Sentry start at boot, before the user
// row arrives, so the phone keeps the flag for the next cold start. Signing
// out does not clear it: it is the person's choice for this device until a
// signed-in user says otherwise.
//
// SecureStore is the device-local store the app already ships (lib/serverConfig,
// lib/dictationLanguage), read synchronously; no new native package.

import * as SecureStore from 'expo-secure-store';

const KEY = 'codecast.telemetry_opt_out';

/** Whether the person turned telemetry off on this phone. An unreadable keychain says no, and the user row decides once it loads. */
export function readTelemetryOptOutMarker(): boolean {
  try {
    return SecureStore.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

export function writeTelemetryOptOutMarker(on: boolean): void {
  try {
    if (on) SecureStore.setItem(KEY, '1', { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK });
    else void SecureStore.deleteItemAsync(KEY).catch(() => {});
  } catch {}
}
