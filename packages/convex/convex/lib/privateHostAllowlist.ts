// The operator's allowlist of private hosts for issue sync's outbound guard.
//
// A self-hosted tracker often sits on the same LAN or tailnet as a self-hosted
// codecast backend, which the guard (lib/outboundUrlGuard) refuses by default.
// The one way to let such a host through is a deployment environment variable:
//
//   ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS="kaneo.lan,10.20.0.0/16,fd12:3456::/32"
//
// Comma separated hostnames, IP addresses and CIDR ranges (IPv4 or IPv6).
// Unset, which is the default and what codecast.sh runs, nothing private is
// allowed. Nothing in the app reads or writes this: no user, team or connection
// setting can widen it, and this is the only module that reads the variable.
// Shared MCP servers have a list of their own (MCP_ALLOWED_PRIVATE_HOSTS), read
// here with the same rules and handed to the guard by lib/mcpHttpClient.
//
// What an entry allows, judged on every save and every request:
//   - a hostname: that name, case-insensitive and exact, without a lookup. An
//     internal name (kaneo.lan, a tailnet name) cannot be resolved by the public
//     resolvers the guard uses, so the name itself is the operator's word;
//   - an address or CIDR: a literal host inside it, and a name every one of
//     whose resolved addresses is inside some entry. A public name that
//     resolves to a private address is still refused unless its address or its
//     name is listed. A name that only looks internal (tracker.internal) is
//     judged by its resolved addresses the same way.
// A cloud's metadata addresses (isCloudMetadataAddress, IPv4-in-IPv6 forms
// included) are never allowed, however an entry covers them.
// The guard's other rules are not touched: https only, and a redirect is an
// error, an allowed host included.
//
// An entry that is not a hostname, an address or a CIDR is ignored, never
// guessed at, and named in a warning. So is a range broader than /8 (IPv4) or
// /16 (IPv6): /0 would switch the guard off, and so would two /1 halves. And so
// is anything that holds loopback or 0.0.0.0/8 (127.0.0.0/8, and those
// addresses carried in IPv6) and anything that overlaps ::/96 (`::`, `::1`, the
// IPv4-compatible forms): the backend's own machine is no tracker.
// A leaf module with no Convex imports.

import { IPV4_IN_IPV6, ipv4Parts, ipv6Groups, isCloudMetadataAddress } from "@codecast/shared/contracts/internalHost";
import { loopbackNameRefusal, ownHostRefusal } from "./guardedFetch";
import type { PrivateHostPolicy } from "./outboundUrlGuard";

export const ALLOWED_PRIVATE_HOSTS_ENV = "ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS";

/** The broadest range an operator may list. */
const MIN_V4_PREFIX = 8;
const MIN_V6_PREFIX = 16;

type Range = { family: 4 | 6; words: number[]; bits: number; prefix: number };

