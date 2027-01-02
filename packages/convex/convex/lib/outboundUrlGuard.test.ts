import { describe, expect, test } from "bun:test";
import {
  OutboundUrlError,
  guardedRequest,
  normalizeOutboundBaseUrl,
  outboundUrlRefusal,
  type PrivateHostPolicy,
} from "./outboundUrlGuard";
import type { Resolver } from "./guardedFetch";

const dns = (table: Record<string, string[] | null>): Resolver => async (host) => (host in table ? table[host] : []);
const PUBLIC = ["93.184.216.34"];

test("the key service's hosts are refused, whatever address or name the operator listed", async () => {
  for (const policy of [undefined, { allows: () => false, admitsResolved: true }]) {
    expect(await outboundUrlRefusal("https://kms.us-east-1.amazonaws.com/", { resolve: async () => ["52.94.0.1"], policy })).toContain("is a key service");
  }
});

describe("normalizeOutboundBaseUrl", () => {
  test("keeps an https origin and path, without the trailing slash", () => {
    expect(normalizeOutboundBaseUrl("https://kaneo.example.com/")).toEqual({ ok: true, url: "https://kaneo.example.com" });
    expect(normalizeOutboundBaseUrl("  https://tracker.example.com/api/v2//  ")).toEqual({ ok: true, url: "https://tracker.example.com/api/v2" });
    expect(normalizeOutboundBaseUrl("https://tracker.example.com:8443/x")).toEqual({ ok: true, url: "https://tracker.example.com:8443/x" });
  });

  test("refuses anything that is not plain https", () => {
    for (const raw of ["http://tracker.example.com", "ftp://tracker.example.com", "javascript:alert(1)", "//tracker.example.com", "tracker.example.com", "", "   ", "not a url"]) {
      expect(normalizeOutboundBaseUrl(raw).ok).toBe(false);
    }
  });

  test("refuses credentials, a query and a fragment, since a person's secret could ride in them", () => {
    for (const raw of ["https://user:pw@tracker.example.com", "https://user@tracker.example.com", "https://tracker.example.com/?token=abc", "https://tracker.example.com/#frag"]) {
      expect(normalizeOutboundBaseUrl(raw).ok).toBe(false);
    }
  });

  test("a refusal never repeats the typed value", () => {
    const r = normalizeOutboundBaseUrl("https://user:hunter2@tracker.example.com");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).not.toContain("hunter2");
  });

  test("refuses an over-long value", () => {
    expect(normalizeOutboundBaseUrl(`https://tracker.example.com/${"a".repeat(600)}`).ok).toBe(false);
  });
});

describe("outboundUrlRefusal: literal hosts", () => {
  const refused = async (url: string) => outboundUrlRefusal(url, { resolve: dns({}) });

  test("loopback in every spelling", async () => {
    for (const url of [
      "https://127.0.0.1", "https://127.1.2.3:8443", "https://localhost", "https://LOCALHOST.", "https://foo.localhost",
      "https://[::1]", "https://[0:0:0:0:0:0:0:1]", "https://0.0.0.0", "https://[::]",
      "https://2130706433", "https://0x7f000001", "https://0x7f.0.0.1", "https://017700000001",
    ]) {
      expect(await refused(url), url).not.toBeNull();
    }
  });

  test("private IPv4 ranges", async () => {
    for (const url of ["https://10.0.0.1", "https://10.255.255.255", "https://172.16.0.1", "https://172.31.255.254", "https://192.168.1.10", "https://100.64.0.1", "https://100.127.255.255"]) {
      expect(await refused(url), url).not.toBeNull();
    }
  });

  test("the neighbours of private ranges stay public", async () => {
    for (const url of ["https://172.15.0.1", "https://172.32.0.1", "https://100.63.0.1", "https://100.128.0.1", "https://11.0.0.1", "https://9.255.255.255"]) {
      expect(await refused(url), url).toBeNull();
    }
  });

  test("link-local and cloud metadata addresses", async () => {
    for (const url of ["https://169.254.169.254", "https://169.254.0.1", "https://[fe80::1]", "https://[fe80::abcd:1%25eth0]", "https://[fd00:ec2::254]", "https://192.0.0.192", "https://100.100.100.200"]) {
      expect(await refused(url), url).not.toBeNull();
    }
  });

  test("IPv4 carried inside IPv6", async () => {
    for (const url of [
      "https://[::ffff:127.0.0.1]", "https://[::ffff:7f00:1]", "https://[::ffff:10.0.0.1]", "https://[::ffff:a00:1]", "https://[::ffff:169.254.169.254]",
      "https://[64:ff9b::7f00:1]", "https://[64:ff9b::10.0.0.1]", "https://[2002:7f00:1::]", "https://[2002:a9fe:a9fe::1]", "https://[::127.0.0.1]",
    ]) {
      expect(await refused(url), url).not.toBeNull();
    }
    expect(await refused("https://[::ffff:93.184.216.34]")).toBeNull();
    expect(await refused("https://[2606:4700:4700::1111]")).toBeNull();
  });

  test("names only an internal resolver answers", async () => {
    for (const url of ["https://postgres", "https://convex-backend:3210", "https://tracker.internal", "https://tracker.local", "https://tracker.lan", "https://nas.home.arpa", "https://wiki.corp", "https://intranet"]) {
      expect(await refused(url), url).not.toBeNull();
    }
  });

  test("a public ip literal needs no lookup", async () => {
    expect(await outboundUrlRefusal("https://93.184.216.34", { resolve: async () => { throw new Error("must not resolve"); } })).toBeNull();
  });

  test("anything but https is refused here too, so a request cannot downgrade", async () => {
    expect(await refused("http://tracker.example.com")).not.toBeNull();
    expect(await refused("wss://tracker.example.com")).not.toBeNull();
    expect(await refused("file:///etc/passwd")).not.toBeNull();
    expect(await refused("nonsense")).not.toBeNull();
  });
});

