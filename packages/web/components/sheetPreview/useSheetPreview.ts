// Fetches a spreadsheet and parses it on the device. The bytes go from the URL
// to a worker and nowhere else: no viewer service, no upload. The fetch is
// bounded by the size cap while it streams, so a server that lies about its
// length cannot fill memory, and a parse that outlives its budget is ended.
import { useState } from "react";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { SHEET_PREVIEW_MAX_FILE_BYTES, SHEET_PREVIEW_PARSE_TIMEOUT_MS, SHEET_PREVIEW_STALL_MS } from "./limits";
import type { SheetPreviewData, SheetPreviewFailure } from "./parse";
import type { SheetPreviewRequest, SheetPreviewResponse } from "./sheetPreview.worker";

export type SheetPreviewState =
  | { status: "loading" }
  | { status: "ready"; data: SheetPreviewData }
  | { status: "failed"; failure: SheetPreviewFailure };

const tooLarge = (): SheetPreviewFailure => ({ message: "Too large to preview", code: "too-large", limitBytes: SHEET_PREVIEW_MAX_FILE_BYTES });
const tookTooLong = (): SheetPreviewFailure => ({ message: "Took too long to open", code: "timeout" });
const notLoaded = (): SheetPreviewFailure => ({ message: "Couldn't load this file", code: "download" });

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

/** Parses in a worker, or on this thread where the browser has none. Resolves with what the parse says; `stop` ends it. */
function parseOffThread(bytes: Uint8Array, name: string, onDone: (r: SheetPreviewResponse) => void): () => void {
  if (typeof Worker === "undefined") {
    let live = true;
    void (async () => {
      const { parseSheetPreview, failureOf } = await import("./parse");
      const result: SheetPreviewResponse = await parseSheetPreview(bytes, name).then(
        (data) => ({ id: 0, ok: true as const, data }),
        (e) => ({ id: 0, ok: false as const, failure: failureOf(e) }),
      );
      if (live) onDone(result);
    })();
    return () => { live = false; };
  }
  const worker = new Worker(new URL("./sheetPreview.worker.ts", import.meta.url), { type: "module" });
  // A worker has one job: once it answers it is done, and its memory goes with it.
  worker.onmessage = (e: MessageEvent<SheetPreviewResponse>) => {
    worker.terminate();
    onDone(e.data);
  };
  worker.onerror = () => {
    worker.terminate();
    onDone({ id: 0, ok: false, failure: { message: "This file couldn't be read", code: "invalid" } });
  };
  worker.postMessage({ id: 0, bytes, name } satisfies SheetPreviewRequest, [bytes.buffer]);
  return () => worker.terminate();
}

/**
 * `url` is null while the caller has none yet (a capability still being
 * minted). `size` is what the caller already knows of the file, so a known
 * oversize file is refused without a request. `attempt` re-runs a failed read.
 */
export function useSheetPreview(url: string | null, name: string, size?: number, attempt = 0): SheetPreviewState {
  const [state, setState] = useState<SheetPreviewState>({ status: "loading" });
  useWatchEffect(() => {
    if (size !== undefined && size > SHEET_PREVIEW_MAX_FILE_BYTES) {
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
      }, SHEET_PREVIEW_STALL_MS);
    };
    let live = true;
    /** The first outcome stands: a download that failed, a parse that answered after the cutoff, a second answer. */
    let settled = false;
    const settle = (next: SheetPreviewState) => {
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
        const bytes = await readCapped(response, SHEET_PREVIEW_MAX_FILE_BYTES, poke);
        clearTimeout(stall);
        if (!bytes) return settle({ status: "failed", failure: tooLarge() });
        timer = setTimeout(() => {
          stopParse?.();
          settle({ status: "failed", failure: tookTooLong() });
        }, SHEET_PREVIEW_PARSE_TIMEOUT_MS);
        stopParse = parseOffThread(bytes, name, (r) => settle(r.ok ? { status: "ready", data: r.data } : { status: "failed", failure: r.failure }));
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
  }, [url, name, size, attempt]);
  return state;
}
