// An action's write of a field with the value the row already shows is a
// no-op to the draft: it makes no patch, plants no lock and sends nothing. When
// the shown value is not the server's word (a pending, adopted or relayed-held
// write of the cell), that write is the user's intent all the same, and
// dropping it loses it once the other write fails to land (soak 100230, 377,
// 101914 and the RC22 audit). This wraps an action's draft so that such writes
// are seen: a record of a local-first collection, reached through its
// collection, reports every field it is assigned, changed or not.
//
// The wrappers never reach the state: every value assigned through any of them
// is unwrapped (deeply, for plain objects and arrays), and the draft itself is
// what the action changes.

import { isShardKey, isSharded } from "./shards";

export type FieldWrite = { storeKey: string; recordId: string; field: string; value: unknown };

const targets = new WeakMap<object, object>();

function unwrap(value: unknown, seen?: Set<object>): unknown {
  if (value === null || typeof value !== "object") return value;
  const target = targets.get(value as object);
  if (target) return target;
  // A plain object or array literal may hold wrappers taken from the draft.
  const proto = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) return value;
  const s = seen ?? new Set<object>();
  if (s.has(value as object)) return value;
  s.add(value as object);
  for (const k of Object.keys(value as object)) {
    const v = (value as any)[k];
    const u = unwrap(v, s);
    if (u !== v) (value as any)[k] = u;
  }
  return value;
}

// One wrapper per object for the whole action: app code compares what it
// reads by identity (find, then filter it out), so reading the same object
// twice must give the same wrapper (shared queue reorder).
// A Map, Set or Date is a value, never a record: its methods need the object
// itself as their receiver ("Set operation called on non-Set object" on a
// wrapper), and nothing inside it is a field write the watcher reports.
const opaque = (v: object) => v instanceof Map || v instanceof Set || v instanceof Date;

// A Proxy must answer a read of a non-writable, non-configurable property with
// the target's own value, or the read throws ("'get' on proxy: property … is a
// read-only and non-configurable data property", eg-6576). Every property of a
// frozen object is one, and what the store commits is frozen, so a value an
// action assigns from committed state reaches the wrappers frozen. Such a
// value passes through as it is: nothing can be written into it anyway.
function pinned(t: object, p: PropertyKey): boolean {
  const d = Reflect.getOwnPropertyDescriptor(t, p);
  return d !== undefined && !d.configurable && d.writable === false;
}

function plain(target: object, cache: WeakMap<object, object>): object {
  if (opaque(target)) return target;
  const known = cache.get(target);
  if (known) return known;
  // Not watched, only kept clean: a wrapper assigned anywhere below is unwrapped.
  const proxy = new Proxy(target, {
    get(t, p, r) {
      const v = Reflect.get(t, p, r);
      return v !== null && typeof v === "object" && typeof p === "string" && !pinned(t, p) ? plain(v, cache) : v;
    },
    set(t, p, v) { return Reflect.set(t, p, unwrap(v)); },
    defineProperty(t, p, d) { return Reflect.defineProperty(t, p, "value" in d ? { ...d, value: unwrap(d.value) } : d); },
  });
  targets.set(proxy, target);
  cache.set(target, proxy);
  return proxy;
}

/**
 * `draft` wrapped so that an action's writes of the records of `collections`
 * (state keys) are reported to `onWrite`, same value or not. Records are
 * reached as `draft[key][id]`; anything else passes through, with assigned
 * values unwrapped.
 */
export function watchFieldWrites(draft: any, collections: ReadonlySet<string>, onWrite: (w: FieldWrite) => void): any {
  if (collections.size === 0 || draft === null || typeof draft !== "object") return draft;
  const cache = new WeakMap<object, object>();
  const record = (storeKey: string, recordId: string, target: object) => {
    const known = cache.get(target);
    if (known) return known;
    const proxy = new Proxy(target, {
      set(t, p, v) {
        const value = unwrap(v);
        if (typeof p === "string") onWrite({ storeKey, recordId, field: p, value });
        return Reflect.set(t, p, value);
      },
      defineProperty(t, p, d) { return Reflect.defineProperty(t, p, "value" in d ? { ...d, value: unwrap(d.value) } : d); },
    });
    targets.set(proxy, target);
    cache.set(target, proxy);
    return proxy;
  };
  // A flat collection maps ids to records; a large one (shards.ts) holds them
  // as shard, bucket, id, with strays (an id at the top) read first.
  const collection = (storeKey: string, target: object, depth = 0): object => {
    const known = cache.get(target);
    if (known) return known;
    const sharded = depth === 0 && isSharded(target);
    const proxy = new Proxy(target, {
      get(t, p, r) {
        const v = Reflect.get(t, p, r);
        if (typeof p !== "string" || v === null || typeof v !== "object" || Array.isArray(t) || opaque(v) || pinned(t, p)) return v;
        // Shard (a shard key at the top), then bucket (any key below it), then records.
        if ((sharded && isShardKey(p)) || depth === 1) return collection(storeKey, v, depth + 1);
        return record(storeKey, p, v);
      },
      set(t, p, v) { return Reflect.set(t, p, unwrap(v)); },
      defineProperty(t, p, d) { return Reflect.defineProperty(t, p, "value" in d ? { ...d, value: unwrap(d.value) } : d); },
    });
    targets.set(proxy, target);
    cache.set(target, proxy);
    return proxy;
  };
  const top = new Proxy(draft, {
    get(t, p, r) {
      const v = Reflect.get(t, p, r);
      if (typeof p !== "string" || v === null || typeof v !== "object" || opaque(v) || pinned(t, p)) return v;
      return collections.has(p) ? collection(p, v) : plain(v, cache);
    },
    set(t, p, v) { return Reflect.set(t, p, unwrap(v)); },
    defineProperty(t, p, d) { return Reflect.defineProperty(t, p, "value" in d ? { ...d, value: unwrap(d.value) } : d); },
  });
  targets.set(top, draft);
  return top;
}
