import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ALLOWED_PRIVATE_HOSTS_ENV, MCP_ALLOWED_PRIVATE_HOSTS_ENV, mcpPrivateHostPolicy, operatorPrivateHostPolicy, parseAllowedPrivateHosts } from "./privateHostAllowlist";
import { OutboundUrlError, guardedRequest, outboundUrlRefusal } from "./outboundUrlGuard";
import type { Resolver } from "./guardedFetch";
import { IPV4_IN_IPV6 } from "@codecast/shared/contracts/internalHost";

const dns = (table: Record<string, string[] | null>): Resolver => async (host) => (host in table ? table[host] : []);
const PUBLIC = ["93.184.216.34"];

describe("parseAllowedPrivateHosts", () => {
  test("unset, empty and blank allow nothing and warn about nothing", () => {
    for (const raw of [undefined, "", "   ", " , ,, "]) {
      const p = parseAllowedPrivateHosts(raw);
      expect(p.entries, String(raw)).toEqual([]);
      expect(p.ignored).toEqual([]);
      expect(p.policy.allows("10.0.0.1")).toBe(false);
      expect(p.policy.allows("kaneo.lan", "10.0.0.1")).toBe(false);
    }
  });

  test("entries are comma separated, trimmed, lowercased and deduplicated", () => {
    expect(parseAllowedPrivateHosts(" Kaneo.LAN , 10.0.0.0/8,kaneo.lan,fd00::/16 ").entries).toEqual(["kaneo.lan", "10.0.0.0/8", "fd00::/16"]);
  });

  test("a hostname entry allows that name, and only that name", () => {
    const { policy } = parseAllowedPrivateHosts("kaneo.lan,tracker.corp.example.com");
    expect(policy.allows("kaneo.lan")).toBe(true);
    expect(policy.allows("KANEO.LAN")).toBe(true);
    expect(policy.allows("kaneo.lan", "10.9.9.9")).toBe(true);
    expect(policy.allows("tracker.corp.example.com", "192.168.1.5")).toBe(true);
    for (const other of ["other.lan", "xkaneo.lan", "kaneo.lan.evil.example.com", "sub.kaneo.lan", "lan"]) {
      expect(policy.allows(other), other).toBe(false);
      expect(policy.allows(other, "10.9.9.9"), other).toBe(false);
    }
  });

  test("an IPv4 CIDR entry allows addresses inside it, by address and as a literal host", () => {
    const { policy } = parseAllowedPrivateHosts("10.20.0.0/16");
    expect(policy.allows("10.20.0.1")).toBe(true);
    expect(policy.allows("10.20.255.254")).toBe(true);
    expect(policy.allows("anything.example.com", "10.20.3.4")).toBe(true);
    for (const outside of ["10.19.255.255", "10.21.0.0", "11.20.0.1", "192.168.0.1", "127.0.0.1", "169.254.169.254"]) {
      expect(policy.allows(outside), outside).toBe(false);
      expect(policy.allows("x.example.com", outside), outside).toBe(false);
    }
    expect(policy.allows("kaneo.lan")).toBe(false);
  });

  test("a bare IPv4 address entry is one host, a /32", () => {
    const { policy } = parseAllowedPrivateHosts("192.168.1.50");
    expect(policy.allows("192.168.1.50")).toBe(true);
    expect(policy.allows("x.example.com", "192.168.1.50")).toBe(true);
    expect(policy.allows("192.168.1.51")).toBe(false);
    expect(policy.allows("192.168.1.49")).toBe(false);
  });

  test("a CIDR with host bits set means its network", () => {
    const { policy } = parseAllowedPrivateHosts("10.1.2.3/8");
    expect(policy.allows("10.200.0.1")).toBe(true);
    expect(policy.allows("11.0.0.1")).toBe(false);
  });

  test("IPv6 CIDRs and literals, with brackets and compressed forms", () => {
    const { policy } = parseAllowedPrivateHosts("fd12:3456:789a::/48, [fd00::5], ::1");
    // ::1 is loopback and is never listed.
    expect(policy.allows("::1")).toBe(false);
    expect(policy.allows("fd12:3456:789a::1")).toBe(true);
    expect(policy.allows("fd12:3456:789a:ffff:ffff:ffff:ffff:ffff")).toBe(true);
    expect(policy.allows("x.example.com", "fd12:3456:789a:1::9")).toBe(true);
    expect(policy.allows("fd00::5")).toBe(true);
    expect(policy.allows("fd00:0:0:0:0:0:0:5")).toBe(true);
    for (const outside of ["fd12:3456:789b::1", "fd00::6", "fe80::1", "::2", "2606:4700::1"]) {
      expect(policy.allows(outside), outside).toBe(false);
    }
  });

  test("an IPv4-mapped IPv6 address is judged as its IPv4 address", () => {
    const { policy } = parseAllowedPrivateHosts("10.20.0.0/16");
    expect(policy.allows("x.example.com", "::ffff:10.20.1.1")).toBe(true);
    expect(policy.allows("x.example.com", "::ffff:a14:101")).toBe(true);
    expect(policy.allows("x.example.com", "::ffff:10.21.1.1")).toBe(false);
    // A mapped range listed as IPv6 matches the mapped form, and an IPv6 range never lets a plain IPv4 address through.
    expect(parseAllowedPrivateHosts("::ffff:10.0.0.0/104").policy.allows("x.example.com", "::ffff:10.1.1.1")).toBe(true);
    expect(parseAllowedPrivateHosts("fd00::/16").policy.allows("x.example.com", "10.1.1.1")).toBe(false);
  });

  test("an entry that is not a host, address or CIDR grants nothing and is reported", () => {
    const bad = ["http://kaneo.lan", "kaneo.lan:8080", "*.lan", "10.0.0.0/33", "10.0.0.0/-1", "10.0.0.0/abc", "10.0.0.0/8/8", "fd00::/129", "999.1.1.1/8", "2130706433", "0x7f000001", "kaneo lan", "kaneo.lan/path", "-bad.lan", "fe80::1%eth0", "a".repeat(300)];
    for (const entry of bad) {
      const p = parseAllowedPrivateHosts(`${entry},10.0.0.0/8`);
      expect(p.entries, entry).toEqual(["10.0.0.0/8"]);
      expect(p.ignored.length, entry).toBe(1);
      expect(p.policy.allows("10.1.1.1")).toBe(true);
    }
  });

  test("a range broader than /8 (IPv4) or /16 (IPv6) is refused, so two halves cannot add up to everything", () => {
    for (const entry of ["0.0.0.0/1", "128.0.0.0/1", "10.0.0.0/7", "0.0.0.0/2", "::/1", "8000::/1", "fd00::/15", "::/8"]) {
      const p = parseAllowedPrivateHosts(entry);
      expect(p.entries, entry).toEqual([]);
      expect(p.ignored, entry).toEqual([entry]);
    }
    const both = parseAllowedPrivateHosts("0.0.0.0/1,128.0.0.0/1");
    expect(both.policy.allows("x.example.com", "127.0.0.1")).toBe(false);
    expect(both.policy.allows("x.example.com", "169.254.169.254")).toBe(false);
    expect(both.ignored).toEqual(["0.0.0.0/1", "128.0.0.0/1"]);
  });

  test("the widest accepted and the narrowest refused: /8, /10 and /16 in, /7 and /15 out", () => {
    for (const entry of ["10.0.0.0/8", "100.64.0.0/10", "172.16.0.0/12", "192.168.0.0/16", "fd00::/16", "fc00::/16", "fe80::/16", "10.0.0.0/32", "fd00::1/128"]) {
      expect(parseAllowedPrivateHosts(entry).entries, entry).toEqual([entry]);
    }
    for (const entry of ["10.0.0.0/7", "fd00::/15"]) expect(parseAllowedPrivateHosts(entry).entries, entry).toEqual([]);
  });

  test("an IPv6 range cannot bring every IPv4 address back through its mapped form, or loopback", () => {
    for (const entry of ["::/16", "::/0", "::/8", "::/32", "::/64", "::/96", "::/120", "::ffff:0:0/96", "::ffff:0:0/95", "::ffff:0:0/103", "::ffff:0.0.0.0/100", "0:0:0:0:0:ffff::/96", "::1/127", "::/127"]) {
      const p = parseAllowedPrivateHosts(entry);
      expect(p.entries, entry).toEqual([]);
      expect(p.ignored, entry).toEqual([entry]);
    }
    const bad = parseAllowedPrivateHosts("::/16,::ffff:0:0/96");
    for (const addr of ["::ffff:127.0.0.1", "::ffff:169.254.169.254", "::1", "::ffff:10.0.0.1"]) {
      expect(bad.policy.allows("x.example.com", addr), addr).toBe(false);
    }
  });

  test("NAT64 and 6to4 carry an IPv4 address too, and are held to the IPv4 floor the same way", () => {
    for (const entry of ["64:ff9b::/96", "64:ff9b::/95", "64:ff9b::/16", "64:ff9b::/103", "2002::/16", "2002::/20", "2002:0a00::/23", "2002::/17"]) {
      const p = parseAllowedPrivateHosts(entry);
      expect(p.entries, entry).toEqual([]);
      expect(p.ignored, entry).toEqual([entry]);
    }
    const bad = parseAllowedPrivateHosts("64:ff9b::/96,2002::/16");
    for (const addr of ["64:ff9b::a9fe:a9fe", "64:ff9b::7f00:1", "64:ff9b::127.0.0.1", "2002:a9fe:a9fe::1", "2002:7f00:1::1"]) {
      expect(bad.policy.allows("evil.example", addr), addr).toBe(false);
    }
    for (const entry of ["64:ff9b::a00:0/104", "64:ff9b::a00:0/112", "2002:0a00::/24", "2002:0a00:0100::/32", "64:ff9b::a00:1/128", "2002:a00:1::1/128"]) {
      expect(parseAllowedPrivateHosts(entry).entries, entry).toEqual([entry]);
    }
    expect(parseAllowedPrivateHosts("64:ff9b::a00:0/104").policy.allows("x.example.com", "64:ff9b::a00:101")).toBe(true);
    expect(parseAllowedPrivateHosts("64:ff9b::a00:0/104").policy.allows("x.example.com", "64:ff9b::7f00:1")).toBe(false);
    expect(parseAllowedPrivateHosts("2002:0a00::/24").policy.allows("x.example.com", "2002:a00:1::1")).toBe(true);
    expect(parseAllowedPrivateHosts("2002:0a00::/24").policy.allows("x.example.com", "2002:a9fe:a9fe::1")).toBe(false);
  });

  test("every IPv4-carrying prefix the guard judges by its IPv4 address is held to the floor", () => {
    expect(IPV4_IN_IPV6.map((p) => p.name)).toEqual(["IPv4-mapped", "NAT64", "6to4", "NAT64 local-use", "SIIT"]);
    for (const p of IPV4_IN_IPV6) {
      // The IPv4 part starts at bit v4Group * 16 (96 for most, 16 for 6to4), and that is where the floor counts from.
      const base = p.v4Group * 16;
      // The IPv4 part names 10.x, so only the floor decides (loopback is refused on its own).
      const words = [...p.words];
      words[p.v4Group] = 0x0a00;
      const text = (prefix: number) => `${words.map((w) => w.toString(16)).join(":")}/${prefix}`;
      expect(parseAllowedPrivateHosts(text(p.prefix)).entries, p.name).toEqual([]);
      expect(parseAllowedPrivateHosts(text(base)).entries, p.name).toEqual([]);
      expect(parseAllowedPrivateHosts(text(base + 7)).entries, p.name).toEqual([]);
      expect(parseAllowedPrivateHosts(text(base + 8)).entries.length, p.name).toBe(1);
    }
  });

  test("a mapped range is held to the IPv4 floor: /104 and finer in, /103 out, a narrow one stays usable", () => {
    for (const entry of ["::ffff:10.0.0.0/104", "::ffff:10.0.0.0/112", "::ffff:192.168.0.0/112", "::ffff:10.1.2.3/128"]) {
      expect(parseAllowedPrivateHosts(entry).entries, entry).toEqual([entry]);
    }
    const p = parseAllowedPrivateHosts("::ffff:10.0.0.0/104");
    expect(p.policy.allows("x.example.com", "::ffff:10.9.9.9")).toBe(true);
    expect(p.policy.allows("x.example.com", "::ffff:11.0.0.1")).toBe(false);
    expect(p.policy.allows("x.example.com", "::ffff:127.0.0.1")).toBe(false);
  });

  test("an entry that would switch the guard off is refused: /0 of either family", () => {
    for (const entry of ["0.0.0.0/0", "10.0.0.0/0", "::/0"]) {
      const p = parseAllowedPrivateHosts(entry);
      expect(p.entries).toEqual([]);
      expect(p.ignored).toEqual([entry]);
      expect(p.policy.allows("127.0.0.1")).toBe(false);
      expect(p.policy.allows("x.example.com", "169.254.169.254")).toBe(false);
    }
  });

  test("ignored entries are named so the warning can say what was dropped", () => {
    expect(parseAllowedPrivateHosts("kaneo.lan,*.lan").ignored).toEqual(["*.lan"]);
  });
});

