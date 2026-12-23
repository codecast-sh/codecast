// `w:sym`: a character of a symbol font (Wingdings, Symbol), which the page has no font for. Word writes the
// character in the private use area (U+F0xx, where xx is its place in the font); the common ones are given
// their Unicode equivalent here, and any other is a neutral mark, so the text never has a hole in it.

const WINGDINGS: Record<number, string> = {
  0xfc: "\u2713", 0xfb: "\u2717", 0xfd: "\u2612", 0xfe: "\u2611", 0xa8: "\u2610", 0x6f: "\u2610", 0x71: "\u2610", 0xa7: "\u25aa", 0x6e: "\u25a0",
  0xe0: "\u2192", 0xdf: "\u2190", 0xe1: "\u2191", 0xe2: "\u2193", 0xe8: "\u2192", 0x4a: "\u263a", 0x4c: "\u2639", 0xab: "\u2605", 0x48: "\u2605",
  0x76: "\u2756", 0xd8: "\u27a2", 0xf0: "\u21d2", 0x21: "\u270f", 0x28: "\u260e", 0x2a: "\u2709",
};
const SYMBOL: Record<number, string> = {
  0xae: "\u2192", 0xac: "\u2190", 0xad: "\u2191", 0xaf: "\u2193", 0xb1: "\u00b1", 0xb3: "\u2265", 0xa3: "\u2264", 0xb9: "\u2260", 0xa5: "\u221e",
  0xb0: "\u00b0", 0xb4: "\u00d7", 0xb8: "\u00f7", 0xb7: "\u2022", 0xd6: "\u221a", 0xde: "\u21d2", 0xdc: "\u21d0", 0xdb: "\u21d4", 0xa4: "\u2044",
};
const NEUTRAL = "\u25aa";

/** What a `w:sym` shows, given its font and its character as four hex digits. */
export function symbolText(font: string | undefined, hex: string | undefined): string {
  if (!hex || hex.length > 6 || !/^[0-9a-fA-F]+$/.test(hex)) return NEUTRAL;
  const code = parseInt(hex, 16);
  const low = code & 0xff;
  const name = (font ?? "").toLowerCase();
  if (code >= 0xf000 && code <= 0xf0ff) {
    if (name.includes("wingdings") && !/wingdings ?[23]/.test(name)) return WINGDINGS[low] ?? NEUTRAL;
    if (name.includes("symbol") && !name.includes("mt extra")) return SYMBOL[low] ?? NEUTRAL;
    return NEUTRAL;
  }
  // A character outside the private area names a character of an ordinary font: it is that character.
  return code >= 0x20 && !(code >= 0xd800 && code <= 0xdfff) && code <= 0x10ffff && !(code >= 0xe000 && code <= 0xf8ff) ? String.fromCodePoint(code) : NEUTRAL;
}
