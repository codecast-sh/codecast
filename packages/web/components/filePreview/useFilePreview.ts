// Fetches a file and parses it on the device, for every kind of preview. The
// bytes go from the URL to a worker and nowhere else: no viewer service, no
// upload. The fetch is bounded by the size cap while it streams, so a server
// that lies about its length cannot fill memory, and a parse that outlives its
// budget is ended. A kind supplies only how its parse starts (`startParse`).
import { useState } from "react";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import type { PreviewFailure } from "./failure";
import { PREVIEW_MAX_FILE_BYTES, PREVIEW_PARSE_TIMEOUT_MS, PREVIEW_STALL_MS } from "./limits";

export type PreviewState<T> =
  | { status: "loading" }
  | { status: "ready"; data: T }
  | { status: "failed"; failure: PreviewFailure };

export type PreviewRequest = { id: number; bytes: Uint8Array; name: string };
export type PreviewResponse<T> = { id: number; ok: true; data: T } | { id: number; ok: false; failure: PreviewFailure };

/** Starts a parse of the bytes; the answer goes to `onDone` once, and the returned function ends the parse. */
export type StartParse<T> = (bytes: Uint8Array, name: string, onDone: (r: PreviewResponse<T>) => void) => () => void;

const tooLarge = (): PreviewFailure => ({ message: "Too large to preview", code: "too-large", limitBytes: PREVIEW_MAX_FILE_BYTES });
const tookTooLong = (): PreviewFailure => ({ message: "Took too long to open", code: "timeout" });
const notLoaded = (): PreviewFailure => ({ message: "Couldn't load this file", code: "download" });

/** The body of a response, read up to the cap; null when it is longer than that. `onChunk` hears of every piece that arrives. */
async function readCapped(response: Response, max: number, onChunk?: () => void): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) return null;
  const reader = response.body?.getReader();
  if (!reader) {
    const buf = new Uint8Array(await response.arrayBuffer());
    return buf.length > max ? null : buf;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    onChunk?.();
    total += value.length;
    if (total > max) {
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/**
 * How a kind parses: in a worker, or on this thread where the browser has none. `spawn` is the kind's own
 * `new Worker(new URL("./x.worker.ts", import.meta.url), { type: "module" })`, written in its file because
 * Vite bundles a worker only from that literal form.
 */
export function startParse<T>(spawn: () => Worker, inThread: () => Promise<{ parse: (bytes: Uint8Array, name: string) => Promise<T>; failureOf: (e: unknown) => PreviewFailure }>): StartParse<T> {
  return (bytes, name, onDone) => {
    if (typeof Worker === "undefined") {
      let live = true;
      void (async () => {
        const { parse, failureOf } = await inThread();
        const result: PreviewResponse<T> = await parse(bytes, name).then(
          (data) => ({ id: 0, ok: true as const, data }),
          (e) => ({ id: 0, ok: false as const, failure: failureOf(e) }),
        );
        if (live) onDone(result);
      })();
      return () => { live = false; };
    }
    const worker = spawn();
    // A worker has one job: once it answers it is done, and its memory goes with it.
    worker.onmessage = (e: MessageEvent<PreviewResponse<T>>) => {
      worker.terminate();
      onDone(e.data);
    };
    worker.onerror = () => {
      worker.terminate();
      onDone({ id: 0, ok: false, failure: { message: "This file couldn't be read", code: "invalid" } });
    };
    worker.postMessage({ id: 0, bytes, name } satisfies PreviewRequest, [bytes.buffer]);
    return () => worker.terminate();
  };
}

/**
 * `url` is null while the caller has none yet (a capability still being
 * minted). `size` is what the caller already knows of the file, so a known
 * oversize file is refused without a request. `attempt` re-runs a failed read.
 */
export function useFilePreview<T>(start: StartParse<T>, url: string | null, name: string, size?: number, attempt = 0): PreviewState<T> {
  const [state, setState] = useState<PreviewState<T>>({ status: "loading" });
  useWatchEffect(() => {
    if (size !== undefined && size > PREVIEW_MAX_FILE_BYTES) {
      setState({ status: "failed", failure: tooLarge() });
      return;
    }
    if (!url) {
      setState({ status: "loading" });
      return;
    }
    setState({ status: "loading" });
    const abort = new AbortController();
    let stopParse: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** Ends a download that has stopped sending: a stalled server must not leave "Loading" up forever. */
    let stall: ReturnType<typeof setTimeout> | undefined;
    /** Set when the stall limit ended the request, so the failure says it took too long and not that the file is damaged. */
    let stalled = false;
    const poke = () => {
      clearTimeout(stall);
      stall = setTimeout(() => {
        stalled = true;
        abort.abort();
      }, PREVIEW_STALL_MS);
    };
    let live = true;
    /** The first outcome stands: a download that failed, a parse that answered after the cutoff, a second answer. */
    let settled = false;
    const settle = (next: PreviewState<T>) => {
      if (!live || settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(stall);
      setState(next);
    };
    (async () => {
      try {
        poke();
        const response = await fetch(url, { signal: abort.signal, credentials: "omit" });
        if (!response.ok) return settle({ status: "failed", failure: notLoaded() });
        const bytes = await readCapped(response, PREVIEW_MAX_FILE_BYTES, poke);
        clearTimeout(stall);
        if (!bytes) return settle({ status: "failed", failure: tooLarge() });
        timer = setTimeout(() => {
          stopParse?.();
          settle({ status: "failed", failure: tookTooLong() });
        }, PREVIEW_PARSE_TIMEOUT_MS);
        stopParse = start(bytes, name, (r) => settle(r.ok ? { status: "ready", data: r.data } : { status: "failed", failure: r.failure }));
      } catch {
        settle({ status: "failed", failure: stalled ? tookTooLong() : notLoaded() });
      }
    })();
    return () => {
      live = false;
      abort.abort();
      clearTimeout(timer);
      clearTimeout(stall);
      stopParse?.();
    };
  }, [start, url, name, size, attempt]);
  return state;
}
