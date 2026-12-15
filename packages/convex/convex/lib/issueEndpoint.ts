// A connection's own endpoint: an optional base URL and optional extra request
// headers for a self-hosted tracker (docs/architecture/issue-sync.md S11).
//
// Both are secrets by treatment. A base URL is an address our servers will
// call, and a header is often a credential (a proxy's access key), so the pair
// is stored encrypted as one blob, never returned to a client after saving, and
// scrubbed out of every error message and log line that could carry it.
//
// This module is pure: validate what a person typed, shape the stored form,
// scrub text, and make one request under the outbound guard. Encryption and the
// row it lives on are tokenConnectors.ts's. A leaf module with no Convex
// imports.

import { dohResolver, type FetchLike, type Resolver } from "./guardedFetch";
import { OutboundUrlError, guardedRequest, normalizeOutboundBaseUrl, type PrivateHostPolicy } from "./outboundUrlGuard";

/** What a connection may carry beside its credential. Both parts are optional. */
export type ConnectionEndpoint = {
  base_url?: string;
  headers?: Record<string, string>;
};

export type EndpointInput = { base_url?: string; headers?: Record<string, string> };

const MAX_HEADERS = 20;
const MAX_HEADER_NAME_CHARS = 64;
const MAX_HEADER_VALUE_CHARS = 2048;
/** A secret shorter than this is not scrubbed from text: a lone digit would eat every message it appears in. */
const MIN_SCRUB_CHARS = 3;
/** A header value shorter than this is not scrubbed: "key" would turn "the keys" into "the [redacted]s". */
const MIN_SCRUB_HEADER_CHARS = 8;

/** Headers codecast or the transport set. A custom one of these would break the call or change who it is made as. */
const RESERVED_HEADERS = new Set([
  "host", "authorization", "content-type", "content-length", "accept", "connection", "keep-alive",
  "transfer-encoding", "te", "trailer", "upgrade", "expect",
]);

const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const HEADER_VALUE_RE = /^[\x20-\x7e]+$/;

/** Why a header set is not usable, or null. Never repeats a value. */
function headersProblem(headers: Record<string, unknown>): string | null {
  const names = Object.keys(headers);
  if (names.length > MAX_HEADERS) return `At most ${MAX_HEADERS} headers`;
  const seen = new Set<string>();
  for (const name of names) {
    if (!name || name.length > MAX_HEADER_NAME_CHARS || !HEADER_NAME_RE.test(name)) return `"${name.slice(0, 40)}" is not a valid header name`;
    const lower = name.toLowerCase();
    if (RESERVED_HEADERS.has(lower) || lower.startsWith("proxy-")) return `${name} is set by codecast and cannot be overridden`;
    if (seen.has(lower)) return `${name} is given twice`;
    seen.add(lower);
    const value = headers[name];
    if (typeof value !== "string") return `${name} needs a text value`;
    const trimmed = value.trim();
    if (!trimmed) return `${name} has no value`;
    if (trimmed.length > MAX_HEADER_VALUE_CHARS) return `The value of ${name} is too long`;
    if (!HEADER_VALUE_RE.test(trimmed)) return `The value of ${name} must be one line of plain ASCII`;
  }
  return null;
}

/**
 * What a person typed, checked and normalized: the base URL as an https origin
 * and path, header values trimmed. `endpoint: null` means nothing was typed,
 * so the connection keeps its provider's default endpoint. Pure: whether the
 * host is reachable is outboundUrlRefusal's, asked separately because it needs
 * a lookup.
 */
export function parseEndpointInput(input: EndpointInput): { ok: true; endpoint: ConnectionEndpoint | null } | { ok: false; error: string } {
  const endpoint: ConnectionEndpoint = {};
  if (input.base_url?.trim()) {
    const base = normalizeOutboundBaseUrl(input.base_url);
    if (!base.ok) return { ok: false, error: base.reason };
    endpoint.base_url = base.url;
  }
  const headers = input.headers ?? {};
  if (Object.keys(headers).length > 0) {
    // Extra headers belong to the tracker at the base URL. Without one the call
    // goes to the provider's own host, which would be sent a header meant for
    // a different server (an access-gateway secret, say).
    if (!endpoint.base_url) return { ok: false, error: "Custom headers need a base URL: they are sent to that address only" };
    const problem = headersProblem(headers);
    if (problem) return { ok: false, error: problem };
    endpoint.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, v.trim()]));
  }
  return { ok: true, endpoint: endpoint.base_url || endpoint.headers ? endpoint : null };
}

