// Whether a site lets this app show it in a frame.
//
// A browser hides the answer from the page that embeds the frame: a refused
// cross-origin frame and one that painted look identical from the parent
// (components/browser/backends/FrameBackend.tsx). The answer is in the site's
// response headers, so the server fetches the address the way a frame would
// and reads them: CSP `frame-ancestors`, else `X-Frame-Options`. The browser
// pane asks before it decides what to show (lib/browserPane askFraming).
//
// Served at /api/frame-check by server/index.ts in production and by the vite
// dev server (vite.config.ts), so both answer the same.

import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { internalAddressRefusal, internalHostRefusal, isIpLiteral } from "../../shared/contracts/internalHost";

export type FramingVerdict = "allows" | "refuses" | "unknown";

const MAX_HOPS = 5;
const TIMEOUT_MS = 5000;

/** The verdict a browser would reach for a frame at `pageUrl` (the final
 *  address, after redirects) inside a document at `appOrigin`. */
export function framingVerdict(headers: Headers, pageUrl: string, appOrigin: string): "allows" | "refuses" {
  const page = new URL(pageUrl);
  const app = new URL(appOrigin);
  const policies = (headers.get("content-security-policy") ?? "")
    .split(",")
    .map((p) => p.split(";").map((d) => d.trim().split(/\s+/)).find((d) => d[0]?.toLowerCase() === "frame-ancestors"))
    .filter((d): d is string[] => !!d);
  // frame-ancestors, when present, overrides X-Frame-Options; every policy
  // that carries it must allow the embedder.
  if (policies.length > 0) {
    return policies.every((d) => d.slice(1).some((src) => sourceMatches(src, page, app))) ? "allows" : "refuses";
  }
  for (const raw of (headers.get("x-frame-options") ?? "").split(",")) {
    const v = raw.trim().toLowerCase();
    if (v === "deny") return "refuses";
    if (v === "sameorigin" && page.origin !== app.origin) return "refuses";
    // ALLOW-FROM and anything else are ignored by current browsers.
  }
  return "allows";
}

function sourceMatches(src: string, page: URL, app: URL): boolean {
  const s = src.toLowerCase();
  if (s === "'none'") return false;
  if (s === "'self'") return page.origin === app.origin;
  if (s === "*") return app.protocol === "http:" || app.protocol === "https:";
  if (/^[a-z][a-z0-9+.-]*:$/.test(s)) return app.protocol === s || (s === "http:" && app.protocol === "https:");
  const m = s.match(/^(?:([a-z][a-z0-9+.-]*):\/\/)?(\*\.)?([^:/]+|\*)(?::(\d+|\*))?(?:\/.*)?$/);
  if (!m) return false;
  const [, scheme, wildcard, host, port] = m;
  if (scheme && `${scheme}:` !== app.protocol && !(scheme === "http" && app.protocol === "https:")) return false;
  if (host !== "*") {
    if (wildcard ? !app.hostname.endsWith(`.${host}`) : app.hostname !== host) return false;
  }
  if (port && port !== "*") {
    const appPort = app.port || (app.protocol === "https:" ? "443" : "80");
    if (port !== appPort) return false;
  }
  return true;
}

type Resolve = (host: string) => Promise<string[]>;
const systemResolve: Resolve = async (host) => (await lookup(host, { all: true })).map((a) => a.address);

/** The addresses to connect to for a public http(s) host, IPv4 first, or null. The check must
 *  never become a way to probe the server's own network, so every address the
 *  name has must be public, by the rules all our server fetches share. */
export async function publicAddresses(url: URL, resolve: Resolve = systemResolve): Promise<string[] | null> {
  if (internalHostRefusal(url.href)) return null;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIpLiteral(host)) return [host];
  const addrs = await resolve(host).catch(() => []);
  if (addrs.length === 0 || addrs.some((a) => internalAddressRefusal(a))) return null;
  return addrs.sort((a, b) => isIP(a) - isIP(b));
}

