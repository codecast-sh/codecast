// Published pages kept on this machine, so a page linked to a session opens
// from local bytes. The browser's own copy cannot do this: it ends within six
// minutes (infra/artifact-edge), whatever is done to renew it.
//
// One body per page version, for public pages only, drawn as the frame's own
// document (srcdoc). What a reader may see is never decided here: a body is
// read only while the page's live row (store pageEmbeds) says it is open, and
// goes when that row says otherwise. The server marks the pages that draw the
// same away from their address (PAGE_KEEPS_META); any other is remembered as
// an empty body, and framed where it is served.

import { PAGE_KEEPS_META } from "../../shared/contracts/pageEdge";
import { canvasPageUrl, pageFrameSrc } from "./publishedPageUrls";

type Row = { slug: string; gated?: boolean; missing?: true; version?: number; expires_at?: number };

const CACHE = "codecast:pages:v1";
const MAX_KEPT = 2000;
const HELD = 12;
const PARALLEL = 3;
const RETRY_MS = 300_000;
// What a page bakes in besides its content (its author, its sharing) can change without a new version.
const REFRESH_MS = 24 * 3600_000;
const KEPT_AT = "X-Kept-At";

/** The version of a page that may be kept and drawn here, or undefined. */
export function keepableVersion(row: Row | undefined): number | undefined {
  return row && row.gated === false && !row.missing && !row.expires_at && row.version ? row.version : undefined;
}

/** A kept body as a document: it finds its files, links and theme at the address it is served from. */
export function keptDocument(body: string, src: string): string {
  const head = `<meta name="referrer" content="no-referrer"><base data-codecast-kept href="${src.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}">`;
  return body.replace(/<head(?:\s[^>]*)?>/i, (tag) => tag + head);
}

const supported = () => typeof caches !== "undefined";
const held = new Map<string, string>();
const failed = new Map<string, number>();
const fetching = new Map<string, Promise<void>>();

function hold(url: string, body: string) {
  held.delete(url);
  held.set(url, body);
  if (held.size > HELD) held.delete(held.keys().next().value!);
}

function fetchBody(url: string, version: number, signal?: AbortSignal): Promise<void> {
  const running = fetching.get(url);
  if (running) return running;
  const run = (async () => {
    try {
      const timeout = AbortSignal.timeout(20_000);
      const res = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", priority: "low", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      // The header names the version delivered: a gate has none, and a page republished meanwhile has another.
      if (!res.ok || res.headers.get("X-Cast-Version") !== String(version)) throw new Error("Page unavailable");
      const text = await res.text();
      if (signal?.aborted) return;
      const body = text.includes(PAGE_KEEPS_META) ? text : "";
      const cache = await caches.open(CACHE);
      await cache.put(url, new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8", [KEPT_AT]: String(Date.now()) } }));
      failed.delete(url);
    } catch {
      failed.set(url, Date.now());
    } finally {
      fetching.delete(url);
    }
  })();
  fetching.set(url, run);
  return run;
}

/** The body if it is already in memory. */
export const heldPageBody = (slug: string, version: number): string | undefined => held.get(canvasPageUrl(slug, version));

/** The kept body of a page version, or null when it has to be framed. A page opened without one is kept for next time. */
export async function loadPageBody(slug: string, version: number): Promise<string | null> {
  if (!supported()) return null;
  const url = canvasPageUrl(slug, version);
  try {
    const hit = await (await caches.open(CACHE)).match(url);
    if (!hit) {
      void fetchBody(url, version);
      return null;
    }
    if (Date.now() - Number(hit.headers.get(KEPT_AT)) > REFRESH_MS) void fetchBody(url, version);
    const body = await hit.text();
    if (body) hold(url, body);
    return body || null;
  } catch {
    return null;
  }
}

export const canKeepPages = supported;

/** Keeps the pages it is given: fetches the ones not here, and drops a page that closed or moved to a new version. */
export function pageKeeper() {
  const stopped = new AbortController();
  let pending: Array<{ url: string; version: number }> = [];
  let active = 0;
  let running = false;
  let next: Row[] | null = null;

  function pump() {
    while (active < PARALLEL && pending.length && !stopped.signal.aborted) {
      const { url, version } = pending.shift()!;
      active++;
      void fetchBody(url, version, stopped.signal).finally(() => { active--; pump(); });
    }
  }

  async function pass(rows: Row[]) {
    const cache = await caches.open(CACHE);
    const keys = (await cache.keys()).map((r) => r.url);
    const here = new Set(keys);
    const wanted = new Map<string, number>();
    const current = new Map<string, string | undefined>();
    for (const row of rows) {
      const version = keepableVersion(row);
      const url = version ? canvasPageUrl(row.slug, version) : undefined;
      current.set(pageFrameSrc(row.slug), url);
      if (url) wanted.set(url, version!);
    }
    const stale = keys.filter((url) => {
      const page = url.split("?")[0]!;
      return current.has(page) && current.get(page) !== url;
    });
    const over = keys.filter((url) => !wanted.has(url)).slice(0, Math.max(0, keys.length - MAX_KEPT));
    for (const url of new Set([...stale, ...over])) {
      held.delete(url);
      await cache.delete(url);
    }
    const now = Date.now();
    pending = [...wanted].filter(([url]) => !here.has(url) && !fetching.has(url) && now - (failed.get(url) ?? 0) > RETRY_MS).map(([url, version]) => ({ url, version }));
    pump();
  }

  return {
    async update(rows: Row[]) {
      if (!supported()) return;
      next = rows;
      if (running) return;
      running = true;
      try {
        while (next && !stopped.signal.aborted) {
          const now = next;
          next = null;
          await pass(now);
        }
      } catch {
        // No storage: pages are framed where they are served.
      } finally {
        running = false;
      }
    },
    stop() { stopped.abort(); pending = []; },
  };
}

/** Signing out leaves nothing readable behind. */
export async function dropKeptPages(): Promise<void> {
  held.clear();
  if (supported()) await caches.delete(CACHE);
}
