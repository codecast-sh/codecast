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
//
// What an entry allows, judged on every save and every request:
//   - a hostname: that name, case-insensitive and exact, without a lookup. An
//     internal name (kaneo.lan, a tailnet name) cannot be resolved by the public
//     resolvers the guard uses, so the name itself is the operator's word;
//   - an address or CIDR: a literal host inside it, and a name every one of
//     whose resolved addresses is inside some entry. A public name that
//     resolves to a private address is still refused unless its address or its
//     name is listed.
// The guard's other rules are not touched: https only, and a redirect is an
// error, an allowed host included.
//
// An entry that is not a hostname, an address or a CIDR is ignored, never
// guessed at, and named in a warning. So is a /0 range, which would switch the
// guard off. A leaf module with no Convex imports.

import { ipv4Parts, ipv6Groups } from "@codecast/shared/contracts/internalHost";
import type { PrivateHostPolicy } from "./outboundUrlGuard";

export const ALLOWED_PRIVATE_HOSTS_ENV = "ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS";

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
    // /0 is every address: the guard switched off, which this variable is not for.
    if (prefix < 1 || prefix > address.words.length * bits) return null;
    return { range: { family: address.family, words: address.words, bits, prefix } };
  }
  const literal = wordsOf(entry.replace(/^\[|\]$/g, ""));
  if (literal) {
    const bits = literal.family === 4 ? 8 : 16;
    return { range: { family: literal.family, words: literal.words, bits, prefix: literal.words.length * bits } };
  }
  if (entry.length > 253 || NUMERIC_HOST_RE.test(entry) || !HOSTNAME_RE.test(entry)) return null;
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
    allows(host, address) {
      const name = hostOf(host);
      if (names.has(name)) return true;
      return inAnyRange(address ?? name);
    },
  };
  return { entries, ignored, policy };
}

let current: { raw: string; policy: PrivateHostPolicy } | null = null;

/**
 * The policy in force: the variable as the environment holds it now. Parsed
 * again when the value changes, and logged when it first becomes visible to
 * this process, so an operator reading the logs can see the refusal has been
 * narrowed and by what. Convex has no startup hook, so the first read in an
 * isolate (the first save or request that reaches the guard) is the closest
 * honest moment.
 */
export function operatorPrivateHostPolicy(): PrivateHostPolicy {
  const raw = process.env[ALLOWED_PRIVATE_HOSTS_ENV] ?? "";
  if (current?.raw === raw) return current.policy;
  const parsed = parseAllowedPrivateHosts(raw);
  current = { raw, policy: parsed.policy };
  if (parsed.entries.length > 0) {
    console.warn(`[issue sync] ${ALLOWED_PRIVATE_HOSTS_ENV} is set: private hosts and ranges are allowed for self-hosted trackers: ${parsed.entries.join(", ")}`);
  }
  if (parsed.ignored.length > 0) {
    console.warn(`[issue sync] ${ALLOWED_PRIVATE_HOSTS_ENV}: ignored entries (not a hostname, address or CIDR, or too broad): ${parsed.ignored.join(", ")}`);
  }
  return parsed.policy;
}
