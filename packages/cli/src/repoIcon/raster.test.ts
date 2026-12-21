import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import * as jpeg from "jpeg-js";
import { REPO_ICON_PNG_MAX_BYTES, repoIconPngProblem } from "@codecast/shared/contracts/repoIcon";
import { dibEntry, icoFile, pngFile, rgbaPng } from "../test-helpers/pngFixtures.js";
import { decodeIco } from "./ico.js";
import { decodePng, encodePng } from "./png.js";
import { MAX_ICON_SOURCE_BYTES, decodeRaster, fitWithin, iconPngFor } from "./raster.js";

const b64 = (b: Uint8Array): string => Buffer.from(b).toString("base64");
const px = (image: { width: number; data: Uint8Array }, x: number, y: number): number[] => Array.from(image.data.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 4));
const gradient = (x: number, y: number): number[] => [x % 256, y % 256, (x + y) % 256, 255];

describe("decodePng", () => {
  test("RGBA 8-bit, every row filter", () => {
    for (let filter = 0; filter < 5; filter++) {
      const image = decodePng(rgbaPng(9, 7, gradient, filter))!;
      expect([image.width, image.height]).toEqual([9, 7]);
      expect(px(image, 3, 4)).toEqual(gradient(3, 4));
      expect(px(image, 8, 6)).toEqual(gradient(8, 6));
    }
  });
  test("RGB, gray, gray+alpha and palette with tRNS", () => {
    const rgb = decodePng(pngFile({ width: 3, height: 2, depth: 8, color: 2, sample: (x, y) => [x * 40, y * 90, 7] }))!;
    expect(px(rgb, 2, 1)).toEqual([80, 90, 7, 255]);
    const gray = decodePng(pngFile({ width: 2, height: 2, depth: 8, color: 0, sample: (x, y) => [x * 100 + y] }))!;
    expect(px(gray, 1, 1)).toEqual([101, 101, 101, 255]);
    const grayAlpha = decodePng(pngFile({ width: 2, height: 1, depth: 8, color: 4, sample: (x) => [50, x * 200] }))!;
    expect(px(grayAlpha, 1, 0)).toEqual([50, 50, 50, 200]);
    const palette = decodePng(pngFile({ width: 2, height: 1, depth: 8, color: 3, sample: (x) => [x], palette: [[10, 20, 30], [40, 50, 60]], trns: [255, 128] }))!;
    expect(px(palette, 0, 0)).toEqual([10, 20, 30, 255]);
    expect(px(palette, 1, 0)).toEqual([40, 50, 60, 128]);
  });
  test("1, 2 and 4 bit depths and 16 bit samples", () => {
    const one = decodePng(pngFile({ width: 10, height: 2, depth: 1, color: 0, sample: (x, y) => [(x + y) % 2] }))!;
    expect(px(one, 1, 0)).toEqual([255, 255, 255, 255]);
    expect(px(one, 2, 0)).toEqual([0, 0, 0, 255]);
    const four = decodePng(pngFile({ width: 3, height: 1, depth: 4, color: 3, sample: (x) => [x], palette: [[1, 1, 1], [2, 2, 2], [3, 3, 3]] }))!;
    expect(px(four, 2, 0)).toEqual([3, 3, 3, 255]);
    const wide = decodePng(pngFile({ width: 1, height: 1, depth: 16, color: 6, sample: () => [0xff00, 0x8000, 0x0100, 0xffff] }))!;
    expect(px(wide, 0, 0)).toEqual([255, 128, 1, 255]);
  });
  test("Adam7 interlace puts every pixel back where it was", () => {
    const image = decodePng(pngFile({ width: 11, height: 9, depth: 8, color: 6, interlace: true, sample: gradient, filter: 4 }))!;
    for (const [x, y] of [[0, 0], [10, 8], [5, 3], [7, 1], [2, 6]]) expect(px(image, x, y)).toEqual(gradient(x, y));
  });
  test("refuses text, truncated files, a huge canvas and a bad filter", () => {
    expect(decodePng(new TextEncoder().encode("<svg></svg>"))).toBeNull();
    expect(decodePng(rgbaPng(4, 4, gradient).subarray(0, 40))).toBeNull();
    expect(decodePng(pngFile({ width: 5000, height: 5000, depth: 8, color: 0, sample: () => [0] }))).toBeNull();
    expect(decodePng(rgbaPng(4, 4, gradient, 9))).toBeNull();
  });
});

