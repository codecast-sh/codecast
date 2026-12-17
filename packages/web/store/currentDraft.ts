import { current, type Draft } from "mutative";

// An action's `this` is not the mutative draft itself: the engine wraps it in
// its same-value watcher (watchFieldWrites, @platform/engine sameValueWrites),
// a Proxy that hands back a wrapper for every object read through it. current()
// copies through whatever it is given, so on the watcher it walks the frozen,
// untouched parts of state through wrappers, and the first frozen object it
// meets throws a Proxy invariant TypeError ("'get' on proxy: property … is a
// read-only and non-configurable data property"). The watcher passes symbol
// reads through to the draft, so mutative's own handle names the real draft.
const PROXY_DRAFT = Symbol.for("__MUTATIVE_PROXY_DRAFT__");

/** current() of a draft, an action's watched `this` included. */
export function currentDraft<T extends object>(draft: T): T {
  return current(((draft as any)[PROXY_DRAFT]?.proxy ?? draft) as Draft<T>);
}