const FRAME_HEADERS = {
  "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
  accept: "text/html,application/xhtml+xml,*/*;q=0.8",
  "sec-fetch-dest": "iframe",
  "sec-fetch-mode": "navigate",
};

/** The status and headers `url` answers with when asked at `addresses`. The name
 *  is not resolved a second time, so only an address that was checked is
 *  connected to. The body is never read. */
export function headersAt(url: URL, addresses: string[]): Promise<{ status: number; headers: Headers }> {
  return new Promise((resolve, reject) => {
    const found = addresses.map((address) => ({ address, family: isIP(address) }));
    const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      agent: false,
      headers: FRAME_HEADERS,
      signal: AbortSignal.timeout(TIMEOUT_MS),
      lookup: (_host: string, opts: any, done: any) => (opts?.all ? done(null, found) : done(null, found[0].address, found[0].family)),
    }, (res) => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(res.headers)) {
        for (const v of Array.isArray(value) ? value : [value]) if (v !== undefined) headers.append(name, v);
      }
      resolve({ status: res.statusCode ?? 0, headers });
      res.destroy();
    });
    req.on("error", reject);
    // A 101 answer closes the request with neither a response nor an error.
    req.on("close", () => reject(new Error("closed without an answer")));
    req.end();
  });
}

/** Fetches `url` as a frame would (following redirects by hand, so each hop
 *  is checked) and judges the final response's headers. */
export async function checkFraming(url: string, appOrigin: string): Promise<FramingVerdict> {
  let current: URL;
  try {
    current = new URL(url);
    new URL(appOrigin);
  } catch {
    return "unknown";
  }
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    const addresses = await publicAddresses(current);
    if (!addresses) return "unknown";
    let res: { status: number; headers: Headers };
    try {
      res = await headersAt(current, addresses);
    } catch {
      return "unknown";
    }
    const next = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (next) {
      try {
        current = new URL(next, current);
      } catch {
        return "unknown";
      }
      continue;
    }
    return framingVerdict(res.headers, current.href, appOrigin);
  }
  return "unknown";
}

const CACHE_MS = 10 * 60_000;
/** Sites one caller may have asked for in a window, and sites asked at once for everybody. The route takes no sign-in
 *  (signed out share pages use the pane), so these are what keep it from being anyone's free request sender. */
export const ASKS_PER_CALLER = 60;
const ASK_WINDOW_MS = 10 * 60_000;
export const ASKS_AT_ONCE = 32;

/**
 * The /api/frame-check handler body: `u` the page, `o` the app origin that will frame it, `caller` who asks (their
 * address, when a proxy we trust says it). An answer held for the page costs nothing; past a limit the verdict is
 * `unknown`, which the pane already handles as a site it could not ask.
 */
export function createFrameCheck(check: typeof checkFraming = checkFraming, now: () => number = Date.now) {
  const cache = new Map<string, { verdict: FramingVerdict; at: number }>();
  let asks = new Map<string, number>();
  let windowStart = now();
  let running = 0;
  return async (search: URLSearchParams, caller = "unknown"): Promise<{ verdict: FramingVerdict }> => {
    const u = search.get("u") ?? "";
    const o = search.get("o") ?? "";
    const key = `${o} ${u}`;
    const hit = cache.get(key);
    if (hit && now() - hit.at < CACHE_MS) return { verdict: hit.verdict };
    if (now() - windowStart >= ASK_WINDOW_MS) {
      asks = new Map();
      windowStart = now();
    }
    const asked = asks.get(caller) ?? 0;
    if (asked >= ASKS_PER_CALLER || running >= ASKS_AT_ONCE) return { verdict: "unknown" };
    asks.set(caller, asked + 1);
    running++;
    try {
      const verdict = await check(u, o);
      if (cache.size > 2000) cache.clear();
      cache.set(key, { verdict, at: now() });
      return { verdict };
    } finally {
      running--;
    }
  };
}

/** The one handler prod and dev share. */
export const frameCheckResponse = createFrameCheck();
