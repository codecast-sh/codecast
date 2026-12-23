// What an image is, from its first bytes. A file names its images by extension
// and content type, and both are the file's say-so, so neither is trusted: the
// bytes decide whether it is a PNG, JPEG, GIF or WebP (the formats a browser
// draws without running anything), and their header says how many pixels it
// will decode to, before the browser is asked to decode any.
import { SheetFileError, type OpenedZip } from "../sheets/xlsxZip";
import { PREVIEW_MAX_IMAGE_BYTES, PREVIEW_MAX_IMAGE_PIXELS, PREVIEW_MAX_IMAGES_TOTAL_BYTES } from "./limits";

/** An image's bytes as the file holds them, and what they are (found by their first bytes, never their name). */
export type PreviewImage = { bytes: Uint8Array; type: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; w: number; h: number };
/** Why an image is not drawn: what it is, or that it is past the caps. */
export type ImageUnshown = "tooLarge" | "svg" | "emf" | "wmf" | "image";

type Found = { type: PreviewImage["type"]; w: number; h: number };

const be16 = (b: Uint8Array, at: number) => (b[at] << 8) | b[at + 1];
const le16 = (b: Uint8Array, at: number) => b[at] | (b[at + 1] << 8);
const le24 = (b: Uint8Array, at: number) => b[at] | (b[at + 1] << 8) | (b[at + 2] << 16);
const ascii = (b: Uint8Array, at: number, s: string) => s.length + at <= b.length && [...s].every((c, i) => b[at + i] === c.charCodeAt(0));

/** Markers of a JPEG that start a frame, and so carry its size. */
const isFrame = (m: number) => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;

function jpeg(b: Uint8Array): Found | undefined {
  let i = 2;
  // A header holds a handful of segments before its frame; a long chain of them is not a picture.
  for (let hops = 0; hops < 256 && i + 9 < b.length; hops++) {
    if (b[i] !== 0xff) return undefined;
    const marker = b[i + 1];
    if (marker === 0xff) { i++; continue; }
    if (isFrame(marker)) {
      const h = be16(b, i + 5);
      const w = be16(b, i + 7);
      return w && h ? { type: "image/jpeg", w, h } : undefined;
    }
    // Markers without a length: the restart markers and the bare ones.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { i += 2; continue; }
    if (marker === 0xd9 || marker === 0xda) return undefined;
    i += 2 + be16(b, i + 2);
  }
  return undefined;
}

/**
 * A GIF's logical screen says one size and each of its frames a place and a size, and a decoder allocates for the frame: the size
 * is the largest extent (left plus width, top plus height) of the screen and every frame. The walk goes to the end of the bytes
 * (each step moves forward, and an image is read only up to the size cap), so no run of padding hides a frame from it.
 */
function gif(b: Uint8Array): Found | undefined {
  let w = le16(b, 6);
  let h = le16(b, 8);
  if (b.length < 13) return undefined;
  const packed = b[10];
  let i = 13 + (packed & 0x80 ? 3 * (1 << ((packed & 7) + 1)) : 0);
  while (i < b.length) {
    const marker = b[i];
    if (marker === 0x2c) {
      if (i + 10 > b.length) break;
      w = Math.max(w, le16(b, i + 1) + le16(b, i + 5));
      h = Math.max(h, le16(b, i + 3) + le16(b, i + 7));
      const local = b[i + 9];
      i += 10 + (local & 0x80 ? 3 * (1 << ((local & 7) + 1)) : 0) + 1;
    } else if (marker === 0x21) i += 2;
    else break;
    // The data of the image or the extension: sub-blocks, each led by its length, ended by a zero.
    while (i < b.length && b[i] !== 0) i += 1 + b[i];
    i++;
  }
  return { type: "image/gif", w, h };
}

