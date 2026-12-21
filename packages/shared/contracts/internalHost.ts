// Hosts and addresses inside a network rather than on the public internet:
// loopback, private, link-local (cloud metadata), CGNAT, unique-local,
// multicast and reserved ranges, and names only an internal resolver answers
// (single-label docker service names, .internal, .local, ...). Every fetch our
// servers make to a URL someone else chose asks these questions, so a URL can
// never turn the backend into a proxy into its own network. A leaf module.

export function ipv4Parts(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) ? parts : null;
}

function internalIpv4([a, b, c]: number[]): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 || // multicast and reserved, broadcast included
    (a === 100 && b >= 64 && b <= 127) || // CGNAT (and Alibaba's metadata at 100.100.100.200)
    (a === 169 && b === 254) || // link-local, cloud metadata at 169.254.169.254
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF assignments (Oracle metadata at 192.0.0.192), documentation
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
}

/** The eight 16-bit groups of an IPv6 address (brackets and a zone allowed), or null. */
export function ipv6Groups(raw: string): number[] | null {
  let h = raw.toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (!h.includes(":") || !/^[0-9a-f:.]+$/.test(h)) return null;
  // A dotted IPv4 tail becomes two groups.
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(h);
  if (tail) {
    const p = ipv4Parts(tail[1]);
    if (!p) return null;
    h = h.slice(0, -tail[1].length) + `${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`;
  }
  const halves = h.split("::");
  if (halves.length > 2) return null;
  const part = (s: string) => (s ? s.split(":") : []);
  const head = part(halves[0]);
  const rest = halves.length === 2 ? part(halves[1]) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const groups = [...head, ...Array(Math.max(fill, 0)).fill("0"), ...rest];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

/**
 * The IPv6 prefixes that carry an IPv4 address. `words` is the prefix as eight
 * groups, `prefix` its length in bits, `v4Group` the group where the four IPv4
 * bytes start (so the IPv4 address begins at bit v4Group * 16). `judged` marks
 * the ones the guard judges by the IPv4 address inside rather than by the IPv6
 * range, which can make them public. The others (the local-use NAT64 prefix of
 * RFC 8215 and SIIT) stay refused as hosts, as every non-global-unicast address
 * is, and are only read for the IPv4 they carry: a metadata or loopback address
 * hidden in one is still that address.
 */
export const IPV4_IN_IPV6: ReadonlyArray<{ name: string; words: readonly number[]; prefix: number; v4Group: number; judged: boolean }> = [
  { name: "IPv4-mapped", words: [0, 0, 0, 0, 0, 0xffff, 0, 0], prefix: 96, v4Group: 6, judged: true },
  { name: "NAT64", words: [0x64, 0xff9b, 0, 0, 0, 0, 0, 0], prefix: 96, v4Group: 6, judged: true },
  { name: "6to4", words: [0x2002, 0, 0, 0, 0, 0, 0, 0], prefix: 16, v4Group: 1, judged: true },
  // 64:ff9b:1::/48: the IPv4 address is in the last 32 bits, as the NAT64 decode above reads it.
  { name: "NAT64 local-use", words: [0x64, 0xff9b, 1, 0, 0, 0, 0, 0], prefix: 48, v4Group: 6, judged: false },
  { name: "SIIT", words: [0, 0, 0, 0, 0xffff, 0, 0, 0], prefix: 96, v4Group: 6, judged: false },
];

/** The IPv4 address an IPv6 address carries, or null when it carries none. */
function carriedIpv4(g: number[], judgedOnly = false): number[] | null {
  for (const carrier of IPV4_IN_IPV6) {
    if (judgedOnly && !carrier.judged) continue;
    if (g.slice(0, carrier.prefix / 16).every((x, i) => x === carrier.words[i])) {
      const i = carrier.v4Group;
      return [g[i] >> 8, g[i] & 0xff, g[i + 1] >> 8, g[i + 1] & 0xff];
    }
  }
  return null;
}

function internalIpv6(g: number[]): boolean {
  // IPv4 carried inside IPv6: mapped (::ffff:a.b.c.d), NAT64 (64:ff9b::/96) and 6to4 (2002::/16) are judged by the IPv4 address.
  const carried = carriedIpv4(g, true);
  if (carried) return internalIpv4(carried);
  // Only global unicast (2000::/3) is public. That leaves out ::, ::1, IPv4-compatible forms,
  // unique-local fc00::/7 (AWS metadata at fd00:ec2::254), link-local and site-local fe80::/9 and multicast ff00::/8.
  if (g[0] < 0x2000 || g[0] > 0x3fff) return true;
  // Documentation (2001:db8::/32) and Teredo (2001::/32), whose far end is not the address named.
  return g[0] === 0x2001 && (g[1] === 0x0db8 || g[1] === 0);
}

/**
 * The addresses where a cloud's instance metadata answers (credentials for the
 * machine itself): AWS and most others, AWS over IPv6, Alibaba, Oracle. These
 * sit outside the link-local blocks below, so they are named.
 */
export const CLOUD_METADATA_ADDRESSES: readonly string[] = ["169.254.169.254", "fd00:ec2::254", "100.100.100.200", "192.0.0.192"];

const METADATA_V4 = CLOUD_METADATA_ADDRESSES.map(ipv4Parts).filter((p): p is number[] => p !== null);
const METADATA_V6 = CLOUD_METADATA_ADDRESSES.map(ipv6Groups).filter((g): g is number[] => g !== null);

/**
 * Whether an address is one where a cloud hands out credentials: a named
 * metadata address, anything in the IPv4 link-local block 169.254.0.0/16 (AWS
 * ECS and EKS credentials, Tencent, ...), fe80::/10, AWS's fd00:ec2::/32 and
 * GCP's fd20:ce::/32 IPv6 blocks. It looks through every form that reaches an
 * IPv4 address (mapped, NAT64, 6to4, IPv4-compatible `::a.b.c.d`). No issue
 * tracker lives on link-local, so an allowlist never admits these.
 */
export function isCloudMetadataAddress(ip: string): boolean {
  const same = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((x, i) => x === b[i]);
  const v4Hit = (v4: readonly number[]) => (v4[0] === 169 && v4[1] === 254) || METADATA_V4.some((m) => same(m, v4));
  const v4 = ipv4Parts(ip);
  if (v4) return v4Hit(v4);
  const g = ipv6Groups(ip);
  if (!g) return false;
  if (METADATA_V6.some((m) => same(m, g))) return true;
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10
  if (g[0] === 0xfd00 && g[1] === 0x0ec2) return true; // AWS fd00:ec2::/32
  if (g[0] === 0xfd20 && g[1] === 0x00ce) return true; // GCP fd20:ce::/32
  const carried = carriedIpv4(g) ?? (g.slice(0, 6).every((x) => x === 0) ? [g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff] : null);
  return carried !== null && v4Hit(carried);
}

/** Why an IP address (v4 or v6, as a URL host or a DNS answer) is inside a network, or null when it is public. Anything unparseable is refused. */
export function internalAddressRefusal(ip: string): string | null {
  const v4 = ipv4Parts(ip);
  if (v4) return internalIpv4(v4) ? `${ip} is a private address` : null;
  const v6 = ipv6Groups(ip);
  if (v6) return internalIpv6(v6) ? `${ip} is a private address` : null;
  return `${ip} is not an address`;
}

/** True when `host` (a URL hostname, brackets allowed) is an IP literal. */
export function isIpLiteral(host: string): boolean {
  return !!ipv4Parts(host) || !!ipv6Groups(host);
}

const INTERNAL_SUFFIX_RE = /(^|\.)(localhost|local|internal|localdomain|lan|home|corp|intranet|home\.arpa)$/;

/**
 * Why a host NAME (not an address) looks internal, or null: a local suffix
 * (`.lan`, `.internal`, ...) or a single label (`postgres`), which only an
 * internal resolver answers.
 */
export function internalNameRefusal(host: string): string | null {
  if (INTERNAL_SUFFIX_RE.test(host)) return `${host} is a local host`;
  if (!host.includes(".")) return `${host} is not a public host name`;
  return null;
}

/**
 * Why a URL's literal host is inside a network, or null when it may be called.
 * `ownHosts` are names of our own deployment, refused with their subdomains.
 * A public name can still resolve to a private address: a server fetch also
 * checks the resolved addresses (convex lib/guardedFetch).
 */
export function internalHostRefusal(raw: string, ownHosts: readonly string[] = []): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "not a URL";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return `${url.protocol} is not http or https`;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host) return "no host";
  // One trailing dot is the same name. An empty label left after it (`a..b`, a second trailing
  // dot) is no name any check below can judge, so it is refused rather than let past them.
  if (host.split(".").some((label) => label === "") && !isIpLiteral(host)) return `${host} is not a valid host name`;
  if (isIpLiteral(host)) return internalAddressRefusal(host);
  // Bare numeric forms (2130706433, 0x7f.1) that URL parsing did not fold into a dotted quad.
  if (/^(0x[0-9a-f]+|\d+)(\.(0x[0-9a-f]+|\d+))*$/i.test(host)) return `${host} is a numeric address`;
  const internalName = internalNameRefusal(host);
  if (internalName) return internalName;
  if (ownHosts.some((own) => host === own || host.endsWith(`.${own}`))) return `${host} is codecast's own host`;
  return null;
}
