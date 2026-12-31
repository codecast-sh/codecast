import type { PaletteColor } from "@codecast/shared/artifacts/sheets";

// The sheet palette as Excel colors. Its own module so a reader of workbooks (the import, the read-only
// preview and its worker) takes the table without the sheet engine behind exportFile.

/** The palette as Excel colors (ARGB): fills are a light tint, text the full color. */
export const PALETTE_HEX: Record<string, { fill: string; text: string }> = {
  red: { fill: "FFF4CCCC", text: "FFDC322F" },
  orange: { fill: "FFFCE5CD", text: "FFCB4B16" },
  yellow: { fill: "FFFFF2CC", text: "FFB58900" },
  green: { fill: "FFD9EAD3", text: "FF859900" },
  cyan: { fill: "FFD0E8EA", text: "FF2AA198" },
  blue: { fill: "FFCFE2F3", text: "FF268BD2" },
  violet: { fill: "FFD9D2E9", text: "FF6C71C4" },
  magenta: { fill: "FFEAD1DC", text: "FFD33682" },
  gray: { fill: "FFEEEEEE", text: "FF657B83" },
};

/** The palette color nearest an Excel ARGB, among fills or text colors; none for the defaults (white fill, black text). */
export function snapColor(argb: string | undefined, as: "fill" | "text"): PaletteColor | undefined {
  if (!argb || argb.length < 6) return undefined;
  const rgb = (h: string) => [0, 2, 4].map((i) => parseInt(h.slice(-6).slice(i, i + 2), 16));
  const [r, g, b] = rgb(argb);
  if (as === "fill" ? r + g + b > 750 : r + g + b < 120) return undefined;
  let best: PaletteColor | undefined;
  let bestD = Infinity;
  for (const [name, hex] of Object.entries(PALETTE_HEX)) {
    const [pr, pg, pb] = rgb(hex[as]);
    const d = (r - pr) ** 2 + (g - pg) ** 2 + (b - pb) ** 2;
    if (d < bestD) [best, bestD] = [name as PaletteColor, d];
  }
  return best;
}
