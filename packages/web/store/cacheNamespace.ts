// Which server's cache file the native store opens. The phone can be signed in
// to several servers; each one's rows live in a SQLite file of their own, so a
// switch never shows one server's data under another and switching back finds
// the cache warm. Set once from the app entry (mobile/index.ts) before the
// store module evaluates, because the store reads its cache while it loads.
// "" is the original file, the one every install had before servers were
// listed. The web build never sets it.

let namespace = "";

export function setCacheNamespace(ns: string): void {
  namespace = ns;
}

export function cacheNamespace(): string {
  return namespace;
}

/** The SQLite file name a store uses for `base` under this namespace. */
export function cacheFileName(base: string, ns: string = namespace): string {
  return ns ? `${base}-${ns}` : base;
}

type KvModule = { default?: unknown; SQLiteStorage?: new (name: string) => unknown };

/** The cache store and the pending-input store for `ns` out of expo-sqlite's
 *  kv-store module. "" is the original pair. Another namespace opens files of
 *  its own, and a binary that cannot open a second file gets no store (the app
 *  then runs in memory) rather than another server's. */
export function pickCacheStorage(kv: KvModule, ns: string): { storage: any; pending: any } {
  if (!ns) {
    return {
      storage: kv.default ?? null,
      pending: typeof kv.SQLiteStorage === "function" ? new kv.SQLiteStorage("codecast-pending-input") : kv.default ?? null,
    };
  }
  if (typeof kv.SQLiteStorage !== "function") return { storage: null, pending: null };
  return {
    storage: new kv.SQLiteStorage(cacheFileName("codecast-store", ns)),
    pending: new kv.SQLiteStorage(cacheFileName("codecast-pending-input", ns)),
  };
}
