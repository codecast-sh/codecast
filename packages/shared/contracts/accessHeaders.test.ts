import { describe, expect, test } from "bun:test";
import { REDACTED, accessHeadersFor, headerNameError, originOf, redactAccessHeaders, validateAccessHeaders } from "./accessHeaders";

// Fake values, built at run time: no real token shape lives in the source.
const SECRET = ["fake", "secret", String(7 * 1000 + 123)].join("-");
const SERVER = "https://convex.example.com";
const PAIRS = [{ name: "CF-Access-Client-Id", value: "abc.access" }, { name: "CF-Access-Client-Secret", value: SECRET }];

describe("access header rules", () => {
  test("names the proxies use are fine, the ones Convex and the handshake own are refused", () => {
    for (const name of ["CF-Access-Client-Id", "P-Access-Token", "X-Custom_1"]) expect(headerNameError(name)).toBeNull();
    for (const name of ["Authorization", "COOKIE", "Host", "Sec-WebSocket-Key", "Content-Length"]) expect(headerNameError(name)).not.toBeNull();
  });

  test("validation trims, drops empty rows and refuses duplicates and control characters", () => {
    expect(validateAccessHeaders([{ name: " A ", value: " v " }, { name: "", value: "" }])).toEqual({ ok: true, headers: [{ name: "A", value: "v" }] });
    expect(validateAccessHeaders([{ name: "A", value: "1" }, { name: "a", value: "2" }]).ok).toBe(false);
    expect(validateAccessHeaders([{ name: "A", value: "x\r\nInjected: 1" }]).ok).toBe(false);
  });

  test("origin is scheme, host and port, with ws mapped to http and default ports dropped", () => {
    expect(originOf("wss://Convex.Example.com:443/api/1.30.0/sync")).toBe("https://convex.example.com");
    expect(originOf("http://host:8080/x")).toBe("http://host:8080");
    expect(originOf("https://user:pw@host/")).toBeNull();
    expect(originOf("ftp://host/")).toBeNull();
  });

  test("headers are returned for the exact origin only", () => {
    expect(accessHeadersFor(`${SERVER}/api/query`, SERVER, PAIRS)).toEqual({ "CF-Access-Client-Id": "abc.access", "CF-Access-Client-Secret": SECRET });
    for (const other of ["http://convex.example.com/", "https://convex.example.com:8443/", "https://evil.example.com/", "https://convex.example.com.evil.net/", "https://sub.convex.example.com/"]) {
      expect(accessHeadersFor(other, SERVER, PAIRS)).toBeNull();
    }
    expect(accessHeadersFor(SERVER, SERVER, [])).toBeNull();
  });

  test("redaction replaces values anywhere in a string or object and the value of a header-named key", () => {
    const event = { message: `failed with ${SECRET}`, extra: { headers: { "cf-access-client-id": "abc.access" } } };
    const out = redactAccessHeaders(event, PAIRS);
    expect(JSON.stringify(out)).not.toContain(SECRET);
    expect(JSON.stringify(out)).not.toContain("abc.access");
    expect(out.message).toBe(`failed with ${REDACTED}`);
  });
});
