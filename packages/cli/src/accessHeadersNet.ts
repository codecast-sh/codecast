// Puts the access headers, and the client certificate when one is set
// (clientCertNet.ts), on the CLI's and the daemon's own requests, in one place,
// so no call site (a fetch, ConvexHttpClient, the Convex socket) has to know
// about them.
//
// The rules, each held by accessHeadersNet.test.ts (and, for the certificate,
// by clientCert.e2e.test.ts):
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
//  - The certificate follows the same two rules as the headers: only a request
//    to its exact origin presents it, and a redirect to another origin goes out
//    without it (a request that presents one follows its redirects here, as
//    one that carries headers does).
//  - A certificate that cannot be opened (moved, renewed, half written) never
//    throws out of a socket's constructor: Convex opens its reconnects from a
//    timer, where a throw is an uncaught exception that ends the daemon. The
//    socket opens without it, says why once, and the handshake fails and is
//    retried like any other.
//  - With no file, or an empty one, nothing is installed or changes.
//
// A leaf, like accessHeadersStore.ts (bench/bootGraph.guard.test.ts). The
// certificate half (clientCertNet.ts) is required only when a client-certs file
// exists, at the moment the wrapper is installed and before any request can go
// out, so a machine without one never loads it.

import * as fs from "node:fs";
import * as path from "node:path";
import { originOf } from "@codecast/shared/contracts/accessHeaders";
import { defaultConfigDir } from "./config/configDir.js";
import { type HeadersByOrigin, accessHeadersPath, parseAccessHeaders } from "./accessHeadersStore.js";
import type { ClientCertSource } from "./clientCertNet.js";
import { clientCertsPath } from "./clientCertStore.js";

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
export function withAccessHeaders<F extends typeof fetch>(base: F, source: HeaderSource, certs?: ClientCertSource): F {
  /** `base` for one hop, with the origin's certificate when it has one, and a failed handshake over it said clearly. */
  const send = async (target: string, opts: RequestInit & Record<string, unknown>): Promise<Response> => {
    const tls = certs?.tlsFor(target);
    let res: Response;
    try {
      // The caller's own tls options win, field by field.
      res = await base(target, tls ? { ...opts, tls: { ...tls, ...(opts.tls as object | undefined) } } : opts);
    } catch (err) {
      throw certs?.explain(target, err) ?? err;
    }
    return refused(target, res);
  };
  /** `res`, unless it is the page a proxy answers a missing or unaccepted client certificate with. */
  const refused = async (target: string, res: Response): Promise<Response> => {
    if (res.status === 400 && certs) {
      const said = await certs.rejected(target, res);
      if (said) throw said;
    }
    return res;
  };
  const wrapped = async (input: any, init?: RequestInit): Promise<Response> => {
    const first = requestUrl(input);
    if (!headersForUrl(first, source) && !certs?.knows(first)) {
      // Native redirects, so the hop that answered is the response's own URL, not the first one. A request that threw cannot be named
      // by hop (the runtime's error carries the first URL), which is why a request to a server this CLI knows follows its redirects below.
      const res = await base(input, init);
      return refused(res.url || first, res);
    }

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
      const res = await send(target, { ...rest, signal, method, headers, body: body as BodyInit | null | undefined, redirect: redirect === "follow" ? "manual" : redirect });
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
 * handshake and its client certificate (bun and node take both in the second
 * argument's options object). A socket to any other origin opens as before.
 * A socket that fails its handshake over a certificate says so once, on
 * stderr, naming the server (the socket's own error event carries only the
 * runtime's text).
 */
export function headerWebSocket(Native: typeof WebSocket, source: HeaderSource, certs?: ClientCertSource): typeof WebSocket {
  const Base = Native as unknown as new (url: string | URL, options?: unknown) => WebSocket;
  // What was said, by origin and reason: the same reason is not repeated while a socket retries, and a connection that opens starts the origin over.
  // A reason is one of three, so the set grows by origin only, never by the runtime's wording.
  const told = new Set<string>();
  const sayOnce = (origin: string, reason: "unusable" | "rejected" | "needed", message: string) => {
    const key = `${origin} ${reason}`;
    if (told.has(key)) return;
    told.add(key);
    console.error(message);
  };
  class AccessHeaderSocket extends Base {
    constructor(url: string | URL, protocols?: string | string[]) {
      const headers = headersForUrl(String(url), source);
      let tls: ReturnType<ClientCertSource["tlsFor"]> | undefined;
      try {
        tls = certs?.tlsFor(String(url));
      } catch (err) {
        if ((err as Error | undefined)?.name !== "ClientCertError") throw err;
        const origin = originOf(String(url));
        if (origin) sayOnce(origin, "unusable", (err as Error).message);
      }
      super(url, headers || tls ? { protocols: typeof protocols === "string" ? [protocols] : (protocols ?? []), ...(headers ? { headers } : {}), ...(tls ? { tls } : {}) } : protocols);
      if (certs) {
        const origin = originOf(String(url));
        this.addEventListener("open", () => {
          for (const key of [...told]) if (origin && key.startsWith(`${origin} `)) told.delete(key);
        });
        this.addEventListener("error", (event: any) => {
          const said = certs.explain(String(url), event);
          if (said && origin) sayOnce(origin, certs.entryFor(String(url)) ? "rejected" : "needed", said.message);
        });
      }
    }
  }
  return AccessHeaderSocket as unknown as typeof WebSocket;
}

/**
 * The servers this CLI knows without a certificate: the configured Convex
 * and web addresses (CONVEX_URL, config.json's convex_url and web_url, and
 * the managed policy's), and every origin with access headers. The only ones
 * a hint to set a certificate is given for. The daemon reads its server
 * through the managed policy (applyManagedPolicy), so an MDM-set one is the
 * server it talks to: the policy comes from the effective file the daemon
 * writes (managed-policy.json), a plain read here because the policy
 * resolver is not on the boot graph (bench/bootGraph.guard.test.ts). Both
 * files are read again only when they move, at most once a second.
 */
export function knownServerOrigins(configDir: string, source: HeaderSource, clock: () => number = Date.now): () => Iterable<string> {
  const files = [path.join(configDir, "config.json"), path.join(configDir, "managed-policy.json")];
  let stamp = "";
  let checkedAt = -Infinity;
  let configured: string[] = [];
  const urls = (bag: unknown): string[] => {
    const b = bag as { convex_url?: unknown; web_url?: unknown } | null | undefined;
    return [b?.convex_url, b?.web_url].filter((u): u is string => typeof u === "string" && u !== "");
  };
  return () => {
    const at = clock();
    if (at - checkedAt >= RECHECK_MS || at < checkedAt) {
      checkedAt = at;
      const now = files
        .map((f) => {
          try {
            const st = fs.statSync(f);
            return `${st.mtimeMs}:${st.size}`;
          } catch {
            return "-";
          }
        })
        .join("|");
      if (now !== stamp) {
        stamp = now;
        configured = [];
        const [config, policy] = files.map((f) => {
          try {
            return JSON.parse(fs.readFileSync(f, "utf-8"));
          } catch {
            return null;
          }
        });
        // The policy's values win over config.json's in the daemon, so they come first.
        configured = [...urls(policy?.values), ...urls(config)];
      }
    }
    return [...configured, ...(process.env.CONVEX_URL ? [process.env.CONVEX_URL] : []), ...source().keys()];
  };
}

type Globals = { fetch?: typeof fetch; WebSocket?: typeof WebSocket };

/**
 * Wraps the global fetch and WebSocket when this machine has an access
 * headers file. Safe to call from every entry: a wrapped global is left alone.
 * Returns whether it installed anything.
 */
export function installAccessHeaders(opts: { configDir?: string; target?: Globals; clock?: () => number } = {}): boolean {
  const configDir = opts.configDir ?? defaultConfigDir();
  const file = accessHeadersPath(opts.configDir);
  const certFile = clientCertsPath(opts.configDir);
  if (!fs.existsSync(file) && !fs.existsSync(certFile)) return false;
  const target: Globals = opts.target ?? globalThis;
  const source = fileHeaderSource(file, opts.clock);
  // Loaded only now, and only for a machine that has a certificate file: the module is about 24 KB that every start would otherwise parse.
  const certs = fs.existsSync(certFile)
    ? (require("./clientCertNet.js") as typeof import("./clientCertNet.js")).fileClientCertSource(certFile, opts.clock, knownServerOrigins(configDir, source, opts.clock))
    : undefined;
  // For the one caller that is not a fetch: the curl behind `cast cloud` (hosts/providers/codecast.ts).
  if (!opts.target) {
    (globalThis as any)[Symbol.for("codecast.accessHeaders.lookup")] = (url: string) => headersForUrl(url, source);
    (globalThis as any)[Symbol.for("codecast.clientCert.lookup")] = (url: string) => certs?.entryFor(url) ?? null;
  }
  let installed = false;
  if (target.fetch && !(target.fetch as any)[INSTALLED]) {
    const wrapped = withAccessHeaders(target.fetch, source, certs);
    (wrapped as any)[INSTALLED] = true;
    target.fetch = wrapped;
    installed = true;
  }
  if (target.WebSocket && !(target.WebSocket as any)[INSTALLED]) {
    const wrapped = headerWebSocket(target.WebSocket, source, certs);
    (wrapped as any)[INSTALLED] = true;
    target.WebSocket = wrapped;
    installed = true;
  }
  return installed;
}