describe("operatorPrivateHostPolicy (the deployment variable)", () => {
  const realWarn = console.warn;
  let warned: string[] = [];
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env[ALLOWED_PRIVATE_HOSTS_ENV];
    warned = [];
    console.warn = (...args: unknown[]) => { warned.push(args.join(" ")); };
  });
  afterEach(() => {
    console.warn = realWarn;
    if (saved === undefined) delete process.env[ALLOWED_PRIVATE_HOSTS_ENV];
    else process.env[ALLOWED_PRIVATE_HOSTS_ENV] = saved;
  });

  test("unset: nothing is allowed and nothing is logged", () => {
    delete process.env[ALLOWED_PRIVATE_HOSTS_ENV];
    const policy = operatorPrivateHostPolicy();
    expect(policy.allows("10.0.0.1")).toBe(false);
    expect(policy.allows("kaneo.lan", "10.0.0.1")).toBe(false);
    expect(warned).toEqual([]);
  });

  test("set: it is read from the environment, and the entries are logged once", () => {
    process.env[ALLOWED_PRIVATE_HOSTS_ENV] = "kaneo.lan-warn-test,172.30.0.0/16";
    expect(operatorPrivateHostPolicy().allows("kaneo.lan-warn-test")).toBe(true);
    expect(operatorPrivateHostPolicy().allows("x.example.com", "172.30.1.1")).toBe(true);
    expect(operatorPrivateHostPolicy().allows("x.example.com", "172.31.1.1")).toBe(false);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain(ALLOWED_PRIVATE_HOSTS_ENV);
    expect(warned[0]).toContain("kaneo.lan-warn-test");
    expect(warned[0]).toContain("172.30.0.0/16");
  });

  test("a changed value is read again and logged again, an unchanged one is not", () => {
    process.env[ALLOWED_PRIVATE_HOSTS_ENV] = "10.77.0.0/16";
    operatorPrivateHostPolicy();
    operatorPrivateHostPolicy();
    process.env[ALLOWED_PRIVATE_HOSTS_ENV] = "10.78.0.0/16";
    expect(operatorPrivateHostPolicy().allows("10.78.0.1")).toBe(true);
    expect(operatorPrivateHostPolicy().allows("10.77.0.1")).toBe(false);
    expect(warned).toHaveLength(2);
    expect(warned[1]).toContain("10.78.0.0/16");
  });

  test("ignored entries are named in a warning of their own", () => {
    process.env[ALLOWED_PRIVATE_HOSTS_ENV] = "10.79.0.0/16,*.bogus-warn-test";
    operatorPrivateHostPolicy();
    expect(warned.join("\n")).toContain("*.bogus-warn-test");
    expect(warned.join("\n")).toMatch(/ignored/i);
  });

  test("an entry that overlaps ::/96 is named among the ignored ones", () => {
    process.env[ALLOWED_PRIVATE_HOSTS_ENV] = "10.80.0.0/16,::,::7f00:1";
    operatorPrivateHostPolicy();
    expect(warned.join("\n")).toMatch(/ignored.*::,\s*::7f00:1/);
    expect(warned.join("\n")).toContain("::/96");
  });

  test("a value of only invalid entries is warned about and allows nothing", () => {
    process.env[ALLOWED_PRIVATE_HOSTS_ENV] = "0.0.0.0/0,128.0.0.0/1";
    expect(operatorPrivateHostPolicy().allows("127.0.0.1")).toBe(false);
    expect(warned.join("\n")).toContain("0.0.0.0/0");
    expect(warned.join("\n")).toContain("128.0.0.0/1");
  });
});

