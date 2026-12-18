// Puts the access headers on the CLI's and the daemon's own requests, in one
// place, so no call site (a fetch, ConvexHttpClient, the Convex socket) has to
// know about them.
//
// The rules, each held by accessHeadersNet.test.ts:
//  - A request carries a pair only when its origin (scheme, host, port; ws and
//    wss count as http and https) is exactly the origin the pair is stored
//    for. Every other request goes out untouched.
//  - A redirect never carries them to another origin. The fetch the runtime
//    runs keeps custom headers across a cross-origin redirect (it strips only
//    Authorization), so a request that carries them follows its redirects
//    here, one hop at a time, and adds the pairs back only on a hop whose
//    origin is stored. A socket does not follow redirects.
//  - A value is never logged, thrown or returned: nothing here prints, and an
//    error is the runtime's own.
//  - With no file, or an empty one, nothing is installed or changes.
//
// A leaf, like accessHeadersStore.ts (bench/bootGraph.guard.test.ts).

import * as fs from "node:fs";
import { originOf } from "@codecast/shared/contracts/accessHeaders";
import { type HeadersByOrigin, accessHeadersPath, parseAccessHeaders } from "./accessHeadersStore.js";

/** Where the pairs come from, asked on every request so an edit lands without a restart. */
export type HeaderSource = () => HeadersByOrigin;

const MAX_REDIRECTS = 20;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const INSTALLED = Symbol.for("codecast.accessHeaders.installed");

const RECHECK_MS = 1000;

/**
 * The file's pairs, read again only when its size or mtime moves. The file is
 * looked at most once a second: a stat on every request would run on the
 * daemon's event loop for every call to every host.
 */
export function fileHeaderSource(file: string, clock: () => number = Date.now): HeaderSource {
  let stamp = "";
  let checkedAt = -Infinity;
  let cached: HeadersByOrigin = new Map();
  return () => {
    const at = clock();
    if (at - checkedAt < RECHECK_MS && at >= checkedAt) return cached;
    checkedAt = at;
    let now = "";
    try {
      const st = fs.statSync(file);
      now = `${st.mtimeMs}:${st.size}`;
    } catch {}
    if (now !== stamp) {
      stamp = now;
      try {
        cached = now ? parseAccessHeaders(fs.readFileSync(file, "utf-8")) : new Map();
      } catch {
        cached = new Map();
      }
    }
    return cached;
  };
}

/** The pairs stored for `url`'s exact origin, or null. */
export function headersForUrl(url: string, source: HeaderSource): Record<string, string> | null {
  const origin = originOf(url);
  const rows = origin ? source().get(origin) : undefined;
  if (!rows || rows.length === 0) return null;
  const out: Record<string, string> = {};
  for (const row of rows) out[row.name] = row.value;
  return out;
}

function requestUrl(input: unknown): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return typeof (input as { url?: unknown } | null)?.url === "string" ? (input as { url: string }).url : "";
}

/** A body that can be sent again on the next hop of a redirect. */
function replayable(body: unknown): boolean {
  return body == null || typeof body === "string" || body instanceof ArrayBuffer || ArrayBuffer.isView(body) || body instanceof URLSearchParams || body instanceof Blob || body instanceof FormData;
}

const BODY_HEADERS = ["content-type", "content-length", "content-encoding", "content-language", "content-location"];

/**
 * `base` that adds the stored pairs to a request for their exact origin, and
 * follows that request's redirects itself so a hop to another origin goes out
 * without them. Any other request is passed to `base` as it came.
 */
