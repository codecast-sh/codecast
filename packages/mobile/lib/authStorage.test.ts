import { describe, expect, it } from 'bun:test';
import { createAuthStorage, type ForegroundSignal } from './authStorage';

function foreground(initial: string) {
  let state = initial;
  const listeners = new Set<(s: string) => void>();
  const signal: ForegroundSignal = {
    current: () => state,
    onChange: (l) => {
      listeners.add(l);
      return { remove: () => listeners.delete(l) };
    },
  };
  const set = (next: string) => {
    state = next;
    for (const l of [...listeners]) l(next);
  };
  return { signal, set, listeners };
}

function keychain(locked: () => boolean, items: Record<string, string>) {
  return {
    getItemAsync: async (k: string) => {
      if (locked()) throw new Error('User interaction is not allowed.');
      return items[k] ?? null;
    },
    setItemAsync: async (k: string, v: string) => { items[k] = v; },
    deleteItemAsync: async (k: string) => { delete items[k]; },
  };
}

describe('createAuthStorage', () => {
  it('waits for the foreground when the keychain is locked, then reads the token', async () => {
    const fg = foreground('background');
    const storage = createAuthStorage(keychain(() => fg.signal.current() !== 'active', { jwt: 't' }), fg.signal);
    let result: string | null | undefined;
    const read = storage.getItem('jwt').then((v) => { result = v; });
    await Promise.resolve();
    await Promise.resolve();
    expect(result).toBeUndefined();
    fg.set('inactive');
    await Promise.resolve();
    expect(result).toBeUndefined();
    fg.set('active');
    await read;
    expect(result).toBe('t');
    expect(fg.listeners.size).toBe(0);
  });

  it('answers null for a read that fails in the foreground', async () => {
    const fg = foreground('active');
    const storage = createAuthStorage(keychain(() => true, { jwt: 't' }), fg.signal);
    expect(await storage.getItem('jwt')).toBeNull();
  });

  it('reads normally when the keychain is open', async () => {
    const fg = foreground('background');
    const storage = createAuthStorage(keychain(() => false, { jwt: 't' }), fg.signal);
    expect(await storage.getItem('jwt')).toBe('t');
    expect(await storage.getItem('missing')).toBeNull();
  });
});

// A keychain that behaves like iOS under expo-secure-store: an item's class is
// set when it is added, and a write to an existing item keeps the old class.
const WHEN_UNLOCKED = 0;
const AFTER_FIRST_UNLOCK = 1;
function classedKeychain(locked: () => boolean, items: Record<string, { v: string; cls: number }>) {
  return {
    getItemAsync: async (k: string) => {
      const it = items[k];
      if (!it) return null;
      if (locked() && it.cls === WHEN_UNLOCKED) throw new Error('User interaction is not allowed.');
      return it.v;
    },
    setItemAsync: async (k: string, v: string, o?: { keychainAccessible?: number }) => {
      if (items[k]) items[k].v = v;
      else items[k] = { v, cls: o?.keychainAccessible ?? WHEN_UNLOCKED };
    },
    deleteItemAsync: async (k: string) => { delete items[k]; },
  };
}

describe('createAuthStorage keeps tokens readable on a locked phone', () => {
  const opts = { keychainAccessible: AFTER_FIRST_UNLOCK };

  it('rewrites an old WHEN_UNLOCKED token on its first read, so the next locked launch reads it', async () => {
    let locked = false;
    const items = { jwt: { v: 't', cls: WHEN_UNLOCKED } };
    const fg = foreground('active');
    expect(await createAuthStorage(classedKeychain(() => locked, items), fg.signal, opts).getItem('jwt')).toBe('t');
    expect(items.jwt).toEqual({ v: 't', cls: AFTER_FIRST_UNLOCK });

    // Next launch: woken by a VoIP push on a locked phone, never foregrounded.
    locked = true;
    const bg = foreground('background');
    expect(await createAuthStorage(classedKeychain(() => locked, items), bg.signal, opts).getItem('jwt')).toBe('t');
  });

  it('rewrites once per install, not on every launch', async () => {
    const items: Record<string, { v: string; cls: number }> = { jwt: { v: 't', cls: WHEN_UNLOCKED } };
    const kc = classedKeychain(() => false, items);
    let deletes = 0;
    const store = { ...kc, deleteItemAsync: async (k: string) => { deletes++; return kc.deleteItemAsync(k); } };
    expect(await createAuthStorage(store, foreground('active').signal, opts).getItem('jwt')).toBe('t');
    expect(deletes).toBe(1);
    // A later launch is a fresh store over the same keychain.
    expect(await createAuthStorage(store, foreground('active').signal, opts).getItem('jwt')).toBe('t');
    expect(deletes).toBe(1);
    expect(items.jwt).toEqual({ v: 't', cls: AFTER_FIRST_UNLOCK });
  });

  it('gives a token written over an old item the new class', async () => {
    const items: Record<string, { v: string; cls: number }> = { refresh: { v: 'old', cls: WHEN_UNLOCKED } };
    const storage = createAuthStorage(classedKeychain(() => false, items), foreground('active').signal, opts);
    await storage.setItem('refresh', 'new');
    expect(items.refresh).toEqual({ v: 'new', cls: AFTER_FIRST_UNLOCK });
    await storage.setItem('refresh', 'newer');
    expect(items.refresh).toEqual({ v: 'newer', cls: AFTER_FIRST_UNLOCK });
  });

  it('never lets a read rewrite land after a newer write of the same key', async () => {
    const items: Record<string, { v: string; cls: number }> = { refresh: { v: 'old', cls: WHEN_UNLOCKED } };
    const storage = createAuthStorage(classedKeychain(() => false, items), foreground('active').signal, opts);
    const [read] = await Promise.all([storage.getItem('refresh'), storage.setItem('refresh', 'rotated')]);
    expect(read).toBe('old');
    expect(items.refresh).toEqual({ v: 'rotated', cls: AFTER_FIRST_UNLOCK });
  });

  it('keeps the token under the old class when the new add fails', async () => {
    const items: Record<string, { v: string; cls: number }> = { jwt: { v: 't', cls: WHEN_UNLOCKED } };
    const kc = classedKeychain(() => false, items);
    const store = {
      ...kc,
      setItemAsync: async (k: string, v: string, o?: { keychainAccessible?: number }) => {
        if (o) throw new Error('add failed');
        return kc.setItemAsync(k, v);
      },
    };
    expect(await createAuthStorage(store, foreground('active').signal, opts).getItem('jwt')).toBe('t');
    expect(items.jwt).toEqual({ v: 't', cls: WHEN_UNLOCKED });
  });
});
