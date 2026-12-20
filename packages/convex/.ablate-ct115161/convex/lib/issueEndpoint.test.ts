import { describe, expect, test } from "bun:test";
import {
  endpointRequest,
  parseEndpointInput,
  parseStoredEndpoint,
  scrubEndpoint,
  serializeEndpoint,
} from "./issueEndpoint";
import { OutboundUrlError, outboundUrlRefusal } from "./outboundUrlGuard";

const PUBLIC = ["93.184.216.34"];
const resolve = async (host: string) => (host === "tracker.example.com" ? PUBLIC : host === "evil.example.com" ? ["10.0.0.9"] : []);

describe("parseEndpointInput", () => {
  test("nothing typed means no custom endpoint", () => {
    expect(parseEndpointInput({})).toEqual({ ok: true, endpoint: null });
    expect(parseEndpointInput({ base_url: "  ", headers: {} })).toEqual({ ok: true, endpoint: null });
  });

  test("a base url is normalized and headers are kept as typed", () => {
    const r = parseEndpointInput({ base_url: "https://tracker.example.com/api/", headers: { "CF-Access-Client-Id": " abc.access ", "X-Org": "7" } });
    expect(r).toEqual({ ok: true, endpoint: { base_url: "https://tracker.example.com/api", headers: { "CF-Access-Client-Id": "abc.access", "X-Org": "7" } } });
  });

  test("headers without a base url are refused, so a vendor's own host is never sent a self-hosted tracker's credential", () => {
    const r = parseEndpointInput({ headers: { "CF-Access-Client-Secret": "s3cr3t-value" } });
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toContain("base URL");
    expect(parseEndpointInput({ base_url: "  ", headers: { "X-Org": "7" } }).ok).toBe(false);
    // A stored blob of that shape is no endpoint either.
    expect(parseStoredEndpoint(JSON.stringify({ headers: { "X-Org": "7" } }))).toBeNull();
  });

  test("a bad base url is refused with its own reason", () => {
    for (const base_url of ["http://tracker.example.com", "https://u:p@tracker.example.com", "tracker.example.com"]) {
      const r = parseEndpointInput({ base_url });
      expect(r.ok).toBe(false);
    }
  });

  test("header names must be tokens, and a value must be one printable line", () => {
    for (const headers of [
      { "bad name": "x" }, { "bad:name": "x" }, { "": "x" }, { "é": "x" }, { "X-A": "line\nbreak" }, { "X-A": "cr\rhere" },
      { "X-A": "nul\u0000" }, { "X-A": "del\u007f" }, { "X-A": "tab\there" }, { "X-A": "" }, { "X-A": "   " }, { "X-A": "é" },
    ]) {
      expect(parseEndpointInput({ headers }).ok, JSON.stringify(headers)).toBe(false);
    }
  });

  test("headers codecast or the transport own are refused, by name and in any case", () => {
    for (const name of ["Host", "host", "AUTHORIZATION", "Content-Type", "Content-Length", "Accept", "Connection", "Transfer-Encoding", "Upgrade", "TE", "Keep-Alive", "Trailer", "Expect", "Proxy-Authorization", "Proxy-Connection", "Proxy-Whatever"]) {
      const r = parseEndpointInput({ headers: { [name]: "x" } });
      expect(r.ok, name).toBe(false);
    }
  });

  test("the same header twice in different case is refused", () => {
    expect(parseEndpointInput({ headers: { "X-Org": "1", "x-org": "2" } }).ok).toBe(false);
  });

  test("limits: header count, name length, value length", () => {
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`X-H${i}`, "v"]));
    expect(parseEndpointInput({ headers: many }).ok).toBe(false);
    expect(parseEndpointInput({ headers: { ["X".repeat(65)]: "v" } }).ok).toBe(false);
    expect(parseEndpointInput({ headers: { "X-A": "v".repeat(2049) } }).ok).toBe(false);
  });

  test("an error never repeats a header value", () => {
    const r = parseEndpointInput({ headers: { "X-Key": "s3cr3t\nvalue" } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).not.toContain("s3cr3t");
    const h = parseEndpointInput({ headers: { Host: "s3cr3t-value" } });
    if (!h.ok) expect(h.error).not.toContain("s3cr3t");
  });
});