describe("outboundUrlRefusal: names that resolve", () => {
  test("a public name is allowed", async () => {
    expect(await outboundUrlRefusal("https://kaneo.example.com/x", { resolve: dns({ "kaneo.example.com": PUBLIC }) })).toBeNull();
  });

  test("a public name resolving to any private, loopback, link-local or mapped address is refused", async () => {
    for (const addrs of [["10.0.0.5"], ["127.0.0.1"], ["169.254.169.254"], [...PUBLIC, "192.168.0.9"], ["::1"], ["fe80::1"], ["fd00::1"], ["::ffff:10.1.2.3"], ["::ffff:7f00:1"]]) {
      const why = await outboundUrlRefusal("https://evil.example.com", { resolve: dns({ "evil.example.com": addrs }) });
      expect(why, addrs.join()).toContain("evil.example.com");
    }
  });

  test("a name that does not resolve, or that no resolver answered for, is refused, never fetched blind", async () => {
    expect(await outboundUrlRefusal("https://gone.example.com", { resolve: dns({}) })).toContain("does not resolve");
    expect(await outboundUrlRefusal("https://gone.example.com", { resolve: dns({ "gone.example.com": null }) })).toContain("could not be resolved");
  });

  test("the reason names the host and the address class, nothing else", async () => {
    const why = await outboundUrlRefusal("https://evil.example.com/secret/path?token=abc", { resolve: dns({ "evil.example.com": ["10.0.0.5"] }) });
    expect(why).not.toContain("secret");
    expect(why).not.toContain("token");
  });
});

describe("outboundUrlRefusal: the policy seam", () => {
  test("by default nothing private is allowed", async () => {
    expect(await outboundUrlRefusal("https://10.0.0.1", { resolve: dns({}) })).not.toBeNull();
  });

  test("a policy handed in is asked about a refused host, and its yes lets that host through", async () => {
    const asked: string[] = [];
    const policy: PrivateHostPolicy = { allows: (host) => { asked.push(host); return host === "10.0.0.7"; } };
    expect(await outboundUrlRefusal("https://10.0.0.7", { resolve: dns({}), policy })).toBeNull();
    expect(await outboundUrlRefusal("https://10.0.0.8", { resolve: dns({}), policy })).not.toBeNull();
    expect(asked).toEqual(["10.0.0.7", "10.0.0.8"]);
  });

  test("a policy is asked about the name first, then about each resolved address the checks refused", async () => {
    const asked: string[] = [];
    const policy: PrivateHostPolicy = { allows: (host, address) => { asked.push(`${host}>${address ?? ""}`); return address === "10.0.0.7"; } };
    expect(await outboundUrlRefusal("https://tracker.example.com", { resolve: dns({ "tracker.example.com": ["10.0.0.7"] }), policy })).toBeNull();
    expect(await outboundUrlRefusal("https://tracker.example.com", { resolve: dns({ "tracker.example.com": ["10.0.0.7", "10.0.0.8"] }), policy })).not.toBeNull();
    asked.length = 0;
    expect(await outboundUrlRefusal("https://tracker.example.com", { resolve: dns({ "tracker.example.com": PUBLIC }), policy })).toBeNull();
    expect(asked).toEqual(["tracker.example.com>"]);
  });

  test("a policy that lists a name lets it through without a lookup, since no public resolver answers for an internal name", async () => {
    const policy: PrivateHostPolicy = { allows: (host, address) => host === "kaneo.lan" && address === undefined };
    const never: Resolver = async () => { throw new Error("must not resolve"); };
    expect(await outboundUrlRefusal("https://kaneo.lan", { resolve: never, policy })).toBeNull();
    expect(await outboundUrlRefusal("https://other.lan", { resolve: dns({}), policy })).not.toBeNull();
  });
});

