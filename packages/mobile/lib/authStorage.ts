// No React Native import here, so bun can test it: the caller passes the
// keychain and the app's foreground state (app/_layout.tsx).

export interface KeyValueStore {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string, options?: KeychainWriteOptions): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
}

// expo-secure-store's write options; only the accessibility class is used here.
export interface KeychainWriteOptions {
  keychainAccessible?: number;
}

export interface ForegroundSignal {
  current: () => string;
  onChange: (listener: (state: string) => void) => { remove: () => void };
}

function untilActive(signal: ForegroundSignal): Promise<void> {
  if (signal.current() === 'active') return Promise.resolve();
  return new Promise((resolve) => {
    const sub = signal.onChange((state) => {
      if (state !== 'active') return;
      sub.remove();
      resolve();
    });
  });
}

// The token store @convex-dev/auth reads and writes.
//
// The tokens are written with the accessibility class the caller passes
// (app/_layout.tsx: AFTER_FIRST_UNLOCK), so they stay readable while the phone
// is locked. That is what lets a huddle answered on the Lock Screen join: the
// VoIP push wakes the app in the background behind the CallKit UI, the answer
// waits for sign-in (lib/calls/callKit.ts), and sign-in needs these tokens.
// Under WHEN_UNLOCKED the read failed until the person opened the app, so the
// answer timed out and CallKit said "Call failed".
//
// The keychain sets an item's class only when the item is added; writing an
// existing item keeps its old class. So the first read or write of each key
// deletes the item and adds it again with the new class, then stores a marker
// item under `<key>_afu` (itself added with the new class) so later launches
// skip the rewrite and never reopen its delete-then-add window. Every
// operation on one key runs in order, so a rewrite never lands after a newer
// token the library wrote.
//
// A failed read must never be reported as "no token". A read that throws
// because the phone is locked (an item not rewritten yet, or the phone not
// unlocked since it booted) would make the library treat a live session as
// gone and sign the phone out. Such a read waits until the app is in the
// foreground, where the keychain is open, and tries again.
//
// A read that fails in the foreground degrades to null: a rejected getItem
// propagates into the library's boot read, which is fired as
// `void readStateFromStorage()`, so the rejection is swallowed, isLoading stays
// true forever, and the person is stuck on the skeleton inbox with no way to
// reach the login screen.
export function createAuthStorage(
  store: KeyValueStore,
  foreground: ForegroundSignal,
  writeOptions: KeychainWriteOptions = {},
) {
  const queues = new Map<string, Promise<unknown>>();
  const inOrder = <T>(key: string, op: () => Promise<T>): Promise<T> => {
    const run = (queues.get(key) ?? Promise.resolve()).then(op, op);
    queues.set(key, run.catch(() => {}));
    return run;
  };

  const rewritten = new Set<string>();
  const markerKey = (key: string) => `${key}_afu`;
  const alreadyRewritten = async (key: string): Promise<boolean> => {
    if (rewritten.has(key)) return true;
    try {
      if ((await store.getItemAsync(markerKey(key))) !== null) {
        rewritten.add(key);
        return true;
      }
    } catch {}
    return false;
  };
  // Delete, then add with the new class. If the add fails, put the value back
  // under the old class rather than lose the session.
  const rewrite = async (key: string, value: string) => {
    await store.deleteItemAsync(key);
    try {
      await store.setItemAsync(key, value, writeOptions);
    } catch {
      await store.setItemAsync(key, value);
      return;
    }
    rewritten.add(key);
    try {
      await store.setItemAsync(markerKey(key), '1', writeOptions);
    } catch {}
  };

  const read = async (key: string): Promise<string | null> => {
    try {
      return await store.getItemAsync(key);
    } catch {
      if (foreground.current() === 'active') return null;
      await untilActive(foreground);
      try {
        return await store.getItemAsync(key);
      } catch {
        return null;
      }
    }
  };

  return {
    getItem: (key: string): Promise<string | null> =>
      inOrder(key, async () => {
        const value = await read(key);
        if (value !== null && !(await alreadyRewritten(key))) {
          try {
            await rewrite(key, value);
          } catch {}
        }
        return value;
      }),
    setItem: (key: string, value: string): Promise<void> =>
      inOrder(key, async () => {
        try {
          if (await alreadyRewritten(key)) await store.setItemAsync(key, value, writeOptions);
          else await rewrite(key, value);
        } catch {}
      }),
    removeItem: (key: string): Promise<void> =>
      inOrder(key, async () => {
        try {
          await store.deleteItemAsync(key);
        } catch {}
      }),
  };
}
