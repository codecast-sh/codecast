// A locked cold start does not know which server's token keys own the cache.
// The fallback URL must never turn that into "signed out" and purge custom work.
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import { cacheOwnershipVerdict } from '@codecast/web/store/cacheOwnershipRule';

let locked = true;
const values = new Map<string, string>();
const reads: string[] = [];
mock.module('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK: 1,
  getItem: (key: string) => {
    reads.push(key);
    if (locked) throw new Error('User interaction is not allowed.');
    return values.get(key) ?? null;
  },
  setItem: (key: string, value: string) => void values.set(key, value),
  deleteItemAsync: async (key: string) => void values.delete(key),
}));

type Principal = { principal: string | null; tokenState: 'named' | 'absent' | 'unparsable' | 'unreadable' };
let source: (() => Principal) | null = null;
mock.module('@codecast/web/store/idbCache', () => ({
  setCachePrincipalSource: (next: () => Principal) => { source = next; },
}));
mock.module('@/lib/convex', () => ({ CONVEX_URL: 'https://convex.codecast.sh' }));

let installCachePrincipal: typeof import('./cachePrincipal').installCachePrincipal;
let BOOT_SERVER: typeof import('./serverConfig').BOOT_SERVER;
beforeAll(async () => {
  ({ installCachePrincipal } = await import('./cachePrincipal'));
  ({ BOOT_SERVER } = await import('./serverConfig'));
});

beforeEach(() => {
  locked = true;
  values.clear();
  reads.length = 0;
  source = null;
});

test('a failed server read keeps cache ownership unreadable and reads no fallback token', () => {
  expect(BOOT_SERVER.readFailed).toBe(true);
  installCachePrincipal();
  const current = source!();
  expect(current).toEqual({ principal: null, tokenState: 'unreadable' });
  expect(reads).toEqual([]);
  expect(cacheOwnershipVerdict({ ...current, owner: 'custom-user' })).toBe('withhold');
});
