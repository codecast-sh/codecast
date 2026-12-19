import { describe, expect, test } from "bun:test";
import { deflateSync } from "node:zlib";
import { REPO_ICON_B64_MAX, REPO_ICON_PNG_MAX_BYTES, normalizeRepoIconChoice, repoIconPngProblem, repoIconView } from "./repoIcon";

// A real PNG of the given size (one opaque pixel row repeated is enough to be valid).
function png(width: number, height: number): Uint8Array {
  const crc = (buf: Uint8Array): number => {
    let c = ~0;
    for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; }
    return ~c >>> 0;
  };
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    out.set(new TextEncoder().encode(type), 4);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width); dv.setUint32(4, height); ihdr[8] = 8; ihdr[9] = 6;
  const raw = new Uint8Array((width * 4 + 1) * height);
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array())];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

describe("normalizeRepoIconChoice", () => {
  test("keeps the two words and canonicalizes a pick", () => {
    expect(normalizeRepoIconChoice(" guess ")).toBe("guess");
    expect(normalizeRepoIconChoice("letter")).toBe("letter");
    expect(normalizeRepoIconChoice("emoji:🚀")).toBe("emoji:🚀");
    expect(normalizeRepoIconChoice("glyph:zap")).toMatch(/^glyph:/);
  });
  test("refuses anything else", () => {
    for (const bad of ["", "none", "glyph:nope", "img:", "<svg onload=x>", "https://x.test/a.png"]) expect(() => normalizeRepoIconChoice(bad)).toThrow();
  });
});

describe("repoIconView", () => {
  const guess = "kg2f7q8n1y0w5c3b9d4e6h8j2m4p6r8t";
  test("the default draws the guess, and the letter when there is none", () => {
    expect(repoIconView({ guess_image: guess })).toEqual({ kind: "guess", storageId: guess });
    expect(repoIconView({ choice: "guess", guess_image: guess }).kind).toBe("guess");
    expect(repoIconView({ choice: "guess" })).toEqual({ kind: "letter" });
    expect(repoIconView(null)).toEqual({ kind: "letter" });
  });
  test("the letter tile and a pick beat the guess", () => {
    expect(repoIconView({ choice: "letter", guess_image: guess })).toEqual({ kind: "letter" });
    expect(repoIconView({ choice: "emoji:🚀", guess_image: guess })).toEqual({ kind: "pick", icon: { kind: "emoji", emoji: "🚀" } });
  });
  test("a pick that no longer parses falls back to the guess", () => {
    expect(repoIconView({ choice: "glyph:gone", guess_image: guess }).kind).toBe("guess");
    expect(repoIconView({ choice: "glyph:gone" })).toEqual({ kind: "letter" });
  });
});

describe("repoIconPngProblem", () => {
  test("takes a PNG at or under the guess size", () => {
    expect(repoIconPngProblem(b64(png(64, 64)))).toBeNull();
    expect(repoIconPngProblem(b64(png(16, 32)))).toBeNull();
  });
  test("refuses a larger image, a non-PNG, bad base64 and an oversized string", () => {
    expect(repoIconPngProblem(b64(png(65, 64)))).toContain("pixels");
    expect(repoIconPngProblem(b64(png(64, 1000)))).toContain("pixels");
    expect(repoIconPngProblem(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>padding padding padding").toString("base64"))).toContain("PNG");
    expect(repoIconPngProblem(Buffer.from("GIF89a" + "x".repeat(60)).toString("base64"))).toContain("PNG");
    expect(repoIconPngProblem("not base64!")).toContain("base64");
    expect(repoIconPngProblem("")).toContain("needs");
    expect(repoIconPngProblem(undefined)).toContain("needs");
    expect(repoIconPngProblem("A".repeat(REPO_ICON_B64_MAX + 4))).toContain("KB");
    expect(REPO_ICON_PNG_MAX_BYTES).toBe(16384);
  });
  test("a PNG must end with its IEND chunk: trailing bytes and a cut-off file are refused", () => {
    const whole = png(16, 16);
    expect(repoIconPngProblem(b64(whole))).toBeNull();
    const tail = (extra: number[]): Uint8Array => Uint8Array.from([...whole, ...extra]);
    expect(repoIconPngProblem(b64(tail([0, 0, 0, 0])))).toContain("PNG");
    expect(repoIconPngProblem(b64(tail(Array.from(new TextEncoder().encode("<svg onload=x>")))))).toContain("PNG");
    expect(repoIconPngProblem(b64(whole.subarray(0, whole.length - 12)))).toContain("PNG");
    expect(repoIconPngProblem(b64(whole.subarray(0, whole.length - 1)))).toContain("PNG");
  });
});