describe("encodePng", () => {
  test("round trips opaque, translucent and few-color images", () => {
    const many = { width: 20, height: 20, data: Uint8Array.from({ length: 1600 }, (_, i) => (i % 4 === 3 ? 255 : (i * 7) % 251)) };
    expect(decodePng(encodePng(many))!.data).toEqual(many.data);
    const translucent = { ...many, data: many.data.map((v, i) => (i % 4 === 3 ? 100 + (i % 50) : v)) };
    expect(decodePng(encodePng(translucent))!.data).toEqual(translucent.data);
    const flat = { width: 8, height: 8, data: Uint8Array.from({ length: 256 }, (_, i) => (i % 4 === 3 ? (i % 8 ? 255 : 0) : 200)) };
    const bytes = encodePng(flat);
    expect(decodePng(bytes)!.data).toEqual(flat.data);
    expect(bytes[25]).toBe(3);
  });
});

describe("decodeIco", () => {
  test("takes the largest entry, PNG or DIB", () => {
    const small = rgbaPng(16, 16, () => [255, 0, 0, 255]);
    const big = rgbaPng(48, 48, () => [0, 0, 255, 255]);
    const image = decodeIco(icoFile([{ png: small, width: 16, height: 16 }, { png: big, width: 48, height: 48 }]))!;
    expect([image.width, px(image, 3, 3)]).toEqual([48, [0, 0, 255, 255]]);
  });
  test("a 32-bit DIB keeps its alpha, bottom-up rows put right", () => {
    const dib = dibEntry(4, 4, 32, (x, y) => [y * 60, x * 60, 9, x === 0 ? 0 : 255]);
    const image = decodeIco(icoFile([{ dib, width: 4, height: 4, bits: 32 }]))!;
    expect(px(image, 2, 3)).toEqual([180, 120, 9, 255]);
    expect(px(image, 0, 0)[3]).toBe(0);
  });
  test("a 24-bit DIB and an 8-bit palette DIB take transparency from the AND mask", () => {
    const rgb = decodeIco(icoFile([{ dib: dibEntry(8, 2, 24, () => [1, 2, 3], { mask: (x) => x === 7 }), width: 8, height: 2, bits: 24 }]))!;
    expect(px(rgb, 0, 0)).toEqual([1, 2, 3, 255]);
    expect(px(rgb, 7, 1)[3]).toBe(0);
    const pal = decodeIco(icoFile([{ dib: dibEntry(4, 4, 8, (x) => [x % 2], { palette: [[255, 0, 0], [0, 255, 0]], mask: (_x, y) => y === 0 }), width: 4, height: 4, bits: 8 }]))!;
    expect(px(pal, 1, 2)).toEqual([0, 255, 0, 255]);
    expect(px(pal, 1, 0)[3]).toBe(0);
  });
  test("a file that is not an ICO, or holds nothing readable, gives null", () => {
    expect(decodeIco(new Uint8Array([0, 0, 2, 0, 1, 0]))).toBeNull();
    expect(decodeIco(icoFile([{ png: new Uint8Array(30), width: 16, height: 16 }]))).toBeNull();
  });
});

