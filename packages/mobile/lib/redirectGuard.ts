// Keeps an access header on the server it was set for when a request is
// redirected, with no React Native in it so bun can test it.
//
// React Native's iOS networking carries every header of a request on to the
// target of a redirect, whatever origin that is. The native module
// (modules/codecast-client-cert, AccessHeaderGuard) wraps that step and takes
// the named headers off a request that leaves the server's exact origin. JS only
// says which names belong to which origin, never a value, and only through a
// module the binary may lack: without it the call does nothing, and a redirect
// carries the headers on, as it did before.
//
// Two sources name headers for an origin and the native side holds their union:
// the boot server's stored headers (set once, before its first request) and the
// headers of a check that goes over React Native's fetch (held while it runs).

import { type AccessHeader, originOf } from './accessHeaders';

/** The part of the native module this uses. */
export type RedirectGuardNative = { guardHeaders(origin: string, names: string[]): boolean };

type FetchLike = (input: any, init?: any) => Promise<Response>;

export type RedirectGuard = {
  /** Names the headers of `serverUrl`'s origin that stay for good (the boot server's). */
  keep(serverUrl: string, headers: readonly AccessHeader[]): void;
  /** Names them until the returned function is called. */
  hold(serverUrl: string, headers: readonly AccessHeader[]): () => void;
  /** `inner` that holds `headers` of `serverUrl` for the length of each call. */
  around<F extends FetchLike>(inner: F, serverUrl: string, headers: readonly AccessHeader[]): F;
};

function namesOf(headers: readonly AccessHeader[]): string[] {
  return headers.map(({ name }) => name.trim().toLowerCase()).filter((name) => name !== '');
}

export function createRedirectGuard(getNative: () => RedirectGuardNative | null): RedirectGuard {
  const kept = new Map<string, string[]>();
  const held = new Map<string, Map<symbol, string[]>>();
  const told = new Map<string, string>();

  function tell(origin: string): void {
    const union = new Set<string>(kept.get(origin) ?? []);
    for (const names of held.get(origin)?.values() ?? []) for (const n of names) union.add(n);
    const names = [...union].sort();
    const sig = names.join(',');
    // A launch that never named a header never calls the module.
    if (sig === (told.get(origin) ?? '')) return;
    try {
      const native = getNative();
      if (!native) return;
      const inPlace = native.guardHeaders(origin, names);
      // One that is not in place is asked for again by the next request that names headers.
      if (sig && inPlace) told.set(origin, sig);
      else told.delete(origin);
    } catch {}
  }

  const guard: RedirectGuard = {
    keep(serverUrl, headers) {
      const origin = originOf(serverUrl);
      if (!origin) return;
      kept.set(origin, namesOf(headers));
      tell(origin);
    },
    hold(serverUrl, headers) {
      const origin = originOf(serverUrl);
      const names = namesOf(headers);
      if (!origin) return () => {};
      const token = Symbol('hold');
      const forOrigin = held.get(origin) ?? new Map<symbol, string[]>();
      forOrigin.set(token, names);
      held.set(origin, forOrigin);
      tell(origin);
      return () => {
        if (!forOrigin.delete(token)) return;
        if (forOrigin.size === 0) held.delete(origin);
        tell(origin);
      };
    },
    around(inner, serverUrl, headers) {
      if (!originOf(serverUrl) || namesOf(headers).length === 0) return inner;
      return (async (input: any, init?: any) => {
        const release = guard.hold(serverUrl, headers);
        try {
          return await inner(input, init);
        } finally {
          release();
        }
      }) as unknown as typeof inner;
    },
  };
  return guard;
}