/** The plaintext that gets encrypted. */
export function serializeEndpoint(endpoint: ConnectionEndpoint): string {
  return JSON.stringify(endpoint);
}

/** A stored endpoint read back, or null when it is not one. A damaged blob is no endpoint, never half of one. */
export function parseStoredEndpoint(raw: string): ConnectionEndpoint | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const { base_url, headers } = data as { base_url?: unknown; headers?: unknown };
  if (base_url !== undefined && typeof base_url !== "string") return null;
  if (headers !== undefined && (!headers || typeof headers !== "object" || Array.isArray(headers))) return null;
  const parsed = parseEndpointInput({ base_url: base_url as string | undefined, headers: headers as Record<string, string> | undefined });
  return parsed.ok ? parsed.endpoint : null;
}

/**
 * A secret as a server may echo it back: as it is, inside a JSON string (quotes,
 * backslashes and escapes, and the `\/` some servers write for a slash), and in a
 * URL (percent-encoded). A needle that is only the plain value lets the
 * encoded one through whole.
 */
function secretForms(secret: string): string[] {
  const json = JSON.stringify(secret).slice(1, -1);
  return [...new Set([secret, json, json.replace(/\//g, "\\/"), secret.replace(/\//g, "\\/"), encodeURIComponent(secret), encodeURI(secret)])];
}

/**
 * `text` with the endpoint's address and every header value, plus any extra
 * secret (the token), taken out. For every message that can reach a log, a
 * stored `last_error` or a client: a server may echo a request back in its
 * error body, and a library may put the URL in its own message.
 */
export function scrubEndpoint(text: string, endpoint: ConnectionEndpoint | undefined, secrets: readonly string[] = []): string {
  const addresses: string[] = [];
  if (endpoint?.base_url) {
    addresses.push(endpoint.base_url);
    try {
      const url = new URL(endpoint.base_url);
      addresses.push(url.origin, url.host, url.hostname);
    } catch {
      // Stored endpoints are validated; nothing more to add.
    }
  }
  // Every occurrence of every needle becomes a span, and spans that overlap or
  // touch merge into one, so a header value that holds the host
  // ("abc.tracker.example.com-secret") or two secrets that overlap
  // ("tokABC", "ABCtok") leave no half behind. A merged span reads
  // [redacted] when any secret is in it, [endpoint] when only an address is.
  // Addresses match whatever their case (a host name is case-blind); secrets
  // and header values match exactly. A header value under MIN_SCRUB_HEADER_CHARS
  // is still sent, just not scrubbed, so a short one cannot eat ordinary words.
  const needles: Array<{ text: string; secret: boolean }> = [];
  for (const n of addresses) if (n.length >= MIN_SCRUB_CHARS) needles.push({ text: n, secret: false });
  for (const n of Object.values(endpoint?.headers ?? {})) if (n.length >= MIN_SCRUB_HEADER_CHARS) for (const form of secretForms(n)) needles.push({ text: form, secret: true });
  for (const n of secrets) if (n.length >= MIN_SCRUB_CHARS) for (const form of secretForms(n)) needles.push({ text: form, secret: true });
  const spans: Array<{ start: number; end: number; secret: boolean }> = [];
  for (const { text: needle, secret } of needles) {
    const re = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), secret ? "g" : "gi");
    for (let m = re.exec(text); m; m = re.exec(text)) spans.push({ start: m.index, end: m.index + m[0].length, secret });
  }
  if (spans.length === 0) return text;
  spans.sort((x, y) => x.start - y.start || y.end - x.end);
  const merged = [{ ...spans[0] }];
  for (const span of spans.slice(1)) {
    const last = merged[merged.length - 1];
    if (span.start <= last.end) {
      last.end = Math.max(last.end, span.end);
      last.secret = last.secret || span.secret;
    } else {
      merged.push({ ...span });
    }
  }
  let out = "";
  let at = 0;
  for (const span of merged) {
    out += text.slice(at, span.start) + (span.secret ? "[redacted]" : "[endpoint]");
    at = span.end;
  }
  return out + text.slice(at);
}

/**
 * Run a provider call and let nothing it throws carry the credential out: an
 * error whose message holds the token (or the endpoint's address or header
 * values) is rethrown scrubbed, any other error as it was. For the calls whose
 * errors reach a client, a log or a stored `last_error` outside issueSync's own
 * handlers, such as the candidates listing.
 */
export async function scrubbingErrors<T>(endpoint: ConnectionEndpoint | undefined, secrets: readonly string[], run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const message = scrubEndpoint(raw, endpoint, secrets);
    if (message !== raw) throw new Error(message);
    throw error;
  }
}

export interface EndpointRequest {
  /** The provider's own base, used when the connection has no custom one. No trailing slash. */
  defaultBase: string;
  endpoint: ConnectionEndpoint | undefined;
  /** Starts with one slash; may carry a query. */
  path: string;
  init: RequestInit;
  fetch?: FetchLike;
  resolve?: Resolver;
  policy?: PrivateHostPolicy;
  /** Further secrets to keep out of an error, normally the token. */
  secrets?: readonly string[];
}

const PATH_RE = /^\/(?!\/)[\x21-\x7e]*$/;

/**
 * One request to a connection's provider.
 *
 * With a custom base URL the call goes through the outbound guard (checked
 * again on every request, redirects refused), and a failure's message is
 * scrubbed of the address and the headers. Without one it is a plain fetch of
 * the provider's own endpoint, exactly as before this existed: the extra
 * headers, if any, ride along, and nothing about the call changes.
 *
 * The provider's own headers win over custom ones of the same name.
 */
export async function endpointRequest(req: EndpointRequest): Promise<Response> {
  const { endpoint } = req;
  if (!PATH_RE.test(req.path) || /(^|\/)\.\.(\/|\?|$)/.test(req.path)) throw new OutboundUrlError("The request path is not valid");
  // A Headers instance has no own enumerable keys and an array is a list of
  // pairs: normalize both, so the provider's headers are never dropped. A plain
  // object is kept as it is, with its own spelling.
  const rawHeaders = req.init.headers;
  let own: Record<string, string> = {};
  if (rawHeaders instanceof Headers || Array.isArray(rawHeaders)) {
    new Headers(rawHeaders).forEach((value, name) => {
      own[name] = value;
    });
  } else if (rawHeaders) {
    own = rawHeaders as Record<string, string>;
  }
  const ownNames = new Set(Object.keys(own).map((n) => n.toLowerCase()));
  // Custom headers belong to the tracker at the custom base URL. Without one the
  // call goes to the provider's own host, which must never be sent them (parsing
  // refuses that shape; this holds if one reaches the sender anyway).
  const extra = endpoint?.base_url ? Object.entries(endpoint.headers ?? {}).filter(([name]) => !ownNames.has(name.toLowerCase())) : [];
  const init: RequestInit = extra.length > 0 ? { ...req.init, headers: { ...Object.fromEntries(extra), ...own } } : req.init;
  const doFetch = req.fetch ?? fetch;

  if (!endpoint?.base_url) return await doFetch(`${req.defaultBase}${req.path}`, init);
  try {
    return await guardedRequest(`${endpoint.base_url}${req.path}`, init, {
      fetch: doFetch,
      resolve: req.resolve ?? dohResolver(doFetch),
      policy: req.policy,
    });
  } catch (error) {
    if (error instanceof OutboundUrlError) throw new OutboundUrlError(scrubEndpoint(error.message, endpoint, req.secrets));
    throw error;
  }
}