describe("decodeRaster", () => {
  test("PNG, JPEG and ICO decode, SVG and unknown bytes do not", () => {
    const data = new Uint8Array(32 * 32 * 4).map((_, i) => (i % 4 === 3 ? 255 : 120));
    const jpg = jpeg.encode({ width: 32, height: 32, data }, 90).data;
    const decoded = decodeRaster(jpg)!;
    expect(decoded.width).toBe(32);
    expect(Math.abs(px(decoded, 5, 5)[0] - 120)).toBeLessThan(6);
    expect(decodeRaster(rgbaPng(2, 2, gradient))).not.toBeNull();
    expect(decodeRaster(icoFile([{ png: rgbaPng(16, 16, gradient), width: 16, height: 16 }]))).not.toBeNull();
    expect(decodeRaster(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><script>alert(1)</script></svg>'))).toBeNull();
    expect(decodeRaster(new TextEncoder().encode("GIF89a......"))).toBeNull();
    expect(decodeRaster(new Uint8Array(0))).toBeNull();
    expect(decodeRaster(new Uint8Array([0xff, 0xd8, 0xff, 0x00, 1, 2, 3]))).toBeNull();
  });
});

describe("fitWithin", () => {
  test("keeps the aspect ratio, never enlarges, and averages", () => {
    const wide = { width: 128, height: 32, data: new Uint8Array(128 * 32 * 4).fill(200) };
    const out = fitWithin(wide, 64);
    expect([out.width, out.height]).toEqual([64, 16]);
    expect(px(out, 10, 5)).toEqual([200, 200, 200, 200]);
    const tiny = { width: 16, height: 16, data: new Uint8Array(16 * 16 * 4) };
    expect(fitWithin(tiny, 64)).toBe(tiny);
    const half = { width: 2, height: 1, data: Uint8Array.from([255, 0, 0, 255, 0, 0, 255, 255]) };
    expect(px(fitWithin(half, 1), 0, 0).slice(0, 4)).toEqual([128, 0, 128, 255]);
  });
  test("a transparent pixel does not tint its neighbours", () => {
    const image = { width: 2, height: 1, data: Uint8Array.from([255, 0, 0, 255, 0, 255, 0, 0]) };
    expect(px(fitWithin(image, 1), 0, 0)).toEqual([255, 0, 0, 128]);
  });
});

describe("iconPngFor", () => {
  const problem = (png: Uint8Array): string | null => repoIconPngProblem(b64(png));
  test("a big PNG becomes a 64 px PNG under the cap", () => {
    const out = iconPngFor(rgbaPng(512, 512, (x, y) => [(x >> 1) % 256, (y >> 1) % 256, 128, 255]))!;
    const image = decodePng(out)!;
    expect([image.width, image.height]).toEqual([64, 64]);
    expect(out.length).toBeLessThanOrEqual(REPO_ICON_PNG_MAX_BYTES);
    expect(problem(out)).toBeNull();
  });
  test("a JPEG becomes a 64 px PNG", () => {
    const data = new Uint8Array(300 * 200 * 4);
    for (let i = 0; i < 300 * 200; i++) data.set([i % 300, (i / 300) | 0, 90, 255], i * 4);
    const out = iconPngFor(jpeg.encode({ width: 300, height: 200, data }, 85).data)!;
    const image = decodePng(out)!;
    expect([image.width, image.height]).toEqual([64, 43]);
    expect(problem(out)).toBeNull();
  });
  test("an ICO becomes a PNG of its largest entry", () => {
    const out = iconPngFor(icoFile([{ png: rgbaPng(16, 16, () => [0, 0, 0, 255]), width: 16, height: 16 }, { dib: dibEntry(32, 32, 32, () => [10, 200, 30, 255]), width: 32, height: 32, bits: 32 }]))!;
    const image = decodePng(out)!;
    expect([image.width, px(image, 4, 4)]).toEqual([32, [10, 200, 30, 255]]);
  });
  test("a small icon stays small", () => {
    const image = decodePng(iconPngFor(rgbaPng(16, 16, gradient))!)!;
    expect(image.width).toBe(16);
  });
  test("a noisy translucent image steps down until it fits the cap", () => {
    const bytes = randomBytes(64 * 64 * 4);
    let n = 0;
    const noise = (): number => bytes[n++];
    const out = iconPngFor(rgbaPng(64, 64, () => [noise(), noise(), noise(), noise()]))!;
    expect(out.length).toBeLessThanOrEqual(REPO_ICON_PNG_MAX_BYTES);
    expect(decodePng(out)!.width).toBeLessThan(64);
  });
  test("SVG and garbage give null", () => {
    expect(iconPngFor(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
    expect(iconPngFor(new Uint8Array(3 * 1024 * 1024))).toBeNull();
    expect(iconPngFor(Uint8Array.from([1, 2, 3]))).toBeNull();
  });
  test("a source over the size cap gives null, though the same picture under it decodes", () => {
    // Noise does not compress, so a PNG of it weighs about its pixels: a valid, decodable image on both sides of the cap.
    const noisy = (edge: number): Uint8Array => {
      const bytes = randomBytes(edge * edge * 4);
      let n = 0;
      return rgbaPng(edge, edge, () => [bytes[n++], bytes[n++], bytes[n++], 255]);
    };
    const under = noisy(600);
    const over = noisy(800);
    expect(under.length).toBeLessThan(MAX_ICON_SOURCE_BYTES);
    expect(over.length).toBeGreaterThan(MAX_ICON_SOURCE_BYTES);
    expect(decodePng(over)).not.toBeNull();
    expect(decodeRaster(under)).not.toBeNull();
    expect(decodeRaster(over)).toBeNull();
    expect(iconPngFor(over)).toBeNull();
  });
});
