import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { MAX_ACCESS_HEADERS, MAX_NAME_LENGTH, MAX_VALUE_LENGTH, NAME_SHAPE, REFUSED_NAMES, VALUE_SHAPE, headerNameError, headerValueError, originOf, validateAccessHeaders } from "./accessHeaders";

// The desktop shell is plain CommonJS and cannot import this contract, so it
// keeps a mirror (packages/electron/accessHeaders.js). The two must answer
// alike, or the desktop app would send a header the phone and the CLI refuse
// (or the other way round).
const mirror = createRequire(import.meta.url)("../../electron/accessHeaders.js") as {
  headerNameError: (name: unknown) => string | null;
  headerValueError: (name: unknown, value: unknown) => string | null;
  originOf: (url: unknown) => string | null;
  validateAccessHeaders: (rows: unknown) => { ok: boolean; error?: string; headers?: { name: string; value: string }[] };
  MAX_ACCESS_HEADERS: number;
  MAX_NAME_LENGTH: number;
  MAX_VALUE_LENGTH: number;
  NAME_SHAPE: RegExp;
  VALUE_SHAPE: RegExp;
  REFUSED_NAMES: Set<string>;
};

const NAMES = [
  "CF-Access-Client-Id", "P-Access-Token", "X-Custom_1", " padded ", "", "   ", "Authorization", "authorization", "COOKIE", "Host", "origin", "Connection", "Upgrade",
  "Content-Type", "content-length", "Transfer-Encoding", "Sec-WebSocket-Key", "sec-websocket-protocol", "has space", "bad:colon", "café", "a".repeat(128), "a".repeat(129), "x".repeat(60),
];
const VALUES = ["token", " padded ", "", "   ", "with space", "tab\tinside", "line\nbreak", "cr\rhere", "nul\u0000", "bell\u0007", "café", "~".repeat(4096), "~".repeat(4097), "\u007f"];
const URLS = [
  "https://convex.example.com", "https://Convex.Example.com:443/path?q=1#h", "http://convex.example.com:80/", "http://host:8080/x", "wss://convex.example.com/api/1.30.0/sync", "ws://host:9/x", "WSS://HOST/x",
  "https://[::1]:3210/x", "https://user:pw@host/", "ftp://host/", "https://host.example.com\\evil.net/", "https://host:99999/x", "https://", "", "not a url", "https://a.b-c.example/p", " https://padded.example/ ",
];

describe("the desktop shell's header rules match the shared contract", () => {
  // The samples below only probe what their author thought of, so the rules
  // themselves are compared too: a name added to one set, a limit moved or a
  // character class widened fails here even when no sample hits it.
  test("the refused names, the length limits and the character classes", () => {
    expect([...mirror.REFUSED_NAMES].sort()).toEqual([...REFUSED_NAMES].sort());
    expect(mirror.MAX_ACCESS_HEADERS).toBe(MAX_ACCESS_HEADERS);
    expect(mirror.MAX_NAME_LENGTH).toBe(MAX_NAME_LENGTH);
    expect(mirror.MAX_VALUE_LENGTH).toBe(MAX_VALUE_LENGTH);
    expect({ source: mirror.NAME_SHAPE.source, flags: mirror.NAME_SHAPE.flags }).toEqual({ source: NAME_SHAPE.source, flags: NAME_SHAPE.flags });
    expect({ source: mirror.VALUE_SHAPE.source, flags: mirror.VALUE_SHAPE.flags }).toEqual({ source: VALUE_SHAPE.source, flags: VALUE_SHAPE.flags });
  });

  test("header names", () => {
    for (const name of NAMES) expect(mirror.headerNameError(name), JSON.stringify(name)).toBe(headerNameError(name));
  });

  test("header values", () => {
    for (const value of VALUES) expect(mirror.headerValueError("X-Token", value), JSON.stringify(value)).toBe(headerValueError("X-Token", value));
  });

  test("origins", () => {
    for (const url of URLS) expect(mirror.originOf(url), JSON.stringify(url)).toBe(originOf(url));
  });

  test("whole lists: trimming, empty rows, duplicates and the count limit", () => {
    const lists = [
      [{ name: " A ", value: " v " }, { name: "", value: "" }],
      [{ name: "A", value: "1" }, { name: "a", value: "2" }],
      [{ name: "A", value: "" }],
      [{ name: "", value: "orphan" }],
      Array.from({ length: mirror.MAX_ACCESS_HEADERS }, (_, i) => ({ name: `H${i}`, value: "v" })),
      Array.from({ length: mirror.MAX_ACCESS_HEADERS + 1 }, (_, i) => ({ name: `H${i}`, value: "v" })),
      [],
    ];
    for (const rows of lists) expect(mirror.validateAccessHeaders(rows), JSON.stringify(rows)).toEqual(validateAccessHeaders(rows));
    for (const name of NAMES) for (const value of VALUES) {
      expect(mirror.validateAccessHeaders([{ name, value }]), `${JSON.stringify(name)} ${JSON.stringify(value)}`).toEqual(validateAccessHeaders([{ name, value }]));
    }
  });
});
