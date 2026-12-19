// A file a person picks for a project's icon, made fit to upload: a small
// raster image goes as it is, a large one is scaled down, and an SVG is drawn
// onto a canvas and exported as a PNG. The SVG's bytes never leave the browser:
// the server accepts raster types only and never stores or serves SVG
// (projectIconImageProblem). The browser's part (decoding, a canvas) is passed
// in, so the rule is testable without one.
import { PROJECT_ICON_IMAGE_TYPES, PROJECT_ICON_MAX_BYTES } from "@codecast/shared/contracts/projectIcon";

/** The side of the square an SVG, or an image over the cap, is drawn into. */
export const PROJECT_ICON_RASTER_SIDE = 128;
/** The biggest SVG file read at all; icons are a few KB. */
export const PROJECT_ICON_SVG_MAX_BYTES = 1024 * 1024;

export type IconImage = { width: number; height: number };
export type IconCanvas = {
  width: number;
  height: number;
  draw: (image: IconImage, x: number, y: number, w: number, h: number) => void;
  toPng: () => Promise<Blob | null>;
};
export type IconFileDeps = {
  /** Decodes an image file; rejects when the browser cannot. */
  load: (file: Blob) => Promise<IconImage>;
  canvas: (side: number) => IconCanvas;
};

export type PreparedIcon = { ok: true; blob: Blob; type: string } | { ok: false; error: string };

/** `source` scaled to fit a square of `side`, centred, never enlarged past the
 *  square. An image with no size of its own (a bare SVG) fills it. */
export function fitInSquare(source: IconImage, side: number): { x: number; y: number; w: number; h: number } {
  const sw = source.width > 0 ? source.width : side;
  const sh = source.height > 0 ? source.height : side;
  const scale = Math.min(side / sw, side / sh);
  const w = Math.max(1, Math.round(sw * scale));
  const h = Math.max(1, Math.round(sh * scale));
  return { x: Math.round((side - w) / 2), y: Math.round((side - h) / 2), w, h };
}

const isSvg = (file: Blob & { name?: string }) => file.type === "image/svg+xml" || (!file.type && /\.svg$/i.test(file.name ?? ""));

async function rasterize(file: Blob, deps: IconFileDeps): Promise<PreparedIcon> {
  let image: IconImage;
  try {
    image = await deps.load(file);
  } catch {
    return { ok: false, error: "That image could not be read" };
  }
  const canvas = deps.canvas(PROJECT_ICON_RASTER_SIDE);
  const at = fitInSquare(image, PROJECT_ICON_RASTER_SIDE);
  canvas.draw(image, at.x, at.y, at.w, at.h);
  const png = await canvas.toPng();
  if (!png) return { ok: false, error: "That image could not be converted" };
  if (png.size > PROJECT_ICON_MAX_BYTES) return { ok: false, error: `An icon image must be under ${PROJECT_ICON_MAX_BYTES / 1024} KB` };
  return { ok: true, blob: png, type: "image/png" };
}

/** What to upload for a picked file, or why it cannot be an icon. */
export async function prepareProjectIconFile(file: Blob & { name?: string }, deps: IconFileDeps): Promise<PreparedIcon> {
  if (isSvg(file)) {
    if (file.size > PROJECT_ICON_SVG_MAX_BYTES) return { ok: false, error: "That SVG is too big for an icon" };
    return rasterize(file, deps);
  }
  if (!(PROJECT_ICON_IMAGE_TYPES as readonly string[]).includes(file.type)) return { ok: false, error: "Pick a PNG, JPEG, WebP, GIF or SVG image" };
  if (file.size === 0) return { ok: false, error: "That image is empty" };
  if (file.size <= PROJECT_ICON_MAX_BYTES) return { ok: true, blob: file, type: file.type };
  // Over the cap: the same square, as a PNG. (A GIF loses its animation, which an icon does not need.)
  return rasterize(file, deps);
}

/** The browser's decoding and canvas for prepareProjectIconFile. */
export const browserIconFileDeps: IconFileDeps = {
  load: (file) => new Promise<IconImage>((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(Object.assign(img, { width: img.naturalWidth, height: img.naturalHeight })); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("decode")); };
    img.src = url;
  }),
  canvas: (side) => {
    const el = document.createElement("canvas");
    el.width = side;
    el.height = side;
    const ctx = el.getContext("2d");
    return {
      width: side,
      height: side,
      draw: (image, x, y, w, h) => { ctx?.drawImage(image as unknown as CanvasImageSource, x, y, w, h); },
      toPng: () => new Promise<Blob | null>((resolve) => el.toBlob((b) => resolve(b), "image/png")),
    };
  },
};
