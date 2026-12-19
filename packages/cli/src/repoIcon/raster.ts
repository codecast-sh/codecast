// Any raster icon a repo holds (PNG, JPEG, ICO) to the small PNG the daemon
// sends: decoded here, scaled to fit 64 px, re-encoded, under the 16 KB cap. The
// output is always a PNG this code wrote, so nothing a repo holds reaches the
// server byte for byte. SVG and every other format give null.

import * as jpeg from "jpeg-js";
import { REPO_ICON_PNG_MAX_BYTES, REPO_ICON_SIZE } from "@codecast/shared/contracts/repoIcon";
import { decodeIco } from "./ico.js";
import { decodePng, encodePng, isPng, type Rgba } from "./png.js";

/** The largest source file read: an icon is small, a photo is not an icon. */
export const MAX_ICON_SOURCE_BYTES = 2 * 1024 * 1024;

const isJpeg = (b: Uint8Array): boolean => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const isIco = (b: Uint8Array): boolean => b.length > 6 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0;

/** The pixels of a PNG, JPEG or ICO, or null for anything else (SVG included) or a file that does not decode. */
export function decodeRaster(buf: Uint8Array): Rgba | null {
  if (buf.length === 0 || buf.length > MAX_ICON_SOURCE_BYTES) return null;
  try {
    if (isPng(buf)) return decodePng(buf);
    if (isJpeg(buf)) {
      const image = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 4, maxMemoryUsageInMB: 64 });
      return { width: image.width, height: image.height, data: image.data as unknown as Uint8Array };
    }
    if (isIco(buf)) return decodeIco(buf);
  } catch {
    // A corrupt file is no icon.
  }
  return null;
}

/** A box-filter (area average) fit of the image inside `edge` px, never enlarged, in premultiplied alpha so a transparent corner never bleeds its color. */
export function fitWithin(image: Rgba, edge: number): Rgba {
  const scale = Math.min(1, edge / Math.max(image.width, image.height));
  if (scale === 1) return image;
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const y0 = (y * image.height) / height, y1 = ((y + 1) * image.height) / height;
    for (let x = 0; x < width; x++) {
      const x0 = (x * image.width) / width, x1 = ((x + 1) * image.width) / width;
      let r = 0, g = 0, b = 0, a = 0, weight = 0;
      for (let sy = Math.floor(y0); sy < Math.ceil(y1); sy++) {
        const wy = Math.min(sy + 1, y1) - Math.max(sy, y0);
        for (let sx = Math.floor(x0); sx < Math.ceil(x1); sx++) {
          const w = wy * (Math.min(sx + 1, x1) - Math.max(sx, x0));
          const i = (sy * image.width + sx) * 4;
          const alpha = image.data[i + 3] * w;
          r += image.data[i] * alpha; g += image.data[i + 1] * alpha; b += image.data[i + 2] * alpha; a += alpha; weight += w;
        }
      }
      const o = (y * width + x) * 4;
      if (a > 0) { out[o] = Math.round(r / a); out[o + 1] = Math.round(g / a); out[o + 2] = Math.round(b / a); }
      out[o + 3] = Math.round(a / weight);
    }
  }
  return { width, height, data: out };
}

/** The PNG the daemon sends for an icon file: at most 64 px a side and 16 KB, or null when the file is no readable raster. A heavy picture steps down to a smaller edge until it fits. */
export function iconPngFor(buf: Uint8Array): Uint8Array | null {
  const image = decodeRaster(buf);
  if (!image) return null;
  for (const edge of [REPO_ICON_SIZE, 48, 32, 24, 16]) {
    const png = encodePng(fitWithin(image, edge));
    if (png.length <= REPO_ICON_PNG_MAX_BYTES) return png;
  }
  return null;
}
