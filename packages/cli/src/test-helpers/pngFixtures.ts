// Hand-built image files for the repo icon tests: any PNG color type, bit depth
// and interlace (the daemon's own encoder only writes three of them), and ICO
// files holding PNG or DIB entries. Nothing here reads the disk.

import { deflateSync } from "node:zlib";

const concat = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (b: Uint8Array): number => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type: string, data: Uint8Array): Uint8Array => {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
  return out;
};

export interface PngSpec {
  width: number;
  height: number;
  /** 1, 2, 4, 8 or 16 */
  depth: number;
  /** 0 gray, 2 rgb, 3 palette, 4 gray+alpha, 6 rgba */
  color: 0 | 2 | 3 | 4 | 6;
  /** The raw samples of one pixel, at the file's own depth. */
  sample: (x: number, y: number) => number[];
  palette?: number[][];
  trns?: number[];
  interlace?: boolean;
  /** The filter byte written before every row (0 to 4); the bytes are filtered to match. */
  filter?: number;
}

const PASSES = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];

export function pngFile(spec: PngSpec): Uint8Array {
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[spec.color];
  const bits = channels * spec.depth;
  const bpp = Math.max(1, bits >> 3);
  const rows: Uint8Array[] = [];
  for (const [x0, y0, dx, dy] of spec.interlace ? PASSES : [[0, 0, 1, 1]]) {
    const w = Math.ceil((spec.width - x0) / dx), h = Math.ceil((spec.height - y0) / dy);
    if (w <= 0 || h <= 0) continue;
    const stride = Math.ceil((w * bits) / 8);
    let prev = new Uint8Array(stride);
    for (let py = 0; py < h; py++) {
      const row = new Uint8Array(stride);
      let bit = 0;
      for (let px = 0; px < w; px++) {
        for (const s of spec.sample(x0 + px * dx, y0 + py * dy)) {
          if (spec.depth === 16) { row[bit >> 3] = s >> 8; row[(bit >> 3) + 1] = s & 255; }
          else if (spec.depth === 8) row[bit >> 3] = s;
          else row[bit >> 3] |= s << (8 - spec.depth - (bit & 7));
          bit += spec.depth;
        }
      }
      const f = spec.filter ?? 0;
      const out = new Uint8Array(stride + 1);
      out[0] = f;
      for (let x = 0; x < stride; x++) {
        const left = x >= bpp ? row[x - bpp] : 0, up = prev[x], upLeft = x >= bpp ? prev[x - bpp] : 0;
        const p = left + up - upLeft;
        const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
        const paeth = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        const pred = [0, left, up, (left + up) >> 1, paeth][f];
        out[x + 1] = (row[x] - pred) & 255;
      }
      rows.push(out);
      prev = row;
    }
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, spec.width); dv.setUint32(4, spec.height);
  ihdr[8] = spec.depth; ihdr[9] = spec.color; ihdr[12] = spec.interlace ? 1 : 0;
  return concat([
    Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    ...(spec.palette ? [chunk("PLTE", Uint8Array.from(spec.palette.flat()))] : []),
    ...(spec.trns ? [chunk("tRNS", Uint8Array.from(spec.trns))] : []),
    chunk("IDAT", deflateSync(concat(rows))),
    chunk("IEND", new Uint8Array()),
  ]);
}

/** A plain 8-bit RGBA PNG. */
export const rgbaPng = (width: number, height: number, pixel: (x: number, y: number) => number[], filter = 0): Uint8Array =>
  pngFile({ width, height, depth: 8, color: 6, sample: pixel, filter });

export type IcoEntry =
  | { png: Uint8Array; width: number; height: number }
  | { dib: Uint8Array; width: number; height: number; bits: number };

/** An ICO holding the given entries. */
export function icoFile(entries: IcoEntry[]): Uint8Array {
  const bodies = entries.map((e) => ("png" in e ? e.png : e.dib));
  const head = new Uint8Array(6 + entries.length * 16);
  const dv = new DataView(head.buffer);
  dv.setUint16(2, 1, true); dv.setUint16(4, entries.length, true);
  let offset = head.length;
  entries.forEach((e, i) => {
    const at = 6 + i * 16;
    head[at] = e.width === 256 ? 0 : e.width; head[at + 1] = e.height === 256 ? 0 : e.height;
    dv.setUint16(at + 4, 1, true); dv.setUint16(at + 6, "bits" in e ? e.bits : 32, true);
    dv.setUint32(at + 8, bodies[i].length, true); dv.setUint32(at + 12, offset, true);
    offset += bodies[i].length;
  });
  return concat([head, ...bodies]);
}

/** The DIB of an ICO entry: bottom-up rows, a palette for 8 bpp, then the 1-bit AND mask (1 = transparent). */
export function dibEntry(width: number, height: number, bits: 8 | 24 | 32, pixel: (x: number, y: number) => number[], opts: { palette?: number[][]; mask?: (x: number, y: number) => boolean } = {}): Uint8Array {
  const rowBytes = Math.ceil((width * bits) / 32) * 4;
  const maskRow = Math.ceil(width / 32) * 4;
  const header = new Uint8Array(40);
  const dv = new DataView(header.buffer);
  dv.setUint32(0, 40, true); dv.setInt32(4, width, true); dv.setInt32(8, height * 2, true);
  dv.setUint16(12, 1, true); dv.setUint16(14, bits, true);
  const palette = bits === 8 ? Uint8Array.from((opts.palette ?? []).flatMap(([r, g, b]) => [b, g, r, 0])) : new Uint8Array();
  if (bits === 8) dv.setUint32(32, opts.palette?.length ?? 0, true);
  const pixels = new Uint8Array(rowBytes * height);
  const mask = new Uint8Array(maskRow * height);
  for (let y = 0; y < height; y++) {
    const dst = (height - 1 - y) * rowBytes;
    for (let x = 0; x < width; x++) {
      const p = pixel(x, y);
      if (bits === 8) pixels[dst + x] = p[0];
      else { pixels[dst + x * (bits >> 3)] = p[2]; pixels[dst + x * (bits >> 3) + 1] = p[1]; pixels[dst + x * (bits >> 3) + 2] = p[0]; if (bits === 32) pixels[dst + x * 4 + 3] = p[3]; }
      if (opts.mask?.(x, y)) mask[(height - 1 - y) * maskRow + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return concat([header, palette, pixels, mask]);
}
