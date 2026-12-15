import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ALLOWED_PRIVATE_HOSTS_ENV, operatorPrivateHostPolicy, parseAllowedPrivateHosts } from "./privateHostAllowlist";
import { OutboundUrlError, guardedRequest, outboundUrlRefusal } from "./outboundUrlGuard";
import type { Resolver } from "./guardedFetch";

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
    expect(parseAllowedPrivateHosts(" Kaneo.LAN , 10.0.0.0/8,kaneo.lan,fd00::/8 ").entries).toEqual(["kaneo.lan", "10.0.0.0/8", "fd00::/8"]);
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
    expect(policy.allows("fd12:3456:789a::1")).toBe(true);
    expect(policy.allows("fd12:3456:789a:ffff:ffff:ffff:ffff:ffff")).toBe(true);
    expect(policy.allows("x.example.com", "fd12:3456:789a:1::9")).toBe(true);
    expect(policy.allows("fd00::5")).toBe(true);
    expect(policy.allows("fd00:0:0:0:0:0:0:5")).toBe(true);
    expect(policy.allows("::1")).toBe(true);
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
    expect(parseAllowedPrivateHosts("::ffff:0:0/96").policy.allows("x.example.com", "::ffff:10.1.1.1")).toBe(true);
    expect(parseAllowedPrivateHosts("fd00::/8").policy.allows("x.example.com", "10.1.1.1")).toBe(false);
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

  test("a value of only invalid entries is warned about and allows nothing", () => {
    process.env[ALLOWED_PRIVATE_HOSTS_ENV] = "0.0.0.0/0";
    expect(operatorPrivateHostPolicy().allows("127.0.0.1")).toBe(false);
    expect(warned.join("\n")).toContain("0.0.0.0/0");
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
    expect(await outboundUrlRefusal("https://tracker.example.com", { resolve: dns({ "tracker.example.com": ["127.0.0.1"] }) })).toBeNull();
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

  test("an internal-only name is not allowed by a CIDR alone: only a public resolver is asked, and it cannot answer for it", async () => {
    set("10.50.0.0/16");
    expect(await outboundUrlRefusal("https://kaneo.lan", { resolve: dns({ "kaneo.lan": ["10.50.0.4"] }) })).not.toBeNull();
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
  });

  test("a connection's own settings carry no allowance: input naming one is not read", async () => {
    const { parseEndpointInput } = await import("./issueEndpoint");
    const r = parseEndpointInput({ base_url: "https://10.0.0.1", allow_private: true, headers: {} } as any);
    expect(r).toEqual({ ok: true, endpoint: { base_url: "https://10.0.0.1" } });
    // Saving it still goes through the guard, which refuses the address while the variable is unset.
    delete process.env[ALLOWED_PRIVATE_HOSTS_ENV];
    expect(await outboundUrlRefusal("https://10.0.0.1", { resolve: dns({}) })).not.toBeNull();
  });
});