function webp(b: Uint8Array): Found | undefined {
  if (!ascii(b, 0, "RIFF") || !ascii(b, 8, "WEBP") || b.length < 30) return undefined;
  if (ascii(b, 12, "VP8 ") && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) return { type: "image/webp", w: le16(b, 26) & 0x3fff, h: le16(b, 28) & 0x3fff };
  if (ascii(b, 12, "VP8L") && b[20] === 0x2f) {
    return { type: "image/webp", w: 1 + (b[21] | ((b[22] & 0x3f) << 8)), h: 1 + ((b[22] >> 6) | (b[23] << 2) | ((b[24] & 0x0f) << 10)) };
  }
  if (ascii(b, 12, "VP8X")) {
    // The canvas, and the frames of an animation: a frame is decoded at its own size and place (its offsets are stored halved).
    // The walk goes to the end of the bytes: every chunk is at least eight bytes long.
    let w = 1 + le24(b, 24);
    let h = 1 + le24(b, 27);
    let i = 12;
    while (i + 8 <= b.length) {
      const size = b[i + 4] | (b[i + 5] << 8) | (b[i + 6] << 16) | (b[i + 7] << 24);
      if (ascii(b, i, "ANMF") && i + 8 + 16 <= b.length) {
        w = Math.max(w, 2 * le24(b, i + 8) + 1 + le24(b, i + 8 + 6));
        h = Math.max(h, 2 * le24(b, i + 8 + 3) + 1 + le24(b, i + 8 + 9));
      }
      if (size < 0) break;
      i += 8 + size + (size & 1);
    }
    return { type: "image/webp", w, h };
  }
  return undefined;
}

/** The kind and pixel size of an image the browser can draw, or undefined for anything else (and for a header that does not say). */
export function sniffImage(b: Uint8Array): Found | undefined {
  let found: Found | undefined;
  if (b.length >= 24 && b[0] === 0x89 && ascii(b, 1, "PNG") && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a && ascii(b, 12, "IHDR")) {
    found = { type: "image/png", w: ((b[16] << 24) | (b[17] << 16) | (b[18] << 8) | b[19]) >>> 0, h: ((b[20] << 24) | (b[21] << 16) | (b[22] << 8) | b[23]) >>> 0 };
  } else if (b.length > 12 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) found = jpeg(b);
  else if (b.length >= 10 && (ascii(b, 0, "GIF87a") || ascii(b, 0, "GIF89a"))) found = gif(b);
  else found = webp(b);
  return found && found.w > 0 && found.h > 0 ? found : undefined;
}

/** What a part's name says an unreadable image was, for the placeholder that stands in for it. */
export function imageKindByName(name: string): "svg" | "emf" | "wmf" | "image" {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  return ext === "svg" ? "svg" : ext === "emf" ? "emf" : ext === "wmf" ? "wmf" : "image";
}

/**
 * Reads one image part of a file, once, and keeps it only if it is a picture a browser draws safely within the caps.
 * `spent` is what the images read so far came to, against the bytes all of them may take; `image` carries its own bytes, never a view of the zip.
 */
export async function loadImage(zip: OpenedZip, part: string, spent: number): Promise<{ image?: PreviewImage; what: ImageUnshown }> {
  let what: ImageUnshown = imageKindByName(part);
  try {
    let data = zip.has(part) ? await zip.read(part, Math.min(PREVIEW_MAX_IMAGE_BYTES, PREVIEW_MAX_IMAGES_TOTAL_BYTES - spent)) : undefined;
    const sniff = data && sniffImage(data);
    if (data && sniff) {
      if (sniff.w * sniff.h > PREVIEW_MAX_IMAGE_PIXELS) what = "tooLarge";
      else {
        // A stored part is a view of the whole file: the image keeps only its own bytes.
        if (data.byteLength !== data.buffer.byteLength) data = data.slice();
        return { image: { bytes: data, type: sniff.type, w: sniff.w, h: sniff.h }, what };
      }
    }
  } catch (e) {
    if (e instanceof SheetFileError && e.code === "too-large") what = "tooLarge";
  }
  return { what };
}
