// The outbound guard for an address a person typed: the base URL of a
// self-hosted tracker. Our backend makes the request, from inside codecast's
// network, so before any request leaves the URL must be plain https and its
// host, and every address a public resolver (DNS over HTTPS) returns for it,
// must be public (not loopback, private, link-local, CGNAT, unique-local,
// IPv4-mapped IPv6 of any of those, nor one of our own hosts). The same check
// runs when a connection is saved and again before every request, since DNS can
// change in between. A redirect is an error and is never followed, so a
// credential cannot be carried to a host nobody named.
//
// What this cannot do: pin the address it checked. Convex fetch cannot connect
// to a chosen IP and keep the name for TLS, so the runtime resolves the name
// again when it sends. A name that answers publicly over DoH and privately for
// the backend (a TTL 0 rebinding name, or split-horizon DNS) can pass this
// check and still reach a private address. An egress firewall that blocks
// RFC 1918, CGNAT and link-local ranges from the backend closes that gap for a
// self-hosted install (docs/SELF-HOSTING.md); this module does not claim to.
//
// By default nothing private is reachable. The one exception is the operator's
// own: a deployment environment variable (lib/privateHostAllowlist), reached
// from here and from nowhere else in the app, so no caller can forget it and no
// setting can widen it. https only and the no redirect rule hold for an
// allowed host too.
//
// The address classification is shared with every other server fetch
// (@codecast/shared/contracts/internalHost, lib/guardedFetch); this module adds
// what an issue tracker connection needs on top: https only, one error type
// whose messages carry no URL path, query, header or credential, and one seam
// (PrivateHostPolicy) through which a deployment admits named private hosts.
//
// Codecast's own hosts are refused by name. A listed range that holds the
// backend's own address therefore admits any name that points at it: list the
// narrowest range the tracker needs, never a block that includes the backend.
//
// A leaf module with no Convex imports.

import { dohResolver, internalHostRefusal, loopbackNameRefusal, ownHostRefusal, type FetchLike, type Resolver } from "./guardedFetch";
import { internalAddressRefusal, internalNameRefusal, isCloudMetadataAddress, isIpLiteral } from "@codecast/shared/contracts/internalHost";
import { operatorPrivateHostPolicy, reachesOwnMachine } from "./privateHostAllowlist";

/** A base URL longer than this is a paste accident, not an address. */
const MAX_BASE_URL_CHARS = 512;
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * The one place a deployment admits a private host. Asked about the host
 * first (a name, or a literal address), and then about each resolved address
 * the checks refused, with `address` set. Return true to let it through.
 */
export interface PrivateHostPolicy {
  allows(host: string, address?: string): boolean;
  /**
   * Whether the policy can admit a name by the address it resolves to (it lists
   * an address or a range). False means only the names it lists get through, so
   * an internal-looking name that is not listed is refused by name, with no
   * lookup: a user's typed `jira.corp` is not sent to a public resolver to learn
   * what the answer could never change. Unset counts as true.
   */
  admitsResolved?: boolean;
}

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
 * may. Judges the scheme, the literal host and, for a name, every address the
 * public resolver returns for it (not necessarily the address the runtime then
 * connects to, see the top of this file). A name no resolver answered for is
 * refused, not tried blind.
 */
export async function outboundUrlRefusal(raw: string, opts: OutboundGuardOptions = {}): Promise<string | null> {
  const policy = opts.policy ?? operatorPrivateHostPolicy();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "not a URL";
  }
  if (url.protocol !== "https:") return "only https is allowed";
  const host = hostOf(url);
  // One trailing dot is the same name. An empty label left after it (`a..b`, a
  // second trailing dot) is no name the checks below can judge, whatever is listed.
  if (!isIpLiteral(host) && host.split(".").some((label) => label === "")) return `${host} is not a valid host name`;

  // The machine's own loopback names are refused by name before any lookup and
  // whatever is listed: the runtime resolves them locally, so what public DNS
  // says about them proves nothing, and the name has no business going to it.
  const loopback = loopbackNameRefusal(host);
  if (loopback) return loopback;

  // A listed name or a literal inside a listed range is the operator's word. An
  // internal name cannot be resolved by the public resolvers used below anyway,
  // so a listed name is not required to resolve. A listed name that could have a
  // public record is asked about anyway: if a resolver answers with a cloud
  // credential endpoint it is refused, since a listing names a tracker and not
  // the machine's own metadata service. A listed name that looks internal
  // (`kaneo.lan`, a single label) is never sent to a public resolver: those can
  // never answer for it, and the name is the operator's private business.
  if (policy.allows(host)) {
    if (isIpLiteral(host) || internalNameRefusal(host) !== null) return null;
    const answers = await (opts.resolve ?? dohResolver())(host).catch(() => null);
    if (answers?.some(isCloudMetadataAddress)) return `${host} resolves to a cloud metadata or link-local address`;
    // Nor may it point at the backend's own machine: the same test that keeps
    // loopback and `::` out of the list keeps them out of a listed name's answer.
    return answers?.some(reachesOwnMachine) ? `${host} resolves to the backend's own machine` : null;
  }
  const literal = internalHostRefusal(url.href);
  // A name that only LOOKS internal (`tracker.internal`, a single label) is not
  // refused on its looks alone once the operator lists an address or a range:
  // the decision then rests on what it resolves to, below. With none listed
  // (`admitsResolved` false) it is refused here as before. An address, a
  // numeric form or codecast's own host is refused here, whatever it resolves to.
  const looksInternal =
    !!literal && !isIpLiteral(host) && internalNameRefusal(host) !== null && ownHostRefusal(host) === null && policy.admitsResolved !== false;
  if (literal && !looksInternal) return literal;
  if (isIpLiteral(host)) return null;

  const resolve = opts.resolve ?? dohResolver();
  const addrs = await resolve(host);
  if (addrs === null) return `${host} could not be resolved`;
  if (!addrs.length) return `${host} does not resolve`;
  for (const addr of addrs) {
    const refused = internalAddressRefusal(addr);
    // Such a name needs every address it resolves to listed, a public one included:
    // a public answer for an internal-looking name is not what an operator listed.
    if (looksInternal && !policy.allows(host, addr)) return refused ? `${host} resolves to ${refused}` : literal;
    if (refused && !policy.allows(host, addr)) return `${host} resolves to ${refused}`;
  }
  return null;
}

/**
 * A refusal as a request may report it. DNS can change after an address is
 * saved, and the message of a request that then fails reaches `last_error`,
 * which the whole team reads: it must not tell them which address the name
 * now resolves to. The save-time check keeps the address, since the admin who
 * typed the URL is the one reading it.
 */
function withoutResolvedAddress(refusal: string): string {
  return refusal
    .replace(/ resolves to \S+ is a private address/, " resolves to a private address")
    .replace(/ resolves to \S+ is not an address/, " resolves to something that is not an address");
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
  if (refused) throw new OutboundUrlError(`not reachable from codecast's servers: ${withoutResolvedAddress(refused)}`);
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