describe("guardedRequest", () => {
  function recorder(answer: (url: string) => Response | Promise<Response>) {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetch = async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return answer(url);
    };
    return { seen, fetch };
  }

  test("a public host is requested once, with redirects handed back and not followed", async () => {
    const r = recorder(() => new Response("{}", { status: 200 }));
    const res = await guardedRequest("https://kaneo.example.com/api/x", { method: "POST", body: "b", headers: { "X-Org": "1" } }, { fetch: r.fetch, resolve: dns({ "kaneo.example.com": PUBLIC }) });
    expect(res.status).toBe(200);
    expect(r.seen).toHaveLength(1);
    expect(r.seen[0].init).toMatchObject({ method: "POST", body: "b", redirect: "manual", headers: { "X-Org": "1" } });
  });

  test("the guard runs on every request, not once: a host that turns private is refused the second time", async () => {
    const table: Record<string, string[]> = { "kaneo.example.com": PUBLIC };
    const r = recorder(() => new Response("{}"));
    const opts = { fetch: r.fetch, resolve: async (h: string) => table[h] ?? [] };
    await guardedRequest("https://kaneo.example.com/a", {}, opts);
    table["kaneo.example.com"] = ["10.0.0.5"];
    await expect(guardedRequest("https://kaneo.example.com/a", {}, opts)).rejects.toBeInstanceOf(OutboundUrlError);
    expect(r.seen).toHaveLength(1);
  });

  test("a refused host is never requested", async () => {
    const r = recorder(() => new Response("{}"));
    for (const url of ["https://127.0.0.1/", "https://169.254.169.254/latest", "http://kaneo.example.com", "https://[::ffff:10.0.0.1]/"]) {
      await expect(guardedRequest(url, {}, { fetch: r.fetch, resolve: dns({ "kaneo.example.com": PUBLIC }) })).rejects.toBeInstanceOf(OutboundUrlError);
    }
    expect(r.seen).toEqual([]);
  });

  test("a redirect is an error, to another host or to the same one, and its target is not in the message", async () => {
    for (const to of ["https://other.example.com/x", "http://10.0.0.1/internal", "/relative/path?token=abc"]) {
      for (const status of [301, 302, 303, 307, 308]) {
        const r = recorder(() => new Response(null, { status, headers: { location: to } }));
        const err = await guardedRequest("https://kaneo.example.com/a", { headers: { Authorization: "Bearer s3cret" } }, { fetch: r.fetch, resolve: dns({ "kaneo.example.com": PUBLIC }) }).catch((e) => e);
        expect(err).toBeInstanceOf(OutboundUrlError);
        expect(err.message).toContain("redirect");
        expect(err.message).not.toContain(to);
        expect(err.message).not.toContain("s3cret");
        expect(r.seen).toHaveLength(1);
      }
    }
  });

  test("a response that is not a redirect passes through, 304 and errors included", async () => {
    for (const status of [204, 304, 400, 404, 500]) {
      const r = recorder(() => new Response(null, { status }));
      expect((await guardedRequest("https://kaneo.example.com/a", {}, { fetch: r.fetch, resolve: dns({ "kaneo.example.com": PUBLIC }) })).status).toBe(status);
    }
  });

  test("a network failure surfaces without the url's path or the headers", async () => {
    const fetch = async () => { throw new Error("connect ECONNREFUSED"); };
    const err = await guardedRequest("https://kaneo.example.com/secret/path", { headers: { "X-Key": "abc123" } }, { fetch, resolve: dns({ "kaneo.example.com": PUBLIC }) }).catch((e) => e);
    expect(err).toBeInstanceOf(OutboundUrlError);
    expect(err.message).toContain("kaneo.example.com");
    expect(err.message).not.toContain("secret/path");
    expect(err.message).not.toContain("abc123");
  });

  test("the policy given is the one every request uses", async () => {
    const r = recorder(() => new Response("{}"));
    const policy: PrivateHostPolicy = { allows: (host) => host === "10.0.0.7" };
    await guardedRequest("https://10.0.0.7/x", {}, { fetch: r.fetch, resolve: dns({}), policy });
    await expect(guardedRequest("https://10.0.0.8/x", {}, { fetch: r.fetch, resolve: dns({}), policy })).rejects.toBeInstanceOf(OutboundUrlError);
    expect(r.seen.map((s) => s.url)).toEqual(["https://10.0.0.7/x"]);
  });
});