export function withAccessHeaders<F extends typeof fetch>(base: F, source: HeaderSource): F {
  const wrapped = async (input: any, init?: RequestInit): Promise<Response> => {
    const first = requestUrl(input);
    if (!headersForUrl(first, source)) return base(input, init);

    const asRequest = typeof Request !== "undefined" && input instanceof Request ? (input as Request) : null;
    let method = (init?.method ?? asRequest?.method ?? "GET").toUpperCase();
    const caller = new Headers(init?.headers ?? asRequest?.headers);
    const redirect = init?.redirect ?? asRequest?.redirect ?? "follow";
    let body: unknown = init?.body;
    if (body === undefined && asRequest && method !== "GET" && method !== "HEAD") body = await asRequest.clone().arrayBuffer();
    const { method: _m, headers: _h, body: _b, redirect: _r, ...rest } = init ?? {};
    const signal = init?.signal ?? asRequest?.signal;

    let target = first;
    for (let hop = 0; ; hop++) {
      const headers = new Headers(caller);
      // The caller's own header of the same name wins.
      for (const [name, value] of Object.entries(headersForUrl(target, source) ?? {})) if (!headers.has(name)) headers.set(name, value);
      const res = await base(target, { ...rest, signal, method, headers, body: body as BodyInit | null | undefined, redirect: redirect === "follow" ? "manual" : redirect });
      if (redirect !== "follow" || !REDIRECT_STATUSES.has(res.status)) return res;
      const location = res.headers.get("location");
      if (!location) return res;
      await res.body?.cancel().catch(() => {});
      if (hop >= MAX_REDIRECTS) throw new TypeError("fetch failed: too many redirects");
      let next: string;
      try {
        next = new URL(location, target).href;
      } catch {
        return res;
      }
      if (originOf(next) !== originOf(target)) caller.delete("authorization");
      if (res.status === 303 ? method !== "GET" && method !== "HEAD" : (res.status === 301 || res.status === 302) && method === "POST") {
        method = "GET";
        body = undefined;
        for (const name of BODY_HEADERS) caller.delete(name);
      } else if (!replayable(body)) {
        // Native fetch rejects a stream body meeting a 307 or 308, this hands back the 3xx.
        return res;
      }
      target = next;
    }
  };
  return wrapped as unknown as F;
}

/**
 * `Native` that opens a socket to a stored origin with its pairs on the
 * handshake (bun and node take them in the second argument's options object).
 * A socket to any other origin opens as before.
 */
export function headerWebSocket(Native: typeof WebSocket, source: HeaderSource): typeof WebSocket {
  const Base = Native as unknown as new (url: string | URL, options?: unknown) => WebSocket;
  class AccessHeaderSocket extends Base {
    constructor(url: string | URL, protocols?: string | string[]) {
      const headers = headersForUrl(String(url), source);
      super(url, headers ? { protocols: typeof protocols === "string" ? [protocols] : (protocols ?? []), headers } : protocols);
    }
  }
  return AccessHeaderSocket as unknown as typeof WebSocket;
}

type Globals = { fetch?: typeof fetch; WebSocket?: typeof WebSocket };

/**
 * Wraps the global fetch and WebSocket when this machine has an access
 * headers file. Safe to call from every entry: a wrapped global is left alone.
 * Returns whether it installed anything.
 */
export function installAccessHeaders(opts: { configDir?: string; target?: Globals; clock?: () => number } = {}): boolean {
  const file = accessHeadersPath(opts.configDir);
  if (!fs.existsSync(file)) return false;
  const target: Globals = opts.target ?? globalThis;
  const source = fileHeaderSource(file, opts.clock);
  // For the one caller that is not a fetch: the curl behind `cast cloud` (hosts/providers/codecast.ts).
  if (!opts.target) (globalThis as any)[Symbol.for("codecast.accessHeaders.lookup")] = (url: string) => headersForUrl(url, source);
  let installed = false;
  if (target.fetch && !(target.fetch as any)[INSTALLED]) {
    const wrapped = withAccessHeaders(target.fetch, source);
    (wrapped as any)[INSTALLED] = true;
    target.fetch = wrapped;
    installed = true;
  }
  if (target.WebSocket && !(target.WebSocket as any)[INSTALLED]) {
    const wrapped = headerWebSocket(target.WebSocket, source);
    (wrapped as any)[INSTALLED] = true;
    target.WebSocket = wrapped;
    installed = true;
  }
  return installed;
}
