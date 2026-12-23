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
