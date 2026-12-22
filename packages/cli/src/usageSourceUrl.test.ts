import { describe, expect, test } from "bun:test";
import { checkUsageSourceUrl, isLoopbackHostname } from "./usageSourceUrl";

const ok = (u: string) => checkUsageSourceUrl(u).ok;
const reason = (u: unknown) => {
  const r = checkUsageSourceUrl(u);
  return r.ok ? null : r.reason;
};

describe("checkUsageSourceUrl", () => {
  test("https is allowed for any host and port, with a path", () => {
    for (const u of ["https://usage.example.com/v1", "https://usage.example.com:8443/usage.json", "https://10.1.2.3/u", "https://[2001:db8::1]/u"]) expect(ok(u)).toBe(true);
  });

  test("http is allowed for a literal loopback host only", () => {
    for (const u of ["http://localhost/usage", "http://localhost:8787/usage", "http://127.0.0.1:9000/u", "http://127.8.9.10/u", "http://[::1]:9000/u"]) expect(ok(u)).toBe(true);
    // The URL parser spells a numeric loopback its canonical way, and that spelling is what is judged.
    expect(ok("http://127.1/u")).toBe(true);
    expect(ok("http://2130706433/u")).toBe(true);
  });

  test("a hostname never earns loopback by what it resolves to: http to such a name is refused", () => {
    // localtest.me, lvh.me and nip.io names resolve to 127.0.0.1. DNS can answer otherwise on the next poll.
    for (const u of ["http://localtest.me/u", "http://lvh.me/u", "http://127.0.0.1.nip.io/u", "http://localhost.example.com/u", "http://foo.localhost/u", "http://localhost./u", "http://127.0.0.1.evil.com/u"]) {
      expect(reason(u)).toContain("http is only allowed for localhost");
    }
    // https to the same names is fine: the certificate still names the host the key goes to.
    expect(ok("https://localtest.me/u")).toBe(true);
  });

  test("other http hosts and other loopback-looking addresses are refused", () => {
    for (const u of ["http://example.com/u", "http://192.168.1.5/u", "http://0.0.0.0/u", "http://[::ffff:127.0.0.1]/u", "http://[::2]/u", "http://10.0.0.1/u"]) expect(ok(u)).toBe(false);
    expect(isLoopbackHostname("localhost")).toBe(true);
    expect(isLoopbackHostname("128.0.0.1")).toBe(false);
  });

  test("other schemes are refused", () => {
    for (const u of ["ftp://example.com/u", "file:///etc/passwd", "ws://localhost/u", "javascript:alert(1)", "data:text/plain,hi"]) expect(ok(u)).toBe(false);
  });

  test("credentials in the URL are refused, whatever their shape, and the refusal does not repeat the URL", () => {
    const pw = ["zq", "xv", "7731"].join("");
    const shapes = [`https://user:${pw}@example.com/u`, `https://token@example.com/u`, `https://@example.com/u`, `https://:@example.com/u`, `http://user:${pw}@localhost/u`, `https://example.com\\@evil.example/u`, `https:user@example.com/u`];
    for (const u of shapes) {
      const r = reason(u);
      expect(r).toContain("credentials");
      expect(r).not.toContain(pw);
      expect(r).not.toContain("example.com");
    }
  });

  test("a query or a fragment is refused, so a key cannot ride in the URL", () => {
    for (const u of ["https://example.com/u?token=abc", "https://example.com/u?", "https://example.com/u#frag", "http://localhost/u?x=1"]) expect(reason(u)).toContain("query or a fragment");
  });

  test("not a string, empty, padded, with spaces or controls, or too long is refused", () => {
    for (const u of [undefined, null, 5, {}, "", " https://example.com/u", "https://example.com/u ", "https://exa mple.com/u", "https://example.com/\nu", "not a url", "https://", "https://" + "a".repeat(2100)]) {
      expect(ok(u as string)).toBe(false);
    }
  });
});
