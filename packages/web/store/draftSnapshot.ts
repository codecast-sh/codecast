import { current, isDraft } from "mutative";

// An action's draft lives only while its recipe runs: mutative revokes every
// proxy it handed out when the action commits, and a later read of one throws
// "Cannot perform 'get' on a proxy that has been revoked". Anything that keeps
// a value past the call (a selector's module-level memo, a deferred cache
// write) must therefore never keep a draft. A selector that memoizes takes its
// input through plainOf at entry, so whatever it computes and caches is built
// from plain objects even when an action calls it on `this`.
// Relative imports only: the phone bundles this file.

/** The value itself, or a plain snapshot of it when it is a draft. */
export function plainOf<T>(value: T): T {
  return isDraft(value) ? (current(value as object) as T) : value;
}
