import { describe, expect, mock, test } from 'bun:test';

let stored: string | null = null;
let broken = false;
const reads: string[] = [];
mock.module('expo-secure-store', () => ({
  getItemAsync: async (key: string) => {
    reads.push(key);
    if (broken) throw new Error('keychain');
    return stored;
  },
}));

const { BIOMETRIC_ENABLED_KEY, isAppLockOn, readAppLock } = await import('./biometricSetting');

describe('isAppLockOn: the stored Biometric Unlock setting, read when it matters', () => {
  test('reads the key lib/auth stores it under', async () => {
    stored = 'true';
    await isAppLockOn();
    expect(reads.at(-1)).toBe(BIOMETRIC_ENABLED_KEY);
    expect(BIOMETRIC_ENABLED_KEY).toBe('biometric_enabled');
  });

  test('on only when the stored value says true', async () => {
    stored = 'true';
    expect(await isAppLockOn()).toBe(true);
    stored = null;
    expect(await isAppLockOn()).toBe(false);
    stored = 'false';
    expect(await isAppLockOn()).toBe(false);
  });

  test('a keychain that cannot be read counts as on, so the viewer stays covered', async () => {
    broken = true;
    expect(await isAppLockOn()).toBe(true);
    expect(await readAppLock()).toBeNull();
    broken = false;
  });
});