export interface AllowlistParse {
  /** The entries in force, normalized, in the order given. */
  entries: string[];
  /** Entries that were dropped: not a host, address or CIDR, or too broad. */
  ignored: string[];
  policy: PrivateHostPolicy;
}

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOSTNAME_RE = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`);
/** The bare numeric forms a URL parser folds into an address (2130706433, 0x7f.1): never a hostname. */
const NUMERIC_HOST_RE = /^(0x[0-9a-f]+|\d+)(\.(0x[0-9a-f]+|\d+))*$/i;

/** An address as comparable words: four octets or eight 16-bit groups. */
function wordsOf(address: string): { family: 4 | 6; words: number[] } | null {
  const v4 = ipv4Parts(address);
  if (v4) return { family: 4, words: v4 };
  const v6 = ipv6Groups(address);
  return v6 ? { family: 6, words: v6 } : null;
}

/** The comparable forms of one address: itself, and for an IPv4-mapped IPv6 address its IPv4 address too. */
function candidates(address: string): Array<{ family: 4 | 6; words: number[] }> {
  const own = wordsOf(address);
  if (!own) return [];
  if (own.family === 6 && own.words.slice(0, 5).every((g) => g === 0) && own.words[5] === 0xffff) {
    const g = own.words;
    return [own, { family: 4, words: [g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff] }];
  }
  return [own];
}

function inRange(range: Range, c: { family: 4 | 6; words: number[] }): boolean {
  if (c.family !== range.family) return false;
  let left = range.prefix;
  for (let i = 0; i < range.words.length && left > 0; i++) {
    const take = Math.min(left, range.bits);
    const shift = range.bits - take;
    if (c.words[i] >> shift !== range.words[i] >> shift) return false;
    left -= take;
  }
  return true;
}

const ZERO6 = [0, 0, 0, 0, 0, 0, 0, 0];

/**
 * An IPv6 range the floor alone does not catch. Anything that overlaps ::/96,
 * whatever its length, is refused: that holds `::`, `::1` and the IPv4-compatible
 * forms (`::7f00:1`), which on Linux reach the local host. A prefix that carries
 * an IPv4 address (mapped, NAT64, 6to4, the local-use NAT64 prefix and SIIT:
 * the list in internalHost) is held to the IPv4 floor on the part after it,
 * since such an address is an IPv4 address: `::ffff:0:0/96`, `64:ff9b::/96` or
 * `2002::/16` would let every IPv4 address back in, loopback included. A single
 * carried address (/128) is the operator naming one host, which is allowed as
 * it is for IPv4.
 */
function overlapsZeroBlock(words: number[], prefix: number): boolean {
  return inRange({ family: 6, words, bits: 16, prefix: Math.min(prefix, 96) }, { family: 6, words: ZERO6 });
}

function v6RangeTooBroad(words: number[], prefix: number): boolean {
  const range = (p: number): Range => ({ family: 6, words, bits: 16, prefix: p });
  const point = (w: readonly number[]) => ({ family: 6 as const, words: [...w] });
  if (overlapsZeroBlock(words, prefix)) return true;
  for (const carrier of IPV4_IN_IPV6) {
    // Inside (or equal to) a carrier prefix, the part from the IPv4 address on is an IPv4 prefix; a broader range holds all of it.
    if (inRange(range(Math.min(prefix, carrier.prefix)), point(carrier.words))) return prefix - carrier.v4Group * 16 < MIN_V4_PREFIX;
  }
  return false;
}

/**
 * Whether a range holds loopback or the "this network" block: IPv4 127.0.0.0/8
 * and 0.0.0.0/8, and the same IPv4 addresses carried in IPv6. (IPv6 loopback
 * and `::` sit in ::/96, which v6RangeTooBroad refuses.) A tracker is never on
 * the backend's own machine, and listing it would let a URL reach the services
 * beside the backend.
 */
function reachesLoopback(range: Range): boolean {
  const v4Hits = (words: number[], prefix: number) =>
    [[127, 0, 0, 0], [0, 0, 0, 0]].some((base) => inRange({ family: 4, words, bits: 8, prefix: Math.max(0, Math.min(prefix, 8)) }, { family: 4, words: base }));
  if (range.family === 4) return v4Hits(range.words, range.prefix);
  for (const carrier of IPV4_IN_IPV6) {
    if (range.prefix < carrier.prefix || !inRange({ ...range, prefix: carrier.prefix }, { family: 6, words: [...carrier.words] })) continue;
    const i = carrier.v4Group;
    const v4 = [range.words[i] >> 8, range.words[i] & 0xff, range.words[i + 1] >> 8, range.words[i + 1] & 0xff];
    if (v4Hits(v4, range.prefix - i * 16)) return true;
  }
  return false;
}

/**
 * Whether one address reaches the backend's own machine: loopback, `::`,
 * 0.0.0.0/8, ::/96 and those addresses carried in IPv6. It is the allowlist
 * floor's own test applied to a single address, so what the floor refuses to
 * list and what a listed name's DNS answer may not be cannot drift apart.
 */
export function reachesOwnMachine(address: string): boolean {
  const literal = wordsOf(address.replace(/^\[|\]$/g, ""));
  if (!literal) return false;
  const bits = literal.family === 4 ? 8 : 16;
  const range: Range = { family: literal.family, words: literal.words, bits, prefix: literal.words.length * bits };
  return (literal.family === 6 && overlapsZeroBlock(literal.words, range.prefix)) || reachesLoopback(range);
}

function parseEntry(entry: string): { range: Range } | { name: string } | null {
  if (entry.includes("%")) return null;
  const slash = entry.indexOf("/");
  if (slash !== -1) {
    const prefixText = entry.slice(slash + 1);
    if (!/^\d{1,3}$/.test(prefixText)) return null;
    const address = wordsOf(entry.slice(0, slash).replace(/^\[|\]$/g, ""));
    if (!address) return null;
    const bits = address.family === 4 ? 8 : 16;
    const prefix = Number(prefixText);
    // A range broader than /8 (IPv4) or /16 (IPv6) is refused: /0 is every
    // address, and 0.0.0.0/1 plus 128.0.0.0/1 add up to the same. /8 still lets
    // 10.0.0.0/8 in, and a unique-local network is listed by its own /48 or the like.
    const floor = address.family === 4 ? MIN_V4_PREFIX : MIN_V6_PREFIX;
    if (prefix < floor || prefix > address.words.length * bits) return null;
    if (address.family === 6 && v6RangeTooBroad(address.words, prefix)) return null;
    const range: Range = { family: address.family, words: address.words, bits, prefix };
    return reachesLoopback(range) ? null : { range };
  }
  const literal = wordsOf(entry.replace(/^\[|\]$/g, ""));
  if (literal) {
    const bits = literal.family === 4 ? 8 : 16;
    const range: Range = { family: literal.family, words: literal.words, bits, prefix: literal.words.length * bits };
    if (literal.family === 6 && v6RangeTooBroad(literal.words, range.prefix)) return null;
    return reachesLoopback(range) ? null : { range };
  }
  if (entry.length > 253 || NUMERIC_HOST_RE.test(entry) || !HOSTNAME_RE.test(entry)) return null;
  // The machine's own name and codecast's own hosts are no tracker: the first
  // is the backend's own loopback, the second the deployment itself. An
  // internal-looking name is never resolved, so only the name can stop them.
  if (loopbackNameRefusal(entry) || ownHostRefusal(entry)) return null;
  return { name: entry };
}

/** The allowlist a raw variable value describes. Pure. */
export function parseAllowedPrivateHosts(raw: string | undefined): AllowlistParse {
  const entries: string[] = [];
  const ignored: string[] = [];
  const names = new Set<string>();
  const ranges: Range[] = [];
  for (const part of (raw ?? "").split(",")) {
    const text = part.trim();
    if (!text) continue;
    const entry = text.toLowerCase().replace(/\.$/, "");
    if (entries.includes(entry)) continue;
    const parsed = parseEntry(entry);
    if (!parsed) {
      ignored.push(text);
      continue;
    }
    entries.push(entry);
    if ("name" in parsed) names.add(parsed.name);
    else ranges.push(parsed.range);
  }
  const hostOf = (host: string) => host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const inAnyRange = (address: string) => candidates(address).some((c) => ranges.some((r) => inRange(r, c)));
  const policy: PrivateHostPolicy = {
    admitsResolved: ranges.length > 0,
    allows(host, address) {
      const name = hostOf(host);
      // A cloud's metadata address is never allowed, in any form and however it
      // is listed: it answers with credentials for the machine itself.
      if (isCloudMetadataAddress(address ?? name)) return false;
      if (names.has(name)) return true;
      return inAnyRange(address ?? name);
    },
  };
  return { entries, ignored, policy };
}

/** The variable shared MCP servers read: the same entries and rules as issue sync's, listed separately, so admitting a tracker never admits an MCP server and the other way round. */
export const MCP_ALLOWED_PRIVATE_HOSTS_ENV = "MCP_ALLOWED_PRIVATE_HOSTS";

type AllowlistSource = { env: string; label: string; noun: string };
const ISSUE_SYNC_SOURCE: AllowlistSource = { env: ALLOWED_PRIVATE_HOSTS_ENV, label: "issue sync", noun: "self-hosted trackers" };
const MCP_SOURCE: AllowlistSource = { env: MCP_ALLOWED_PRIVATE_HOSTS_ENV, label: "mcp servers", noun: "shared MCP servers" };

const current = new Map<string, { raw: string; policy: PrivateHostPolicy }>();

function policyFrom(source: AllowlistSource): PrivateHostPolicy {
  const raw = process.env[source.env] ?? "";
  const seen = current.get(source.env);
  if (seen?.raw === raw) return seen.policy;
  const parsed = parseAllowedPrivateHosts(raw);
  current.set(source.env, { raw, policy: parsed.policy });
  if (parsed.entries.length > 0) {
    console.warn(`[${source.label}] ${source.env} is set: private hosts and ranges are allowed for ${source.noun}: ${parsed.entries.join(", ")}`);
  }
  if (parsed.ignored.length > 0) {
    console.warn(`[${source.label}] ${source.env}: ignored entries (not a hostname, address or CIDR, broader than /8 for IPv4 or /16 for IPv6, loopback or 0.0.0.0/8, overlapping ::/96, or localhost or one of codecast's own hosts): ${parsed.ignored.join(", ")}`);
  }
  return parsed.policy;
}

/**
 * The policy in force: the variable as the environment holds it now. Parsed
 * again when the value changes, and logged when it first becomes visible to
 * this process, so an operator reading the logs can see the refusal has been
 * narrowed and by what. Convex has no startup hook, so the first read in an
 * isolate (the first save or request that reaches the guard) is the closest
 * honest moment.
 */
export function operatorPrivateHostPolicy(): PrivateHostPolicy {
  return policyFrom(ISSUE_SYNC_SOURCE);
}

/** The same, for shared MCP servers (MCP_ALLOWED_PRIVATE_HOSTS). Handed to the guard by lib/mcpHttpClient, the one caller. */
export function mcpPrivateHostPolicy(): PrivateHostPolicy {
  return policyFrom(MCP_SOURCE);
}
