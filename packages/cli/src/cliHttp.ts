// Resilient HTTP for the CLI's calls to the codecast backend.
//
// History: every `cast` subcommand POSTed to the backend with a bare `fetch` —
// no timeout, no retry. When the self-hosted Convex backend is slow or contended
// (e.g. while the sync daemon is draining a large retry queue), commands would
// hang indefinitely with no feedback. The daemon already bounds its own calls
// with AbortSignal.timeout; this brings the same discipline to the CLI.

import { callerHeaders } from "@codecast/shared/contracts/memoryCaller";
import { sessionIdFromEnv } from "./sessionIdentity.js";

export interface CliFetchOptions {
  /**
   * Abort a single attempt after this many ms. Default 45s — deliberately
   * generous so a legitimately slow-but-working query is never aborted (the
   * slowest healthy reads observed were ~20s). Override per-call or via the
   * CAST_HTTP_TIMEOUT_MS env var.
   */
  timeoutMs?: number;
  /**
   * Extra attempts after the first, on a transient failure (timeout or 5xx).
   * Default 0: safe for non-idempotent POSTs (a create that timed out may have
   * committed server-side). Set 1+ only for idempotent reads.
   */
  retries?: number;
  /** Notified before each retry. Used for debug output and in tests. */
  onRetry?: (info: { url: string; attempt: number; reason: string }) => void;
  /** A read: a failed answer's message says nothing was read rather than nothing saved. */
  read?: boolean;
}

