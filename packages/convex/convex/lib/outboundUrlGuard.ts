// The outbound guard for an address a person typed: the base URL of a
// self-hosted tracker. Our backend makes the request, from inside codecast's
// network, so before any request leaves the URL must be plain https and its
// host, and every address its name resolves to, must be public (not loopback,
// private, link-local, CGNAT, unique-local, IPv4-mapped IPv6 of any of those,
// nor one of our own hosts). The same check runs when a connection is saved
// and again on every request, since DNS can change in between. A redirect is an
// error and is never followed, so a credential cannot be carried to a host
// nobody named.
//
// The address classification is shared with every other server fetch
// (@codecast/shared/contracts/internalHost, lib/guardedFetch); this module adds
// what an issue tracker connection needs on top: https only, one error type
// whose messages carry no URL path, query, header or credential, and one seam
// (PrivateHostPolicy) through which a deployment could later admit named
// private hosts. No policy ships: by default nothing private is allowed.
//
// A leaf module with no Convex imports.

import { dohResolver, internalHostRefusal, type FetchLike, type Resolver } from "./guardedFetch";
import { internalAddressRefusal, isIpLiteral } from "@codecast/shared/contracts/internalHost";

/** A base URL longer than this is a paste accident, not an address. */
const MAX_BASE_URL_CHARS = 512;
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * The one place a deployment could admit a private host. Asked only about a
 * host or an address the checks above already refused: `address` is the
 * resolved address under judgement, absent for a host named by a literal.
 * Return true to let it through.
 */
export interface PrivateHostPolicy {
  allows(host: string, address?: string): boolean;
}

/** The default: nothing private is reachable. */
export const DENY_PRIVATE_HOSTS: PrivateHostPolicy = { allows: () => false };

/** A request this guard refused or could not make. Its message is safe to store and show: it names a host at most. */
export class OutboundUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutboundUrlError";
  }
}

export interface OutboundGuardOptions {
  /** Tests pass a fake; the default resolves over DNS-over-HTTPS. */
  resolve?: Resolver;
  policy?: PrivateHostPolicy;
}

export interface GuardedRequestOptions extends OutboundGuardOptions {
  /** Tests pass a fake. */
  fetch?: FetchLike;
}

/** An https base URL as typed, normalized to origin and path without a trailing slash, or why it is not one. Pure: no lookup. */
export function normalizeOutboundBaseUrl(raw: string): { ok: true; url: string } | { ok: false; reason: string } {
  const text = raw.trim();
  if (!text) return { ok: false, reason: "The base URL is empty" };
  if (text.length > MAX_BASE_URL_CHARS) return { ok: false, reason: "The base URL is too long" };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, reason: "The base URL is not a URL" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "The base URL must start with https://" };
  if (url.username || url.password) return { ok: false, reason: "The base URL must not carry a user name or password" };
  if (url.search || url.hash) return { ok: false, reason: "The base URL must not carry a query or fragment" };
  return { ok: true, url: `${url.origin}${url.pathname}`.replace(/\/+$/, "") };
}

function hostOf(url: URL): string {
  return url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

/**
 * Why a request to this URL may not be made from our servers, or null when it
 * may. Judges the scheme, the literal host and, for a name, every address it
 * resolves to. A name no resolver answered for is refused, not tried blind.
 */
export async function outboundUrlRefusal(raw: string, opts: OutboundGuardOptions = {}): Promise<string | null> {
  const policy = opts.policy ?? DENY_PRIVATE_HOSTS;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "not a URL";
  }
  if (url.protocol !== "https:") return "only https is allowed";
  const host = hostOf(url);

  const literal = internalHostRefusal(url.href);
  if (literal && !policy.allows(host)) return literal;
  if (isIpLiteral(host)) return null;

  const resolve = opts.resolve ?? dohResolver();
  const addrs = await resolve(host);
  if (addrs === null) return `${host} could not be resolved`;
  if (!addrs.length) return `${host} does not resolve`;
  for (const addr of addrs) {
    const refused = internalAddressRefusal(addr);
    if (refused && !policy.allows(host, addr)) return `${host} resolves to ${refused}`;
  }
  return null;
}

/**
 * fetch() for an address a person typed. Checks the URL against
 * outboundUrlRefusal on every call, sends the request with redirects off, and
 * throws OutboundUrlError for a refused URL, a redirect answer or a network
 * failure. Any other answer, errors included, is handed back as it is.
 */
export async function guardedRequest(raw: string, init: RequestInit = {}, opts: GuardedRequestOptions = {}): Promise<Response> {
  const doFetch = opts.fetch ?? fetch;
  const refused = await outboundUrlRefusal(raw, { resolve: opts.resolve ?? dohResolver(doFetch), policy: opts.policy });
  if (refused) throw new OutboundUrlError(`not reachable from codecast's servers: ${refused}`);
  const host = hostOf(new URL(raw));
  let res: Response;
  try {
    res = await doFetch(raw, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...init, redirect: "manual" });
  } catch {
    throw new OutboundUrlError(`could not reach ${host}`);
  }
  if ((res.status >= 300 && res.status < 400 && res.status !== 304) || res.type === "opaqueredirect") {
    await res.body?.cancel().catch(() => {});
    throw new OutboundUrlError(`${host} answered with a redirect (${res.status}), which is not followed`);
  }
  return res;
}
