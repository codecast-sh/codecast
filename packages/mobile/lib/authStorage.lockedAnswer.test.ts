// ct-106020: a huddle answered from the lock screen must connect without the
// app being opened. CallKit's answer (lib/calls/callKit.ts onAnswered) waits
// for Convex auth, and auth waits on this token store. The keychain here
// follows expo-secure-store on iOS: an item's accessibility is fixed when it
// is written (default WHEN_UNLOCKED), and a WHEN_UNLOCKED item cannot be read
// while the phone is locked. Answering from the lock screen does not unlock
// the phone and does not bring the app to the foreground, so a token that is
// only readable when unlocked (or a read that waits for the foreground)
// leaves the answer failing after its 20s auth wait.
import { describe, expect, it } from 'bun:test';
import { createAuthStorage, type ForegroundSignal } from './authStorage';

// expo-secure-store's iOS constants (SecureStoreAccessible.swift).
const ACCESSIBLE = {
  AFTER_FIRST_UNLOCK: 0,
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
  ALWAYS: 2,
  WHEN_PASSCODE_SET_THIS_DEVICE_ONLY: 3,
  ALWAYS_THIS_DEVICE_ONLY: 4,
  WHEN_UNLOCKED: 5,
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
} as const;
const READABLE_WHILE_LOCKED = new Set<number>([0, 1, 2, 4]);

function iosKeychain(device: { locked: boolean }) {
  const items = new Map<string, { value: string; accessible: number }>();
  return {
    ...ACCESSIBLE,
    items,
    async getItemAsync(key: string, _options?: { keychainAccessible?: number }) {
      const item = items.get(key);
      if (!item) return null;
      if (device.locked && !READABLE_WHILE_LOCKED.has(item.accessible)) {
        throw new Error('User interaction is not allowed.');
      }
      return item.value;
    },
    async setItemAsync(key: string, value: string, options?: { keychainAccessible?: number }) {
      if (device.locked) throw new Error('User interaction is not allowed.');
      items.set(key, { value, accessible: options?.keychainAccessible ?? ACCESSIBLE.WHEN_UNLOCKED });
    },
    async deleteItemAsync(key: string) {
      items.delete(key);
    },
  };
}

function appState(initial: string): ForegroundSignal {
  // The app stays in the background for the whole answer: nothing in this
  // test ever brings it to the foreground.
  return { current: () => initial, onChange: () => ({ remove: () => {} }) };
}

const within = <T,>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<'timed out'>((r) => setTimeout(() => r('timed out'), ms))]);

describe('huddle answer on a locked phone (ct-106020)', () => {
  it('reads the signed-in token while locked and backgrounded, without the app being opened', async () => {
    const device = { locked: false };
    const keychain = iosKeychain(device);

    // Signed in earlier, phone unlocked: the auth library writes its tokens.
    const signedIn = createAuthStorage(keychain, appState('active'));
    await signedIn.setItem('__convexAuthJWT_x', 'jwt');
    await signedIn.setItem('__convexAuthRefreshToken_x', 'refresh');

    // Phone locks; a VoIP push wakes the app in the background and the person
    // slides to answer. Auth boots and reads the tokens.
    device.locked = true;
    const woken = createAuthStorage(keychain, appState('background'));
    expect(await within(woken.getItem('__convexAuthJWT_x'), 500)).toBe('jwt');
    expect(await within(woken.getItem('__convexAuthRefreshToken_x'), 500)).toBe('refresh');
  });
});