describe("stored form", () => {
  test("serialize and parse round trip", () => {
    const endpoint = { base_url: "https://tracker.example.com/api", headers: { "X-Org": "7" } };
    expect(parseStoredEndpoint(serializeEndpoint(endpoint))).toEqual(endpoint);
  });

  test("garbage in storage reads as no endpoint, never as a partial one", () => {
    for (const raw of ["", "not json", "[]", "null", '{"base_url":5}', '{"headers":{"X":1}}', '{"base_url":"http://tracker.example.com"}']) {
      expect(parseStoredEndpoint(raw), raw).toBeNull();
    }
  });
});

describe("scrubEndpoint", () => {
  const endpoint = { base_url: "https://tracker.example.com/api", headers: { "X-Key": "abc123secret", "X-Org": "7" } };

  test("removes the base url, its host and each header value", () => {
    const text = "POST https://tracker.example.com/api/tasks failed at tracker.example.com: echoed X-Key abc123secret";
    const out = scrubEndpoint(text, endpoint);
    expect(out).not.toContain("tracker.example.com");
    expect(out).not.toContain("abc123secret");
  });

  test("removes extra secrets named by the caller, such as the token", () => {
    expect(scrubEndpoint("Bearer tok_1234567890 rejected", undefined, ["tok_1234567890"])).toBe("Bearer [redacted] rejected");
  });

  test("a header value that contains the host is redacted whole, not half", () => {
    const withHost = { base_url: "https://tracker.example.com/api", headers: { "X-Key": "abc.tracker.example.com-secret" } };
    const out = scrubEndpoint("echoed abc.tracker.example.com-secret at https://tracker.example.com/api/x", withHost);
    expect(out).not.toContain("secret");
    expect(out).not.toContain("abc.");
    expect(out).not.toContain("tracker.example.com");
    expect(out).toBe("echoed [redacted] at [endpoint]/x");
  });

  test("a secret that contains another secret, and an address inside a secret, are each redacted whole", () => {
    const e = { base_url: "https://t.example.com", headers: { A: "tok-1234", B: "tok-1234-longer-t.example.com" } };
    expect(scrubEndpoint("x tok-1234-longer-t.example.com y tok-1234 z t.example.com", e)).toBe("x [redacted] y [redacted] z [endpoint]");
  });

  test("needles that overlap without one containing the other are redacted as one span", () => {
    const e = { base_url: "https://api.example.com", headers: { "X-Key": "example.com-SECRETKEY" } };
    const out = scrubEndpoint("see api.example.com-SECRETKEY", e);
    expect(out).not.toContain("SECRETKEY");
    expect(out).toBe("see [redacted]");
    expect(scrubEndpoint("x tokABCtok", undefined, ["tokABC", "ABCtok"])).toBe("x [redacted]");
    // Spans that only touch are one span too.
    expect(scrubEndpoint("x tokABCABCtok", undefined, ["tokABC", "ABCtok"])).toBe("x [redacted]");
  });

  test("an address is matched whatever its case, a secret only as typed", () => {
    expect(scrubEndpoint("host API.EXAMPLE.COM failed", { base_url: "https://api.example.com" })).toBe("host [endpoint] failed");
    expect(scrubEndpoint("see HTTPS://API.Example.com/x", { base_url: "https://api.example.com" })).toBe("see [endpoint]/x");
    const value = ["Mixed", "Case", "Value1"].join("");
    const e = { headers: { "X-Key": value } };
    expect(scrubEndpoint(`echo ${value.toLowerCase()}`, e)).toBe(`echo ${value.toLowerCase()}`);
    expect(scrubEndpoint(`echo ${value}`, e)).toBe("echo [redacted]");
  });

  test("a short header value is not scrubbed, so ordinary words survive, while the token and the address keep the low floor", () => {
    const e = { base_url: "https://api.example.com", headers: { "X-Key": "key" } };
    expect(scrubEndpoint("the keys were refused", e)).toBe("the keys were refused");
    expect(scrubEndpoint("12345678 rejected", { headers: { "X-Key": "12345678" } })).toBe("[redacted] rejected");
    expect(scrubEndpoint("1234567 rejected", { headers: { "X-Key": "1234567" } })).toBe("1234567 rejected");
    expect(scrubEndpoint("token abc rejected", undefined, ["abc"])).toBe("token [redacted] rejected");
    expect(scrubEndpoint("at t.io failed", { base_url: "https://t.io" })).toBe("at [endpoint] failed");
  });

  test("regex characters in a secret are literal", () => {
    expect(scrubEndpoint("a.*+?b and aXb", undefined, ["a.*+?b"])).toBe("[redacted] and aXb");
  });

  test("leaves very short values alone, so a lone digit does not eat the message", () => {
    expect(scrubEndpoint("org 7 not found", endpoint)).toBe("org 7 not found");
  });

  test("a message with nothing to hide is returned as it was", () => {
    expect(scrubEndpoint("Linear API 401", undefined)).toBe("Linear API 401");
  });
});

