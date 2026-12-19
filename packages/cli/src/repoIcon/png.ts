// A small PNG codec over node:zlib, so the daemon can read a repo's icon and
// write the 64 px copy it sends, with no native module. Decoding takes every
// color type, bit depth and Adam7 interlace a PNG may use and refuses
// anything it cannot size safely. Pixels are straight (non-premultiplied)
// 8-bit RGBA.

import { deflateSync, inflateSync } from "node:zlib";

export interface Rgba {
  width: number;
  height: number;
  /** width * height * 4 bytes, R G B A. */
  data: Uint8Array;
}

/** The most pixels any decoder here will allocate (a 2048 px square). */
export const MAX_DECODE_PIXELS = 2048 * 2048;

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
export const isPng = (buf: Uint8Array): boolean => buf.length >= 8 && SIGNATURE.every((b, i) => buf[i] === b);

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const ADAM7 = [
  [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
] as const;

const paeth = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

/** Undo the per-row filters of one pass, in place over `raw` (rows of `stride` bytes after a filter byte). */
function unfilter(raw: Uint8Array, at: number, rows: number, stride: number, bpp: number): Uint8Array | null {
  const out = new Uint8Array(rows * stride);
  for (let y = 0; y < rows; y++) {
    const filter = raw[at + y * (stride + 1)];
    const src = at + y * (stride + 1) + 1;
    const row = y * stride;
    for (let x = 0; x < stride; x++) {
      const left = x >= bpp ? out[row + x - bpp] : 0;
      const up = y > 0 ? out[row - stride + x] : 0;
      const upLeft = y > 0 && x >= bpp ? out[row - stride + x - bpp] : 0;
      const v = raw[src + x];
      switch (filter) {
        case 0: out[row + x] = v; break;
        case 1: out[row + x] = (v + left) & 255; break;
        case 2: out[row + x] = (v + up) & 255; break;
        case 3: out[row + x] = (v + ((left + up) >> 1)) & 255; break;
        case 4: out[row + x] = (v + paeth(left, up, upLeft)) & 255; break;
        default: return null;
      }
    }
  }
  return out;
}

/** The pixels of a PNG, or null when it is not one this can read safely. */
export function decodePng(buf: Uint8Array): Rgba | null {
  if (!isPng(buf)) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let width = 0, height = 0, depth = 0, color = 0, interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let at = 8;
  while (at + 8 <= buf.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(buf[at + 4], buf[at + 5], buf[at + 6], buf[at + 7]);
    const body = buf.subarray(at + 8, at + 8 + len);
    if (body.length < len) return null;
    if (type === "IHDR") {
      if (len < 13) return null;
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      depth = buf[at + 16];
      color = buf[at + 17];
      interlace = buf[at + 20];
    } else if (type === "PLTE") palette = body;
    else if (type === "tRNS") trns = body;
    else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") break;
    at += 12 + len;
  }
  const channels = CHANNELS[color];
  if (!channels || ![1, 2, 4, 8, 16].includes(depth) || width < 1 || height < 1 || width * height > MAX_DECODE_PIXELS || idat.length === 0) return null;
  if (color === 3 && !palette) return null;
  const bitsPerPixel = channels * depth;
  const bpp = Math.max(1, bitsPerPixel >> 3);
  const passes = interlace === 1 ? ADAM7 : [[0, 0, 1, 1]] as const;
  const dims = passes.map(([x0, y0, dx, dy]) => ({ x0, y0, dx, dy, w: Math.ceil((width - x0) / dx), h: Math.ceil((height - y0) / dy) }));
  const expected = dims.reduce((n, p) => n + (p.w > 0 && p.h > 0 ? p.h * (Math.ceil((p.w * bitsPerPixel) / 8) + 1) : 0), 0);
  let raw: Uint8Array;
  try {
    raw = inflateSync(Buffer.concat(idat), { maxOutputLength: expected + 1024 });
  } catch {
    return null;
  }
  if (raw.length < expected) return null;

  const out = new Uint8Array(width * height * 4);
  const max = (1 << depth) - 1;
  const scale = (v: number): number => (depth === 16 ? v >> 8 : depth === 8 ? v : Math.round((v * 255) / max));
  let offset = 0;
  for (const p of dims) {
    if (p.w <= 0 || p.h <= 0) continue;
    const stride = Math.ceil((p.w * bitsPerPixel) / 8);
    const pass = unfilter(raw, offset, p.h, stride, bpp);
    offset += p.h * (stride + 1);
    if (!pass) return null;
    const sample = (row: number, index: number): number => {
      if (depth === 8) return pass[row * stride + index];
      if (depth === 16) return (pass[row * stride + index * 2] << 8) | pass[row * stride + index * 2 + 1];
      const bit = index * depth;
      return (pass[row * stride + (bit >> 3)] >> (8 - depth - (bit & 7))) & max;
    };
    for (let py = 0; py < p.h; py++) {
      for (let px = 0; px < p.w; px++) {
        const o = ((p.y0 + py * p.dy) * width + p.x0 + px * p.dx) * 4;
        const i = px * channels;
        if (color === 3) {
          const idx = sample(py, i);
          out[o] = palette![idx * 3] ?? 0; out[o + 1] = palette![idx * 3 + 1] ?? 0; out[o + 2] = palette![idx * 3 + 2] ?? 0;
          out[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
        } else if (color === 0 || color === 4) {
          const g = sample(py, i);
          out[o] = out[o + 1] = out[o + 2] = scale(g);
          out[o + 3] = color === 4 ? scale(sample(py, i + 1)) : trns && trns.length >= 2 && g === ((trns[0] << 8) | trns[1]) ? 0 : 255;
        } else {
          const r = sample(py, i), g = sample(py, i + 1), b = sample(py, i + 2);
          out[o] = scale(r); out[o + 1] = scale(g); out[o + 2] = scale(b);
          out[o + 3] = color === 6 ? scale(sample(py, i + 3)) : trns && trns.length >= 6 && r === ((trns[0] << 8) | trns[1]) && g === ((trns[2] << 8) | trns[3]) && b === ((trns[4] << 8) | trns[5]) ? 0 : 255;
        }
      }
    }
  }
  return { width, height, data: out };
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (buf: Uint8Array): number => {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** Filter each row with whichever of the five filters leaves the smallest absolute sum. */
function filterRows(pixels: Uint8Array, rows: number, stride: number, bpp: number): Uint8Array {
  const out = new Uint8Array(rows * (stride + 1));
  const candidate = new Uint8Array(stride);
  for (let y = 0; y < rows; y++) {
    let best = -1, bestSum = Infinity;
    const bestRow = new Uint8Array(stride);
    for (let f = 0; f < 5; f++) {
      let sum = 0;
      for (let x = 0; x < stride; x++) {
        const v = pixels[y * stride + x];
        const left = x >= bpp ? pixels[y * stride + x - bpp] : 0;
        const up = y > 0 ? pixels[(y - 1) * stride + x] : 0;
        const upLeft = y > 0 && x >= bpp ? pixels[(y - 1) * stride + x - bpp] : 0;
        const pred = f === 0 ? 0 : f === 1 ? left : f === 2 ? up : f === 3 ? (left + up) >> 1 : paeth(left, up, upLeft);
        const d = (v - pred) & 255;
        candidate[x] = d;
        sum += d < 128 ? d : 256 - d;
      }
      if (sum < bestSum) { bestSum = sum; best = f; bestRow.set(candidate); }
    }
    out[y * (stride + 1)] = best;
    out.set(bestRow, y * (stride + 1) + 1);
  }
  return out;
}

/** An 8-bit PNG of the pixels: indexed when they use at most 256 colors, RGB when fully opaque, else RGBA. */
export function encodePng(image: Rgba): Uint8Array {
  const { width, height, data } = image;
  const colors = new Map<number, number>();
  let opaque = true;
  for (let i = 0; i < width * height; i++) {
    const key = ((data[i * 4] << 24) | (data[i * 4 + 1] << 16) | (data[i * 4 + 2] << 8) | data[i * 4 + 3]) >>> 0;
    if (data[i * 4 + 3] !== 255) opaque = false;
    if (colors.size <= 256 && !colors.has(key)) colors.set(key, colors.size);
  }
  const header = new Uint8Array(13);
  const hv = new DataView(header.buffer);
  hv.setUint32(0, width);
  hv.setUint32(4, height);
  header[8] = 8;
  const parts: Uint8Array[] = [Uint8Array.from(SIGNATURE)];
  let pixels: Uint8Array;
  let bpp: number;
  let extra: Uint8Array[] = [];
  if (colors.size <= 256) {
    header[9] = 3;
    const plte = new Uint8Array(colors.size * 3);
    const alpha = new Uint8Array(colors.size);
    for (const [key, idx] of colors) {
      plte[idx * 3] = key >>> 24; plte[idx * 3 + 1] = (key >>> 16) & 255; plte[idx * 3 + 2] = (key >>> 8) & 255; alpha[idx] = key & 255;
    }
    extra = [chunk("PLTE", plte), ...(opaque ? [] : [chunk("tRNS", alpha)])];
    pixels = new Uint8Array(width * height);
    for (let i = 0; i < width * height; i++) {
      pixels[i] = colors.get(((data[i * 4] << 24) | (data[i * 4 + 1] << 16) | (data[i * 4 + 2] << 8) | data[i * 4 + 3]) >>> 0)!;
    }
    bpp = 1;
  } else if (opaque) {
    header[9] = 2;
    pixels = new Uint8Array(width * height * 3);
    for (let i = 0; i < width * height; i++) { pixels[i * 3] = data[i * 4]; pixels[i * 3 + 1] = data[i * 4 + 1]; pixels[i * 3 + 2] = data[i * 4 + 2]; }
    bpp = 3;
  } else {
    header[9] = 6;
    pixels = data;
    bpp = 4;
  }
  const stride = (pixels.length / height) | 0;
  parts.push(chunk("IHDR", header), ...extra, chunk("IDAT", deflateSync(filterRows(pixels, height, stride, bpp), { level: 9 })), chunk("IEND", new Uint8Array()));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