export const DEFAULT_CLI_TIMEOUT_MS = 45_000;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * A Convex write that lost an optimistic-concurrency race on every server
 * retry. Nothing was applied, so even a create can be sent again. A busy
 * account's message traffic keeps its sync head hot, and a spawn's insert
 * failed on it after six minutes of host preparation (2026-10-05). Convex says
 * it two ways, and a CLI route relays either as a 500 carrying only the
 * message: "Documents read from or written to the "<table>" table changed
 * while this mutation was being run ..." and "Data read or written in this
 * mutation changed while it was being run ...". The second ended `cast repo
 * lease` at once, its place in line lost, on Dec 15.
 */
export function isWriteConflict(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err);
  return /OptimisticConcurrencyControlFailure|changed while (?:this mutation|it) was being run/.test(text);
}

/** Convex shed the call for its load, so it never ran (shared/contracts/convexErrors.ts). */
export { isLoadShed } from "@codecast/shared/contracts/convexErrors";
const WRITE_CONFLICT_RETRIES = 5;
const backoffMs = (attempt: number) => 400 * (attempt + 1);

/** Send a Convex mutation again while it loses the race above, for callers on the Convex client rather than cliFetch. */
export async function retryWriteConflicts<T>(send: () => Promise<T>, waitMs: (attempt: number) => number = backoffMs): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send();
    } catch (err) {
      if (attempt >= WRITE_CONFLICT_RETRIES || !isWriteConflict(err)) throw err;
      await delay(waitMs(attempt));
    }
  }
}

function isTimeoutError(err: unknown): boolean {
  const name = (err as { name?: string } | undefined)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

/**
 * Drop-in replacement for `fetch` that bounds each attempt with a timeout and
 * optionally retries transient failures. Returns the final `Response`; the
 * caller keeps its existing `.json()` / `.ok` handling unchanged.
 */

export async function cliFetch(
  url: string,
  init: RequestInit,
  opts: CliFetchOptions = {},
): Promise<Response> {
  const envTimeout = Number(process.env.CAST_HTTP_TIMEOUT_MS);
  const timeoutMs = opts.timeoutMs ?? (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : DEFAULT_CLI_TIMEOUT_MS);
  const retries = opts.retries ?? 0;
  const notifyRetry = (attempt: number, reason: string) => {
    opts.onRetry?.({ url, attempt, reason });
    if (process.env.CAST_DEBUG) console.error(`[cast] ${url} ${reason}; retrying (${attempt + 1}/${retries})`);
  };

  // A slow backend otherwise looks like a hung command: say once that the CLI is waiting on it.
  const waitNote = setTimeout(() => process.stderr.write(`waiting on the codecast backend (${new URL(url).pathname})…\n`), WAIT_NOTE_MS);
  waitNote.unref?.();
  try {
    const response = await fetchWithRetries(url, init, timeoutMs, retries, notifyRetry);
    return response.ok ? response : withLegibleJson(response, new URL(url).pathname, opts.read ?? false);
  } finally {
    clearTimeout(waitNote);
  }
}

/**
 * A failed answer's body read as JSON, or why it is not JSON. Most commands call `response.json()` on what cliFetch
 * returns, and a gateway in front of a shedding backend answers 502 with an empty body or an HTML page: every such
 * command printed "Unexpected end of JSON input" (cast search and cast read on Dec 15) while one that went through
 * apiPost said the backend was not answering. A failed answer's json() now throws that same sentence.
 */
function withLegibleJson(response: Response, urlPath: string, read: boolean): Response {
  response.json = async () => {
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(nonJsonError(urlPath, response.status, text, { read }));
    }
  };
  return response;
}

/**
 * A route the deployment does not have answers with an HTML page, not JSON, so
 * a CLI newer than the server otherwise reports the page body as a parse
 * failure. Returns the message to print, or null when the status says nothing
 * about a missing route.
 */
export function missingRouteError(urlPath: string, status: number): string | null {
  return status === 404
    ? `this codecast server has no ${urlPath} route — it needs a newer deployment.`
    : null;
}

/**
 * What to print when the backend answered with something other than JSON. A
 * 5xx here is the gateway in front of the backend speaking (an empty body or
 * an HTML page), which used to print as a bare "API error (502):".
 */
export function nonJsonError(urlPath: string, status: number, text: string, opts: { read?: boolean } = {}): string {
  const missing = missingRouteError(urlPath, status);
  if (missing) return missing;
  if (status === 502 || status === 503) {
    return `The codecast backend is not answering (HTTP ${status} from its gateway): it did not take the request, so most likely nothing ${opts.read ? "was read" : "was saved"}. Retry in a minute; cast status shows the connection.`;
  }
  if (status === 504) {
    return opts.read
      ? "The codecast backend took too long to answer (HTTP 504). Retry in a minute."
      : "The codecast backend took too long to answer (HTTP 504). The change may still have landed: read it back before sending it again.";
  }
  const body = text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
  return `API error (${status})${body ? `: ${body}` : ", with an empty answer"}${status >= 500 ? ". Retry in a minute." : ""}`;
}

/** After this long without an answer, one line on stderr says the CLI is waiting on the backend. */
export const WAIT_NOTE_MS = 10_000;

/** Every call a session's agent makes to the codecast server says which session it is (shared/contracts/memoryCaller), so the server can apply the session's no-memory setting. Every route that reads it is under `/cli/`, so a call to any other path (the public MCP registry, a package index) carries no session, and a person's own shell, which has neither variable, and the daemon send nothing. */
function withCaller(url: string, init: RequestInit): RequestInit {
  let path = "";
  try { path = new URL(url).pathname; } catch { /* not an absolute url: nothing to name */ }
  if (!path.startsWith("/cli/")) return init;
  const named = callerHeaders({ session: sessionIdFromEnv(), conversation: process.env.CODECAST_CONVERSATION_ID });
  if (!Object.keys(named).length) return init;
  const headers = new Headers(init.headers);
  for (const [key, value] of Object.entries(named)) if (!headers.has(key)) headers.set(key, value);
  return { ...init, headers };
}

async function fetchWithRetries(
  url: string,
  rawInit: RequestInit,
  timeoutMs: number,
  retries: number,
  notifyRetry: (attempt: number, reason: string) => void,
): Promise<Response> {
  const init = withCaller(url, rawInit);
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      let response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      // A lost write race applied nothing: send it again, whatever the request.
      for (let conflict = 0; !response.ok && conflict < WRITE_CONFLICT_RETRIES && isWriteConflict(await response.clone().text().catch(() => "")); conflict++) {
        await response.body?.cancel().catch(() => {});
        notifyRetry(attempt, "write conflict");
        await delay(500 * 2 ** conflict);
        response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      }
      // Retry server-side faults (overloaded/contended backend), not 4xx.
      if (response.status >= 500 && attempt < retries) {
        await response.body?.cancel().catch(() => {});
        notifyRetry(attempt, `HTTP ${response.status}`);
        await delay(backoffMs(attempt));
        continue;
      }
      return response;
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        notifyRetry(attempt, isTimeoutError(err) ? "timed out" : "network error");
        await delay(backoffMs(attempt));
        continue;
      }
      // Surface a legible message instead of a raw AbortError stack trace.
      if (isTimeoutError(err)) {
        throw new Error(`The codecast backend timed out after ${timeoutMs}ms on ${new URL(url).pathname}; it may be overloaded. A read can be retried as is; a write may still have landed, so read it back before sending it again.`);
      }
      throw err;
    }
  }
  throw lastError;
}

/**
 * `cliFetch` for idempotent reads (search/feed/read/etc): same timeout plus one
 * automatic retry, so a single transient timeout or 5xx from a contended backend
 * doesn't surface as a command failure. Safe because reads have no side effects.
 */
export async function cliFetchRead(
  url: string,
  init: RequestInit,
  opts: CliFetchOptions = {},
): Promise<Response> {
  return cliFetch(url, init, { retries: 1, read: true, ...opts });
}

/**
 * POST /cli/search with graceful degradation: common tokens make the messages
 * full-text index blow its read budget server-side (the whole query dies — see
 * convex/conversations.ts fetchMessageSearchPool), which surfaces here as the
 * http route's catch-all {error: "Internal error"} or a transport failure. On
 * that class of failure, retry once in titles_only mode (conversation-table
 * indexes only, reliably cheap) so callers get title/summary hits instead of a
 * hard error. The fallback result carries titles_only from the server plus
 * content_search_error for display; auth/validation errors pass through.
 */
export async function cliSearchRequest(
  siteUrl: string,
  body: Record<string, unknown>,
): Promise<any> {
  const post = async (payload: Record<string, unknown>) => {
    const resp = await cliFetchRead(`${siteUrl}/cli/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return resp.json();
  };
  let result: any;
  let transportError: unknown;
  try {
    result = await post(body);
  } catch (err) {
    transportError = err;
  }
  const contentSearchDied = transportError !== undefined || result?.error === "Internal error";
  if (contentSearchDied && !body.titles_only) {
    const detail = transportError instanceof Error
      ? transportError.message
      : result?.details || result?.error;
    try {
      const fallback = await post({ ...body, titles_only: true });
      if (!fallback?.error) {
        return { ...fallback, content_search_error: detail };
      }
    } catch { /* fall through to the original failure */ }
  }
  if (transportError !== undefined) throw transportError;
  return result;
}
