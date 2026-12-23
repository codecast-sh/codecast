// The theme of a deck: its colors, its two font families, and the fill and outline styles a shape names by number.
import { eachChild, Walk } from "../filePreview/walk";
import type { Scanner } from "../filePreview/xml";
import { readColor, rgbOf, type Palette, type Rgb } from "./color";
import { isFillName, readFill, readLine, type SFill, type SLine } from "./fill";
import type { Face } from "./model";
import { textAttr } from "./textStyle";

export type Theme = {
  scheme: Map<string, Rgb>;
  major: string;
  minor: string;
  fills: Array<SFill | null>;
  lines: SLine[];
  bgFills: Array<SFill | null>;
};

const SCHEME_NAMES = new Set(["dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6", "hlink", "folHlink"]);
const STYLES = 8;
const EMPTY: Palette = { scheme: new Map(), map: {} };

export function emptyTheme(): Theme {
  return { scheme: new Map([["dk1", [0, 0, 0]], ["lt1", [255, 255, 255]], ["dk2", [68, 84, 106]], ["lt2", [231, 230, 230]], ["accent1", [68, 114, 196]], ["hlink", [5, 99, 193]]]), major: "", minor: "", fills: [], lines: [], bgFills: [] };
}

export function readTheme(sc: Scanner): Theme {
  const theme = emptyTheme();
  theme.scheme = new Map();
  const font = (into: "major" | "minor") => {
    eachChild(sc, (n) => {
      if (n === "a:latin") theme[into] = textAttr(sc.attr("typeface"), 64);
    });
  };
  const fills = (into: Array<SFill | null>) => {
    eachChild(sc, (n) => {
      if (!isFillName(n)) return;
      if (into.length < STYLES) into.push(readFill(sc) ?? null);
      else return;
      return Walk.Done;
    });
  };
  eachChild(sc, (name) => {
    if (name === "a:themeElements" || name === "a:clrScheme" || name === "a:fontScheme" || name === "a:fmtScheme") return Walk.Into;
    if (name === "a:majorFont" || name === "a:minorFont") {
      font(name === "a:majorFont" ? "major" : "minor");
      return Walk.Done;
    }
    if (name === "a:fillStyleLst" || name === "a:bgFillStyleLst") {
      fills(name === "a:fillStyleLst" ? theme.fills : theme.bgFills);
      return Walk.Done;
    }
    if (name === "a:lnStyleLst") {
      eachChild(sc, (n) => {
        if (n !== "a:ln" || theme.lines.length >= STYLES) return;
        theme.lines.push(readLine(sc));
        return Walk.Done;
      });
      return Walk.Done;
    }
    if (SCHEME_NAMES.has(name.slice(2)) && name.startsWith("a:")) {
      const key = name.slice(2);
      eachChild(sc, () => {
        const c = readColor(sc);
        const got = c && rgbOf(c, EMPTY);
        if (got && !theme.scheme.has(key)) theme.scheme.set(key, got.rgb);
        return Walk.Done;
      });
      return Walk.Done;
    }
  });
  // A theme that leaves a base color out gets Office's, so a shape that names it has one.
  const base = emptyTheme().scheme;
  for (const [k, v] of base) if (!theme.scheme.has(k)) theme.scheme.set(k, v);
  return theme;
}

const SERIF = /\b(times|cambria|georgia|garamond|palatino|book antiqua|bookman|century|constantia|baskerville|didot|minion|playfair|merriweather|serif)\b/i;
const MONO = /\b(courier|consolas|menlo|monaco|lucida console|source code|fira code|jetbrains|cascadia|mono|monospace)\b/i;

/** A typeface a deck names, as one of the three stacks the page has: a theme font (`+mj-lt`) is looked up in the theme. */
export function faceOf(typeface: string | undefined, theme: Theme): Face {
  let name = typeface ?? "";
  if (name.startsWith("+mj")) name = theme.major;
  else if (name.startsWith("+mn")) name = theme.minor;
  if (/\bsans\b/i.test(name)) return "sans";
  return MONO.test(name) ? "mono" : SERIF.test(name) ? "serif" : "sans";
}
