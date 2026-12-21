import { describe, expect, it } from 'bun:test';
import { createAuthStorage, currentAuthItemKey, type ForegroundSignal } from './authStorage';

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
  type Items = Record<string, { v: string; cls: number }>;

  it('moves an old WHEN_UNLOCKED token on its first read, so the next locked launch reads it', async () => {
    let locked = false;
    const items: Items = { jwt: { v: 't', cls: WHEN_UNLOCKED } };
    expect(await createAuthStorage(classedKeychain(() => locked, items), foreground('active').signal, opts).getItem('jwt')).toBe('t');
    expect(items).toEqual({ [currentAuthItemKey('jwt')]: { v: 't', cls: AFTER_FIRST_UNLOCK } });

    // Next launch: woken by a VoIP push on a locked phone, never foregrounded.
    locked = true;
    expect(await createAuthStorage(classedKeychain(() => locked, items), foreground('background').signal, opts).getItem('jwt')).toBe('t');
  });

  it('never holds the token under neither item while moving it', async () => {
    const items: Items = { jwt: { v: 't', cls: WHEN_UNLOCKED } };
    const kc = classedKeychain(() => false, items);
    const seen: boolean[] = [];
    const held = () => seen.push(items.jwt !== undefined || items[currentAuthItemKey('jwt')] !== undefined);
    const store = {
      getItemAsync: async (k: string) => { held(); return kc.getItemAsync(k); },
      setItemAsync: async (k: string, v: string, o?: { keychainAccessible?: number }) => { await kc.setItemAsync(k, v, o); held(); },
      deleteItemAsync: async (k: string) => { await kc.deleteItemAsync(k); held(); },
    };
    const storage = createAuthStorage(store, foreground('active').signal, opts);
    await storage.getItem('jwt');
    await storage.getItem('jwt');
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(Boolean)).toBe(true);
  });

  it('writes a token under the current item with the new class and clears the old one', async () => {
    const items: Items = { refresh: { v: 'old', cls: WHEN_UNLOCKED } };
    const storage = createAuthStorage(classedKeychain(() => false, items), foreground('active').signal, opts);
    await storage.setItem('refresh', 'new');
    expect(items).toEqual({ [currentAuthItemKey('refresh')]: { v: 'new', cls: AFTER_FIRST_UNLOCK } });
    expect(await storage.getItem('refresh')).toBe('new');
    await storage.removeItem('refresh');
    expect(items).toEqual({});
  });

  it('never lets a read land after a newer write of the same key', async () => {
    const items: Items = { refresh: { v: 'old', cls: WHEN_UNLOCKED } };
    const storage = createAuthStorage(classedKeychain(() => false, items), foreground('active').signal, opts);
    const [read] = await Promise.all([storage.getItem('refresh'), storage.setItem('refresh', 'rotated')]);
    expect(read).toBe('old');
    expect(items).toEqual({ [currentAuthItemKey('refresh')]: { v: 'rotated', cls: AFTER_FIRST_UNLOCK } });
  });

  it('keeps the old item when the new one cannot be stored', async () => {
    const items: Items = { jwt: { v: 't', cls: WHEN_UNLOCKED } };
    const kc = classedKeychain(() => false, items);
    const store = { ...kc, setItemAsync: async () => { throw new Error('add failed'); } };
    expect(await createAuthStorage(store, foreground('active').signal, opts).getItem('jwt')).toBe('t');
    expect(items).toEqual({ jwt: { v: 't', cls: WHEN_UNLOCKED } });
  });
});
