import { beforeEach, expect, mock, test } from 'bun:test';

const keychain = new Map<string, string>();
mock.module('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK: 1,
  getItem: (key: string) => keychain.get(key) ?? null,
  setItem: (key: string, value: string) => void keychain.set(key, value),
  deleteItemAsync: async (key: string) => void keychain.delete(key),
}));

const { stashPendingTap, takePendingTap, tapAlreadyHandled } = await import('./pendingPushTap');

// The stamps the servers push under (not the addresses typed for them).
const A = 'convex.a-server.test';
const B = 'internal.b-server.test:3210';
const tap = { id: 'n-1', server: B, at: 10_000, actionIdentifier: 'default', data: { conversationId: 'jx7' } };

beforeEach(() => keychain.clear());

test('the app that switched to B finishes the tap once, and not on any other server', () => {
  stashPendingTap(tap);
  // Back on A (or any server the push did not name): the tap waits.
  expect(takePendingTap(A, 11_000)).toBeNull();
  expect(takePendingTap(B, 11_000)).toEqual(tap);
  expect(takePendingTap(B, 11_000)).toBeNull();
});

test('the same response delivered again after the restart is recognised as opened', () => {
  stashPendingTap(tap);
  expect(tapAlreadyHandled('n-1')).toBe(false);
  takePendingTap(B, 11_000);
  expect(tapAlreadyHandled('n-1')).toBe(true);
  expect(tapAlreadyHandled('n-2')).toBe(false);
  expect(tapAlreadyHandled(undefined)).toBe(false);
});

test('a tap that waited past the limit is dropped, never opened later', () => {
  stashPendingTap(tap);
  expect(takePendingTap(B, 10_000 + 3 * 60_000)).toBeNull();
  expect(keychain.has('codecast.pending_push_tap')).toBe(false);
});