describe("mcpPrivateHostPolicy (its own variable)", () => {
  const realWarn = console.warn;
  let warned: string[] = [];
  const saved = { mcp: process.env[MCP_ALLOWED_PRIVATE_HOSTS_ENV], issues: process.env[ALLOWED_PRIVATE_HOSTS_ENV] };
  beforeEach(() => {
    warned = [];
    console.warn = (...args: unknown[]) => { warned.push(args.join(" ")); };
  });
  afterEach(() => {
    console.warn = realWarn;
    for (const [name, value] of [[MCP_ALLOWED_PRIVATE_HOSTS_ENV, saved.mcp], [ALLOWED_PRIVATE_HOSTS_ENV, saved.issues]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  test("a host listed for issue trackers is not allowed for MCP servers, and the other way round", () => {
    process.env[ALLOWED_PRIVATE_HOSTS_ENV] = "10.91.0.0/16";
    delete process.env[MCP_ALLOWED_PRIVATE_HOSTS_ENV];
    expect(operatorPrivateHostPolicy().allows("10.91.0.1")).toBe(true);
    expect(mcpPrivateHostPolicy().allows("10.91.0.1")).toBe(false);
    delete process.env[ALLOWED_PRIVATE_HOSTS_ENV];
    process.env[MCP_ALLOWED_PRIVATE_HOSTS_ENV] = "10.92.0.0/16,mcp.lan-warn-test";
    expect(mcpPrivateHostPolicy().allows("10.92.0.1")).toBe(true);
    expect(mcpPrivateHostPolicy().allows("mcp.lan-warn-test")).toBe(true);
    expect(operatorPrivateHostPolicy().allows("10.92.0.1")).toBe(false);
  });

  test("it parses with the same floors and logs under its own name", () => {
    process.env[MCP_ALLOWED_PRIVATE_HOSTS_ENV] = "10.93.0.0/16,0.0.0.0/0,127.0.0.0/8";
    expect(mcpPrivateHostPolicy().allows("10.93.0.1")).toBe(true);
    expect(mcpPrivateHostPolicy().allows("127.0.0.1")).toBe(false);
    expect(mcpPrivateHostPolicy().allows("8.8.8.8")).toBe(false);
    expect(warned.join("\n")).toContain(MCP_ALLOWED_PRIVATE_HOSTS_ENV);
    expect(warned.join("\n")).toMatch(/ignored.*0\.0\.0\.0\/0/);
    expect(warned.join("\n")).not.toContain(`${ALLOWED_PRIVATE_HOSTS_ENV}`);
  });
});

// The guard end to end, with the variable as the only thing that changes.
describe("the outbound guard under the deployment variable", () => {
  const realWarn = console.warn;
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env[ALLOWED_PRIVATE_HOSTS_ENV];
    console.warn = () => {};
  });
  afterEach(() => {
    console.warn = realWarn;
    if (saved === undefined) delete process.env[ALLOWED_PRIVATE_HOSTS_ENV];
    else process.env[ALLOWED_PRIVATE_HOSTS_ENV] = saved;
  });
  const set = (v: string | undefined) => { if (v === undefined) delete process.env[ALLOWED_PRIVATE_HOSTS_ENV]; else process.env[ALLOWED_PRIVATE_HOSTS_ENV] = v; };

  test("unset: loopback, private, link-local and IPv6 are all refused, as before", async () => {
    set(undefined);
    for (const url of ["https://127.0.0.1", "https://10.1.2.3", "https://192.168.1.1", "https://169.254.169.254", "https://[::1]", "https://[fd00::1]", "https://[::ffff:10.0.0.1]", "https://kaneo.lan"]) {
      expect(await outboundUrlRefusal(url, { resolve: dns({}) }), url).not.toBeNull();
    }
    expect(await outboundUrlRefusal("https://evil.example.com", { resolve: dns({ "evil.example.com": ["10.0.0.9"] }) })).not.toBeNull();
  });

  test("a hostname entry lets that internal-only name through without a lookup, and nothing else", async () => {
    set("kaneo.lan");
    const never: Resolver = async () => { throw new Error("must not resolve a listed name"); };
    expect(await outboundUrlRefusal("https://kaneo.lan/api", { resolve: never })).toBeNull();
    expect(await outboundUrlRefusal("https://other.lan", { resolve: dns({}) })).not.toBeNull();
    expect(await outboundUrlRefusal("https://127.0.0.1", { resolve: dns({}) })).not.toBeNull();
  });

  test("a hostname entry also lets a listed public-looking name through when it resolves to a private address", async () => {
    set("tracker.example.com");
    expect(await outboundUrlRefusal("https://tracker.example.com", { resolve: dns({ "tracker.example.com": ["10.0.0.9"] }) })).toBeNull();
    // Loopback is the backend's own machine, which no listing admits (see the test below).
    expect(await outboundUrlRefusal("https://tracker.example.com", { resolve: dns({ "tracker.example.com": ["127.0.0.1"] }) })).not.toBeNull();
    expect(await outboundUrlRefusal("https://other.example.com", { resolve: dns({ "other.example.com": ["10.0.0.9"] }) })).not.toBeNull();
  });

  test("a CIDR entry lets addresses inside it through, as literals and as what a name resolves to", async () => {
    set("10.50.0.0/16");
    expect(await outboundUrlRefusal("https://10.50.1.1", { resolve: dns({}) })).toBeNull();
    expect(await outboundUrlRefusal("https://10.51.1.1", { resolve: dns({}) })).not.toBeNull();
    expect(await outboundUrlRefusal("https://kaneo.example.com", { resolve: dns({ "kaneo.example.com": ["10.50.9.9"] }) })).toBeNull();
    // Every address a name resolves to must be allowed, not just one.
    expect(await outboundUrlRefusal("https://kaneo.example.com", { resolve: dns({ "kaneo.example.com": ["10.50.9.9", "10.51.9.9"] }) })).not.toBeNull();
    expect(await outboundUrlRefusal("https://kaneo.example.com", { resolve: dns({ "kaneo.example.com": ["10.50.9.9", ...PUBLIC] }) })).toBeNull();
    // The listing does not reach other private ranges, nor the metadata address.
    expect(await outboundUrlRefusal("https://169.254.169.254", { resolve: dns({}) })).not.toBeNull();
    expect(await outboundUrlRefusal("https://kaneo.example.com", { resolve: dns({ "kaneo.example.com": ["192.168.1.1"] }) })).not.toBeNull();
  });

  test("an internal-looking name is judged by what it resolves to: allowed when every address is listed, refused otherwise", async () => {
    set("10.0.0.0/8");
    // This only helps a name that has a public record: public DNS over HTTPS never answers
    // .internal, .lan or single-label names, so a tracker on one is listed by hostname instead.
    // The test uses a stub resolver, which is where such an answer comes from here.
    expect(await outboundUrlRefusal("https://tracker.internal", { resolve: dns({ "tracker.internal": ["10.0.0.5"] }) })).toBeNull();
    expect(await outboundUrlRefusal("https://kaneo.lan", { resolve: dns({ "kaneo.lan": ["10.50.0.4"] }) })).toBeNull();
    // One address outside the listing, a public one, no answer, and an empty answer all keep it refused.
    expect(await outboundUrlRefusal("https://tracker.internal", { resolve: dns({ "tracker.internal": ["10.0.0.5", "192.168.1.1"] }) })).not.toBeNull();
    expect(await outboundUrlRefusal("https://tracker.internal", { resolve: dns({ "tracker.internal": ["192.168.1.1"] }) })).not.toBeNull();
    expect(await outboundUrlRefusal("https://tracker.internal", { resolve: dns({ "tracker.internal": ["10.0.0.5", ...PUBLIC] }) })).not.toBeNull();
    expect(await outboundUrlRefusal("https://tracker.internal", { resolve: dns({ "tracker.internal": PUBLIC }) })).not.toBeNull();
    expect(await outboundUrlRefusal("https://tracker.internal", { resolve: dns({ "tracker.internal": null }) })).not.toBeNull();
    expect(await outboundUrlRefusal("https://tracker.internal", { resolve: dns({}) })).not.toBeNull();
    // With nothing listed it was and is refused, whatever it resolves to.
    set(undefined);
    expect(await outboundUrlRefusal("https://tracker.internal", { resolve: dns({ "tracker.internal": ["10.0.0.5"] }) })).not.toBeNull();
    // A single-label name is judged the same way.
    set("10.0.0.0/8");
    expect(await outboundUrlRefusal("https://kaneo", { resolve: dns({ kaneo: ["10.0.0.9"] }) })).toBeNull();
  });

  test("codecast's own host is refused outright, whatever it resolves to and whatever is listed", async () => {
    const savedEnv = process.env.CONVEX_CLOUD_ORIGIN;
    process.env.CONVEX_CLOUD_ORIGIN = "https://convex-backend.internal";
    try {
      set("10.0.0.0/8");
      expect(await outboundUrlRefusal("https://convex-backend.internal", { resolve: dns({ "convex-backend.internal": ["10.0.0.5"] }) })).not.toBeNull();
      expect(await outboundUrlRefusal("https://api.convex-backend.internal", { resolve: dns({ "api.convex-backend.internal": ["10.0.0.5"] }) })).not.toBeNull();
    } finally {
      if (savedEnv === undefined) delete process.env.CONVEX_CLOUD_ORIGIN;
      else process.env.CONVEX_CLOUD_ORIGIN = savedEnv;
    }
  });

  test("the cloud metadata and link-local credential addresses are refused whatever is listed, as literals and as resolved addresses", async () => {
    const credentialEndpoints = [
      "169.254.169.254", "100.100.100.200", "192.0.0.192", "fd00:ec2::254",
      "169.254.170.2", "169.254.170.23", "169.254.0.23", "169.254.1.1", "fd00:ec2::23", "fd20:ce::254", "fe80::1",
    ];
    // Ranges that cover each of them, and the named ones listed on their own.
    set("169.254.0.0/16,100.64.0.0/10,192.0.0.0/24,fd00::/16,fc00::/16,fe80::/16,fd20::/16,10.0.0.0/8,169.254.169.254,100.100.100.200,192.0.0.192,fd00:ec2::254");
    for (const addr of credentialEndpoints) {
      const literal = addr.includes(":") ? `https://[${addr}]` : `https://${addr}`;
      expect(await outboundUrlRefusal(literal, { resolve: dns({}) }), literal).not.toBeNull();
      expect(await outboundUrlRefusal("https://tracker.example.com", { resolve: dns({ "tracker.example.com": [addr] }) }), `resolves to ${addr}`).not.toBeNull();
      expect(await outboundUrlRefusal("https://tracker.example.com", { resolve: dns({ "tracker.example.com": ["10.0.0.5", addr] }) }), `10.0.0.5 and ${addr}`).not.toBeNull();
    }
    // Their IPv4-in-IPv6 forms are the same address.
    for (const form of ["::ffff:169.254.169.254", "::ffff:a9fe:a9fe", "64:ff9b::a9fe:a9fe", "2002:a9fe:a9fe::1", "::ffff:100.100.100.200", "64:ff9b::c000:c0", "::ffff:192.0.0.192", "::a9fe:a9fe", "::ffff:169.254.170.2", "64:ff9b::a9fe:aa17", "2002:a9fe:1::1"]) {
      expect(await outboundUrlRefusal(`https://[${form}]`, { resolve: dns({}) }), form).not.toBeNull();
      expect(await outboundUrlRefusal("https://tracker.example.com", { resolve: dns({ "tracker.example.com": [form] }) }), form).not.toBeNull();
    }
    // The rest of a listed range outside those blocks still works, so the listing does what it says.
    expect(await outboundUrlRefusal("https://10.0.0.5", { resolve: dns({}) })).toBeNull();
    expect(await outboundUrlRefusal("https://[fd12:3456::1]", { resolve: dns({}) }) ).not.toBeNull();
    set("fd12:3456::/32,100.64.0.0/10");
    expect(await outboundUrlRefusal("https://[fd12:3456::1]", { resolve: dns({}) })).toBeNull();
    expect(await outboundUrlRefusal("https://100.64.1.1", { resolve: dns({}) })).toBeNull();
  });

  test("the policy itself refuses them, listed or not", () => {
    const { policy } = parseAllowedPrivateHosts("169.254.0.0/16,kaneo.lan,fd00::/16,fe80::/16,169.254.169.254");
    for (const addr of ["169.254.169.254", "fd00:ec2::254", "::ffff:169.254.169.254", "100.100.100.200", "192.0.0.192", "169.254.170.2", "169.254.0.23", "fd20:ce::254", "fd00:ec2::23", "fe80::1"]) {
      expect(policy.allows("x.example.com", addr), addr).toBe(false);
      expect(policy.allows(addr), addr).toBe(false);
      expect(policy.allows("kaneo.lan", addr), `kaneo.lan > ${addr}`).toBe(false);
    }
    expect(policy.allows("kaneo.lan")).toBe(true);
    expect(policy.allows("x.example.com", "fd00::5")).toBe(true);
  });

  test("a listed name that could have a public record is looked up only to refuse a credential endpoint: no answer still allows it", async () => {
    set("tracker.example.com");
    expect(await outboundUrlRefusal("https://tracker.example.com", { resolve: dns({}) })).toBeNull();
    expect(await outboundUrlRefusal("https://tracker.example.com", { resolve: dns({ "tracker.example.com": null }) })).toBeNull();
    const throwing: Resolver = async () => { throw new Error("resolver down"); };
    expect(await outboundUrlRefusal("https://tracker.example.com", { resolve: throwing })).toBeNull();
    expect(await outboundUrlRefusal("https://tracker.example.com", { resolve: dns({ "tracker.example.com": ["10.0.0.5"] }) })).toBeNull();
    for (const addr of ["169.254.169.254", "169.254.170.2", "fd00:ec2::254", "fd20:ce::254", "100.100.100.200", "::ffff:169.254.169.254"]) {
      expect(await outboundUrlRefusal("https://tracker.example.com", { resolve: dns({ "tracker.example.com": [addr] }) }), addr).not.toBeNull();
      expect(await outboundUrlRefusal("https://tracker.example.com", { resolve: dns({ "tracker.example.com": ["10.0.0.5", addr] }) }), addr).not.toBeNull();
    }
  });

  test("a listed public-looking name is refused when public DNS points it at the backend's own machine, as the floor would refuse listing it", async () => {
    set("tracker.example.com");
    for (const addr of ["::", "127.0.0.1", "::1", "::ffff:127.0.0.1", "0.0.0.0", "0.1.2.3", "127.9.9.9", "::7f00:1", "64:ff9b::7f00:1", "2002:7f00:1::1", "64:ff9b:1::7f00:1", "::ffff:0:7f00:1"]) {
      const refusal = await outboundUrlRefusal("https://tracker.example.com", { resolve: dns({ "tracker.example.com": [addr] }) });
      expect(refusal, addr).not.toBeNull();
      expect(refusal, addr).not.toContain("tracker.example.com/");
      expect(await outboundUrlRefusal("https://tracker.example.com", { resolve: dns({ "tracker.example.com": ["10.0.0.5", addr] }) }), `10.0.0.5 and ${addr}`).not.toBeNull();
    }
    // A private answer that is not the backend's own machine is the operator's word, as before.
    expect(await outboundUrlRefusal("https://tracker.example.com", { resolve: dns({ "tracker.example.com": ["10.0.0.5"] }) })).toBeNull();
    expect(await outboundUrlRefusal("https://tracker.example.com", { resolve: dns({ "tracker.example.com": ["10.0.0.5", "192.168.1.9", "fd12:3456::1"] }) })).toBeNull();
    expect(await outboundUrlRefusal("https://tracker.example.com", { resolve: dns({ "tracker.example.com": PUBLIC }) })).toBeNull();
    // An internal-looking listed name is still never asked, so loopback is the operator's own business there.
    set("kaneo.lan");
    expect(await outboundUrlRefusal("https://kaneo.lan", { resolve: dns({ "kaneo.lan": ["127.0.0.1"] }) })).toBeNull();
  });

  test("a listed name that looks internal is never sent to a resolver, a listed public-looking one is", async () => {
    set("kaneo.lan,tracker.corp.internal,kaneo,printer.local,box.home.arpa,tracker.example.com");
    const asked: string[] = [];
    const spy: Resolver = async (host) => { asked.push(host); return PUBLIC; };
    for (const name of ["kaneo.lan", "tracker.corp.internal", "kaneo", "printer.local", "box.home.arpa"]) {
      expect(await outboundUrlRefusal(`https://${name}/api`, { resolve: spy }), name).toBeNull();
    }
    expect(asked).toEqual([]);
    expect(await outboundUrlRefusal("https://tracker.example.com/api", { resolve: spy })).toBeNull();
    expect(asked).toEqual(["tracker.example.com"]);
  });

  test("nothing that overlaps ::/96 can be listed, so `::` and the IPv4-compatible forms never reach the local host", async () => {
    for (const entry of ["::", "::/128", "::/96", "::1", "::7f00:1", "::127.0.0.1", "::a00:1", "::a9fe:a9fe", "::7f00:0/112", "0:0:0:0:0:0:0:0"]) {
      const p = parseAllowedPrivateHosts(entry);
      expect(p.entries, entry).toEqual([]);
      expect(p.ignored, entry).toEqual([entry]);
    }
    set("::,::/128,::7f00:1,::127.0.0.1,10.0.0.0/8");
    for (const host of ["[::]", "[::7f00:1]", "[::127.0.0.1]", "[::1]"]) {
      expect(await outboundUrlRefusal(`https://${host}/`, { resolve: dns({}) }), host).not.toBeNull();
    }
    for (const answer of ["::", "::7f00:1", "::127.0.0.1", "::1"]) {
      expect(await outboundUrlRefusal("https://tracker.example.com", { resolve: dns({ "tracker.example.com": [answer] }) }), answer).not.toBeNull();
    }
    expect(await outboundUrlRefusal("https://10.1.1.1", { resolve: dns({}) })).toBeNull();
  });

  test("the local-use NAT64 prefix and SIIT carry IPv4 too: loopback in them cannot be listed, and metadata in them stays refused", async () => {
    for (const entry of ["64:ff9b:1::7f00:1", "64:ff9b:1::7f00:0/104", "::ffff:0:7f00:1", "::ffff:0:7f00:0/104", "64:ff9b:1::/96", "64:ff9b:1::/48", "64:ff9b:1:2::/64", "::ffff:0:0:0/96", "::ffff:0:0/95", "64:ff9b:1::/47"]) {
      const p = parseAllowedPrivateHosts(entry);
      expect(p.entries, entry).toEqual([]);
      expect(p.ignored, entry).toEqual([entry]);
    }
    for (const entry of ["64:ff9b:1::a00:0/104", "::ffff:0:a00:0/104", "64:ff9b:1::a00:1/128", "::ffff:0:a00:1/128", "64:ff9b:1:2:3:4:a00:0/104"]) {
      expect(parseAllowedPrivateHosts(entry).entries, entry).toEqual([entry]);
    }
    // Ranges narrow enough to be listed that still cover a metadata address.
    set("64:ff9b:1::a9fe:0/112,::ffff:0:a9fe:0/112,64:ff9b:1::6464:0/112,::ffff:0:c000:0/112,64:ff9b:1::a00:0/104");
    for (const form of ["64:ff9b:1::a9fe:a9fe", "::ffff:0:a9fe:a9fe", "64:ff9b:1:2:3:4:a9fe:a9fe", "::ffff:0:a9fe:aa02", "64:ff9b:1::6464:64c8", "::ffff:0:c000:c0"]) {
      expect(await outboundUrlRefusal(`https://[${form}]/`, { resolve: dns({}) }), form).not.toBeNull();
      expect(await outboundUrlRefusal("https://tracker.example.com", { resolve: dns({ "tracker.example.com": [form] }) }), form).not.toBeNull();
    }
    // Their IPv4 part, outside the credential blocks, still lets a listed range work.
    expect(await outboundUrlRefusal("https://[64:ff9b:1::a00:5]/", { resolve: dns({}) })).toBeNull();
  });

  test("loopback names and codecast's own hosts cannot be listed, whatever their case or trailing dot", async () => {
    for (const entry of ["localhost", "LOCALHOST", "Localhost", "localhost.", "foo.localhost", "a.b.localhost", "localhost.localdomain", "LocalHost.LocalDomain.", "ip6-localhost", "ip6-loopback", "localhost4", "localhost6", "Localhost6.", "localhost4.localdomain4", "localhost6.localdomain6", "LocalHost6.LocalDomain6.", "*.localhost"]) {
      const p = parseAllowedPrivateHosts(entry);
      expect(p.entries, entry).toEqual([]);
      expect(p.ignored, entry).toEqual([entry]);
    }
    const savedEnv = process.env.CONVEX_CLOUD_ORIGIN;
    process.env.CONVEX_CLOUD_ORIGIN = "https://convex-backend.internal";
    try {
      for (const entry of ["convex.codecast.sh", "API.convex.codecast.sh", "convex-backend.internal", "x.convex-backend.internal.", "convex.codecast.sh."]) {
        expect(parseAllowedPrivateHosts(entry).ignored, entry).toEqual([entry]);
      }
      set("localhost,convex.codecast.sh,kaneo.lan");
      expect(await outboundUrlRefusal("https://localhost/api", { resolve: dns({}) })).not.toBeNull();
      expect(await outboundUrlRefusal("https://convex.codecast.sh/api", { resolve: dns({ "convex.codecast.sh": PUBLIC }) })).not.toBeNull();
      expect(await outboundUrlRefusal("https://kaneo.lan/api", { resolve: dns({}) })).toBeNull();
    } finally {
      if (savedEnv === undefined) delete process.env.CONVEX_CLOUD_ORIGIN;
      else process.env.CONVEX_CLOUD_ORIGIN = savedEnv;
    }
    // Names that merely contain the word are ordinary names.
    for (const entry of ["localhost-proxy.lan", "mylocalhost.example.com", "kaneo.localhost.example.com"]) {
      expect(parseAllowedPrivateHosts(entry).entries, entry).toEqual([entry]);
    }
  });

  test("with nothing listed that could admit a resolved name, an internal-looking name is refused by name and never sent to a resolver", async () => {
    const asked: string[] = [];
    const spy: Resolver = async (host) => { asked.push(host); return ["10.0.0.5"]; };
    // Unset, as on codecast.sh.
    set(undefined);
    for (const name of ["jira.corp", "tracker.internal", "kaneo.lan", "kaneo", "box.home.arpa", "printer.local", "x.localdomain", "intranet"]) {
      expect(await outboundUrlRefusal(`https://${name}/`, { resolve: spy }), name).not.toBeNull();
    }
    expect(asked).toEqual([]);
    // Hostnames only (no address or range), and a name that is not among them.
    set("kaneo.lan,tracker.example.com");
    expect(await outboundUrlRefusal("https://jira.corp/", { resolve: spy })).not.toBeNull();
    expect(await outboundUrlRefusal("https://tracker.internal/", { resolve: spy })).not.toBeNull();
    expect(asked).toEqual([]);
    // A public-looking name is still looked up, as it must be to be judged.
    expect(await outboundUrlRefusal("https://other.example.com/", { resolve: spy })).not.toBeNull();
    expect(asked).toEqual(["other.example.com"]);
    // With a range listed, the resolve-then-allow path is back for an unlisted internal-looking name.
    asked.length = 0;
    set("10.0.0.0/8");
    expect(await outboundUrlRefusal("https://tracker.internal/", { resolve: spy })).toBeNull();
    expect(await outboundUrlRefusal("https://jira.corp/", { resolve: spy })).toBeNull();
    expect(asked).toEqual(["tracker.internal", "jira.corp"]);
  });

  test("a loopback name and codecast's own host are refused as URL hosts by name, with no lookup, whatever is listed", async () => {
    const asked: string[] = [];
    const spy: Resolver = async (host) => { asked.push(host); return ["10.0.0.5"]; };
    for (const listed of ["10.0.0.0/8", "10.0.0.0/8,kaneo.lan", "10.0.0.0/8,localhost,localhost6,a.localhost,localhost.localdomain,localhost6.localdomain6,convex.codecast.sh"]) {
      set(listed);
      for (const name of ["localhost", "LOCALHOST", "Localhost.", "a.localhost", "A.B.LocalHost.", "localhost.localdomain", "LocalHost.LocalDomain.", "ip6-localhost", "ip6-loopback", "localhost4", "localhost6", "localhost4.localdomain4", "localhost6.localdomain6", "convex.codecast.sh", "api.convex.codecast.sh"]) {
        expect(await outboundUrlRefusal(`https://${name}/`, { resolve: spy }), `${listed} ${name}`).not.toBeNull();
      }
      expect(asked, listed).toEqual([]);
    }
    // Names that only contain the word are ordinary names and are still judged by what they resolve to.
    set("10.0.0.0/8");
    expect(await outboundUrlRefusal("https://localhost-proxy.lan/", { resolve: spy })).toBeNull();
    expect(await outboundUrlRefusal("https://jira.corp/", { resolve: spy })).toBeNull();
    expect(asked).toEqual(["localhost-proxy.lan", "jira.corp"]);
  });

  test("a host with an empty label is refused whatever is listed, so it cannot dodge the own-host or internal-name checks", async () => {
    const savedEnv = process.env.CONVEX_CLOUD_ORIGIN;
    process.env.CONVEX_CLOUD_ORIGIN = "https://convex-backend.internal";
    try {
      set("10.0.0.0/8,kaneo.lan");
      for (const url of ["https://convex.codecast.sh../x", "https://convex-backend.internal../x", "https://tracker.internal../x", "https://kaneo.lan../x", "https://a..example.com/"]) {
        expect(await outboundUrlRefusal(url, { resolve: dns({ "convex.codecast.sh..": ["10.0.0.5"], "convex-backend.internal..": ["10.0.0.5"], "tracker.internal..": ["10.0.0.5"], "kaneo.lan..": ["10.0.0.5"], "a..example.com": PUBLIC }) }), url).not.toBeNull();
      }
      // One trailing dot is the same name: still the own host, still refused.
      expect(await outboundUrlRefusal("https://convex.codecast.sh./x", { resolve: dns({ "convex.codecast.sh": PUBLIC }) })).not.toBeNull();
    } finally {
      if (savedEnv === undefined) delete process.env.CONVEX_CLOUD_ORIGIN;
      else process.env.CONVEX_CLOUD_ORIGIN = savedEnv;
    }
  });

  test("IPv4 loopback and 0.0.0.0/8 cannot be listed, as ranges, literals or mapped, and are named in the warning", async () => {
    for (const entry of ["127.0.0.0/8", "127.0.0.1", "127.0.0.1/32", "127.1.2.3/24", "0.0.0.0/8", "0.1.2.3", "0.0.0.0/32", "::ffff:127.0.0.1", "::ffff:7f00:0/104", "::ffff:0.0.0.0/104", "64:ff9b::7f00:1", "2002:7f00::/24", "::1"]) {
      const p = parseAllowedPrivateHosts(entry);
      expect(p.entries, entry).toEqual([]);
      expect(p.ignored, entry).toEqual([entry]);
    }
    for (const entry of ["126.0.0.0/8", "128.0.0.0/8", "10.0.0.0/8", "1.0.0.0/8", "::ffff:10.0.0.0/104"]) {
      expect(parseAllowedPrivateHosts(entry).entries, entry).toEqual([entry]);
    }
    set("127.0.0.0/8,0.0.0.0/8,127.0.0.1,10.0.0.0/8");
    for (const url of ["https://127.0.0.1", "https://127.1.2.3", "https://0.0.0.0", "https://0.1.2.3", "https://[::ffff:127.0.0.1]", "https://[::1]"]) {
      expect(await outboundUrlRefusal(url, { resolve: dns({}) }), url).not.toBeNull();
    }
    expect(await outboundUrlRefusal("https://10.1.1.1", { resolve: dns({}) })).toBeNull();
    expect(await outboundUrlRefusal("https://tracker.example.com", { resolve: dns({ "tracker.example.com": ["127.0.0.1"] }) })).not.toBeNull();
    // A broader range that merely holds loopback is refused by the floor already, and /8 neighbours stay fine.
    expect(parseAllowedPrivateHosts("0.0.0.0/4").ignored).toEqual(["0.0.0.0/4"]);
  });

  test("IPv6: a listed range, a listed literal, and a name that resolves into it", async () => {
    set("fd12:3456::/32,[fd99::7]");
    expect(await outboundUrlRefusal("https://[fd12:3456:1::1]", { resolve: dns({}) })).toBeNull();
    expect(await outboundUrlRefusal("https://[fd99::7]", { resolve: dns({}) })).toBeNull();
    expect(await outboundUrlRefusal("https://[fd99::8]", { resolve: dns({}) })).not.toBeNull();
    expect(await outboundUrlRefusal("https://kaneo.example.com", { resolve: dns({ "kaneo.example.com": ["fd12:3456:abcd::2"] }) })).toBeNull();
    expect(await outboundUrlRefusal("https://kaneo.example.com", { resolve: dns({ "kaneo.example.com": ["fd12:3457::2"] }) })).not.toBeNull();
  });

  test("a public name resolving to a private address is refused unless its address or its name is listed", async () => {
    const table = { "kaneo.example.com": ["10.60.0.4"] };
    set(undefined);
    expect(await outboundUrlRefusal("https://kaneo.example.com", { resolve: dns(table) })).not.toBeNull();
    set("10.61.0.0/16");
    expect(await outboundUrlRefusal("https://kaneo.example.com", { resolve: dns(table) })).not.toBeNull();
    set("10.60.0.4");
    expect(await outboundUrlRefusal("https://kaneo.example.com", { resolve: dns(table) })).toBeNull();
    set("kaneo.example.com");
    expect(await outboundUrlRefusal("https://kaneo.example.com", { resolve: dns(table) })).toBeNull();
  });

  test("https only still holds for an allowed host", async () => {
    set("kaneo.lan,10.50.0.0/16");
    expect(await outboundUrlRefusal("http://kaneo.lan", { resolve: dns({}) })).not.toBeNull();
    expect(await outboundUrlRefusal("http://10.50.0.1", { resolve: dns({}) })).not.toBeNull();
  });

  test("a redirect from an allowed host is an error, to another host or back into the allowed range", async () => {
    set("kaneo.lan,10.50.0.0/16");
    for (const [url, to] of [["https://kaneo.lan/a", "https://kaneo.lan/b"], ["https://kaneo.lan/a", "https://169.254.169.254/latest"], ["https://10.50.0.1/a", "https://10.50.0.2/a"], ["https://10.50.0.1/a", "https://evil.example.com/"]]) {
      const seen: string[] = [];
      const fetch = async (u: string) => { seen.push(u); return new Response(null, { status: 302, headers: { location: to } }); };
      const err = await guardedRequest(url, { headers: { Authorization: "Bearer s3cret" } }, { fetch, resolve: dns({}) }).catch((e) => e);
      expect(err, url).toBeInstanceOf(OutboundUrlError);
      expect(err.message).toContain("redirect");
      expect(err.message).not.toContain("s3cret");
      expect(seen, url).toEqual([url]);
    }
  });

  test("the guard is checked again on every request: a listing removed between two calls refuses the second", async () => {
    set("kaneo.lan");
    const fetch = async () => new Response("{}");
    await guardedRequest("https://kaneo.lan/a", {}, { fetch, resolve: dns({}) });
    set(undefined);
    await expect(guardedRequest("https://kaneo.lan/a", {}, { fetch, resolve: dns({}) })).rejects.toBeInstanceOf(OutboundUrlError);
  });
});

describe("nothing in the app can widen the refusal", () => {
  test("only the allowlist module reads the variable", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const root = join(import.meta.dir, "..");
    const files = (readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts") && !f.includes("_generated") && !/\.test\.ts$/.test(f));
    const readers = files.filter((f) => readFileSync(join(root, f), "utf8").match(/ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS|ALLOWED_PRIVATE_HOSTS_ENV/));
    expect(readers).toEqual(["lib/privateHostAllowlist.ts"]);
  }, 120_000);

  test("a connection's own settings carry no allowance: input naming one is not read", async () => {
    const { parseEndpointInput } = await import("./issueEndpoint");
    const r = parseEndpointInput({ base_url: "https://10.0.0.1", allow_private: true, headers: {} } as any);
    expect(r).toEqual({ ok: true, endpoint: { base_url: "https://10.0.0.1" } });
    // Saving it still goes through the guard, which refuses the address while the variable is unset.
    delete process.env[ALLOWED_PRIVATE_HOSTS_ENV];
    expect(await outboundUrlRefusal("https://10.0.0.1", { resolve: dns({}) })).not.toBeNull();
  });
});
