// A Windows icon (.ico): a directory of images, each a PNG or a headerless BMP
// (a DIB with its mask below it). The largest image is the one read.

import { MAX_DECODE_PIXELS, decodePng, isPng, type Rgba } from "./png.js";

interface Entry { width: number; height: number; bits: number; size: number; offset: number }

function entries(buf: Uint8Array): Entry[] {
  if (buf.length < 6) return [];
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (view.getUint16(0, true) !== 0 || view.getUint16(2, true) !== 1) return [];
  const count = Math.min(view.getUint16(4, true), 64);
  const out: Entry[] = [];
  for (let i = 0; i < count && 6 + i * 16 + 16 <= buf.length; i++) {
    const at = 6 + i * 16;
    out.push({
      width: buf[at] || 256,
      height: buf[at + 1] || 256,
      bits: view.getUint16(at + 6, true),
      size: view.getUint32(at + 8, true),
      offset: view.getUint32(at + 12, true),
    });
  }
  return out;
}

/** The image inside an ICO entry that is a DIB: 1, 4, 8, 24 or 32 bits per pixel, uncompressed, with its AND mask. */
function decodeDib(dib: Uint8Array): Rgba | null {
  if (dib.length < 40) return null;
  const view = new DataView(dib.buffer, dib.byteOffset, dib.byteLength);
  const headerSize = view.getUint32(0, true);
  const width = view.getInt32(4, true);
  const height = Math.abs(view.getInt32(8, true)) / 2;
  const bits = view.getUint16(14, true);
  const compression = view.getUint32(16, true);
  let colors = view.getUint32(32, true);
  if (headerSize < 40 || width < 1 || height < 1 || !Number.isInteger(height) || width * height > MAX_DECODE_PIXELS) return null;
  if (compression !== 0 && !(compression === 3 && bits === 32)) return null;
  if (![1, 4, 8, 24, 32].includes(bits)) return null;
  if (bits <= 8 && (colors === 0 || colors > 1 << bits)) colors = 1 << bits;
  const paletteAt = headerSize;
  const pixelsAt = paletteAt + (bits <= 8 ? colors * 4 : 0) + (compression === 3 ? 12 : 0);
  const rowBytes = Math.ceil((width * bits) / 32) * 4;
  const maskRow = Math.ceil(width / 32) * 4;
  const maskAt = pixelsAt + rowBytes * height;
  if (maskAt > dib.length) return null;
  const hasMask = maskAt + maskRow * height <= dib.length;
  const out = new Uint8Array(width * height * 4);
  let anyAlpha = false;
  for (let y = 0; y < height; y++) {
    const src = pixelsAt + (height - 1 - y) * rowBytes;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (bits === 32 || bits === 24) {
        const p = src + x * (bits >> 3);
        out[o] = dib[p + 2]; out[o + 1] = dib[p + 1]; out[o + 2] = dib[p];
        out[o + 3] = bits === 32 ? dib[p + 3] : 255;
        if (bits === 32 && dib[p + 3] !== 0) anyAlpha = true;
      } else {
        const bit = x * bits;
        const idx = (dib[src + (bit >> 3)] >> (8 - bits - (bit & 7))) & ((1 << bits) - 1);
        const p = paletteAt + idx * 4;
        out[o] = dib[p + 2] ?? 0; out[o + 1] = dib[p + 1] ?? 0; out[o + 2] = dib[p] ?? 0; out[o + 3] = 255;
      }
    }
  }
  // The mask is the transparency for everything but a 32-bit image that carries its own alpha.
  if (hasMask && !(bits === 32 && anyAlpha)) {
    for (let y = 0; y < height; y++) {
      const src = maskAt + (height - 1 - y) * maskRow;
      for (let x = 0; x < width; x++) {
        if ((dib[src + (x >> 3)] >> (7 - (x & 7))) & 1) out[(y * width + x) * 4 + 3] = 0;
      }
    }
  }
  return { width, height, data: out };
}

/** The largest image of an ICO file, or null when it holds none this can read. */
export function decodeIco(buf: Uint8Array): Rgba | null {
  const list = entries(buf).filter((e) => e.offset + e.size <= buf.length && e.size > 0);
  list.sort((a, b) => b.width * b.height - a.width * a.height || b.bits - a.bits);
  for (const entry of list) {
    const body = buf.subarray(entry.offset, entry.offset + entry.size);
    const image = isPng(body) ? decodePng(body) : decodeDib(body);
    if (image) return image;
  }
  return null;
}