describe("endpointRequest", () => {
  function recorder(answer: () => Response = () => new Response('{"ok":true}')) {
    const seen: { url: string; init: RequestInit }[] = [];
    return { seen, fetch: async (url: string, init: RequestInit) => { seen.push({ url, init }); return answer(); } };
  }
  const endpoint = { base_url: "https://tracker.example.com/api", headers: { "X-Org": "7", "CF-Access-Client-Id": "abc" } };

  test("a custom base url takes the path, carries the custom headers, and the provider's own headers win", async () => {
    const r = recorder();
    await endpointRequest({ defaultBase: "https://default.example.com", endpoint, path: "/tasks", init: { method: "POST", headers: { Authorization: "Bearer t", "X-Org": "mine" } }, fetch: r.fetch, resolve });
    expect(r.seen[0].url).toBe("https://tracker.example.com/api/tasks");
    expect(r.seen[0].init.headers).toEqual({ "X-Org": "mine", "CF-Access-Client-Id": "abc", Authorization: "Bearer t" });
    expect(r.seen[0].init.redirect).toBe("manual");
  });

  test("a custom base url is guarded on every request", async () => {
    const r = recorder();
    await expect(endpointRequest({ defaultBase: "https://d.example.com", endpoint: { base_url: "https://evil.example.com" }, path: "/x", init: {}, fetch: r.fetch, resolve })).rejects.toBeInstanceOf(OutboundUrlError);
    expect(r.seen).toEqual([]);
  });

  test("a refusal at request time names no address the name resolved to, while the save-time check still does", async () => {
    // DNS can change after a connection is saved. The message reaches last_error, which the whole team reads.
    const r = recorder();
    const refused = await endpointRequest({ defaultBase: "https://d.example.com", endpoint: { base_url: "https://evil.example.com" }, path: "/x", init: {}, fetch: r.fetch, resolve }).catch((e) => e);
    expect(refused).toBeInstanceOf(OutboundUrlError);
    expect(refused.message).not.toContain("10.0.0.9");
    expect(refused.message).toContain("private address");
    const odd = await endpointRequest({ defaultBase: "https://d.example.com", endpoint: { base_url: "https://evil.example.com" }, path: "/x", init: {}, fetch: r.fetch, resolve: async () => ["not-an-ip"] }).catch((e) => e);
    expect(odd.message).not.toContain("not-an-ip");
    // Saving is the admin's own action and keeps the detail.
    expect(await outboundUrlRefusal("https://evil.example.com", { resolve })).toContain("10.0.0.9");
  });

  test("a redirect from a custom base url is an error", async () => {
    const r = recorder(() => new Response(null, { status: 302, headers: { location: "https://elsewhere.example.com" } }));
    await expect(endpointRequest({ defaultBase: "https://d.example.com", endpoint, path: "/x", init: {}, fetch: r.fetch, resolve })).rejects.toThrow("redirect");
  });

  test("errors name neither the base url nor a header value", async () => {
    for (const fetch of [async () => { throw new Error("boom"); }]) {
      const err = await endpointRequest({ defaultBase: "https://d.example.com", endpoint, path: "/x", init: {}, fetch, resolve }).catch((e) => e);
      expect(err.message).not.toContain("tracker.example.com");
    }
    const refused = await endpointRequest({ defaultBase: "https://d.example.com", endpoint: { base_url: "https://evil.example.com/api", headers: { "X-Key": "abc123secret" } }, path: "/x", init: {}, fetch: recorder().fetch, resolve }).catch((e) => e);
    expect(refused.message).not.toContain("evil.example.com");
    expect(refused.message).not.toContain("abc123secret");
  });

  test("without a custom base url the default endpoint is called as before, unguarded, with redirects as fetch does them", async () => {
    const r = recorder();
    await endpointRequest({ defaultBase: "https://api.example.com", endpoint: undefined, path: "/v1/x", init: { method: "GET", headers: { Authorization: "Bearer t" } }, fetch: r.fetch, resolve: async () => { throw new Error("must not resolve"); } });
    expect(r.seen[0]).toEqual({ url: "https://api.example.com/v1/x", init: { method: "GET", headers: { Authorization: "Bearer t" } } });
  });

  test("the provider's own headers survive whatever shape they come in: Headers, pairs or a plain object", async () => {
    for (const own of [
      new Headers({ Authorization: "Bearer t", "X-Org": "mine" }),
      [["Authorization", "Bearer t"], ["X-Org", "mine"]] as [string, string][],
      { Authorization: "Bearer t", "X-Org": "mine" },
    ]) {
      const r = recorder();
      await endpointRequest({ defaultBase: "https://d.example.com", endpoint, path: "/x", init: { headers: own }, fetch: r.fetch, resolve });
      const sent = new Headers(r.seen[0].init.headers as HeadersInit);
      expect(sent.get("authorization")).toBe("Bearer t");
      // The provider's value wins over the custom header of the same name, and the other custom header rides along.
      expect(sent.get("x-org")).toBe("mine");
      expect(sent.get("cf-access-client-id")).toBe("abc");
    }
  });

  test("headers with no base url are never forwarded to the provider's own host, even if such an endpoint reaches the sender", async () => {
    const r = recorder();
    await endpointRequest({ defaultBase: "https://api.example.com", endpoint: { headers: { "CF-Access-Client-Secret": "s3cr3t-value" } }, path: "/v1/x", init: { headers: { Authorization: "Bearer t" } }, fetch: r.fetch });
    expect(r.seen[0]).toEqual({ url: "https://api.example.com/v1/x", init: { headers: { Authorization: "Bearer t" } } });
    expect(JSON.stringify(r.seen[0])).not.toContain("s3cr3t-value");
  });

  test("a plain header object keeps its own spelling, as before", async () => {
    const r = recorder();
    await endpointRequest({ defaultBase: "https://d.example.com", endpoint, path: "/x", init: { headers: { Authorization: "Bearer t" } }, fetch: r.fetch, resolve });
    expect(Object.keys(r.seen[0].init.headers as object)).toContain("Authorization");
  });

  test("a path must stay on the base: it starts with one slash and carries no host", async () => {
    const r = recorder();
    for (const path of ["tasks", "//evil.example.com/x", "https://evil.example.com/x", "/ok/../../x\n"]) {
      await expect(endpointRequest({ defaultBase: "https://d.example.com", endpoint, path, init: {}, fetch: r.fetch, resolve }), path).rejects.toThrow("path");
    }
    expect(r.seen).toEqual([]);
  });
});
