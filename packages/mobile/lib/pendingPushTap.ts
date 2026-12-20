// The tap a push switched servers for, kept in the keychain across the restart
// (lib/pushServer has the rules). The payload holds routing ids only (the
// server strips content the same way for regulated recipients).

import * as SecureStore from 'expo-secure-store';
import { type PendingTap, parsePendingTap, tapIsForServer } from './pushServer';

const TAP_KEY = 'codecast.pending_push_tap';
const HANDLED_KEY = 'codecast.handled_push_tap';
const WRITE = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK };

export function stashPendingTap(tap: PendingTap): void {
  try {
    SecureStore.setItem(TAP_KEY, JSON.stringify(tap), WRITE);
  } catch {}
}

/** The stashed tap if it is fresh and names the server whose stamp is `active`. It is
 *  consumed: removed, and its notification id remembered so the same response,
 *  delivered again by the system after the restart, is not opened twice. */
export function takePendingTap(active: string, now = Date.now()): PendingTap | null {
  let raw: string | null = null;
  try {
    raw = SecureStore.getItem(TAP_KEY);
  } catch {
    return null;
  }
  const tap = parsePendingTap(raw, now);
  if (!tap) {
    if (raw) void SecureStore.deleteItemAsync(TAP_KEY).catch(() => {});
    return null;
  }
  if (!tapIsForServer(tap, active)) return null;
  try {
    SecureStore.setItem(HANDLED_KEY, tap.id, WRITE);
  } catch {}
  void SecureStore.deleteItemAsync(TAP_KEY).catch(() => {});
  return tap;
}

/** Whether a response for notification `id` was already opened by takePendingTap. */
export function tapAlreadyHandled(id: string | undefined): boolean {
  if (!id) return false;
  try {
    return SecureStore.getItem(HANDLED_KEY) === id;
  } catch {
    return false;
  }
}
