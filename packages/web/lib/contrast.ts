// How well one color reads on another (WCAG), for the places that pick a color
// at run time: the editor's block cursor, a spreadsheet's colored cells.

/** The channels of a #rgb or #rrggbb color, 0 to 255; null for anything else. */
function channels(color: string): [number, number, number] | null {
  const m = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(color.trim());
  if (!m) return null;
  const hex = m[1].length === 3 ? [...m[1]].map((c) => c + c).join("") : m[1];
  return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
}

/** WCAG relative luminance of a #rgb/#rrggbb color, null for anything else. */
function luminance(color: string): number | null {
  const rgb = channels(color);
  if (!rgb) return null;
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** The WCAG contrast of two hex colors, 1 to 21; 0 when either is not one, so what cannot be measured never passes. */
export function contrast(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  if (la === null || lb === null) return 0;
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** `pct` percent of one hex color over another, as color-mix(in srgb) paints it; "" when either is not hex. */
export function mixHex(over: string, pct: number, under: string): string {
  const a = channels(over);
  const b = channels(under);
  if (!a || !b) return "";
  return `#${a.map((v, i) => Math.round((v * pct + b[i] * (100 - pct)) / 100).toString(16).padStart(2, "0")).join("")}`;
}
