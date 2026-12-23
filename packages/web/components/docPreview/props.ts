// The looks a document gives text and paragraphs: read from a `w:rPr` or `w:pPr`
// (a style's, a paragraph's, a run's), merged in the order Word applies them.
// A property that is absent is inherited; one that is present and off (`w:b
// w:val="0"`) turns the inherited one off, so each is three-valued.
import type { PaletteColor } from "@codecast/shared/artifacts/sheets";
import { snapColor } from "../sheets/paletteHex";
import { DOC_PREVIEW_MAX_INDENT_PX, DOC_PREVIEW_MAX_LIST_LEVEL } from "./limits";
import type { Scanner } from "../filePreview/xml";

/** What `eachChild`'s callback says about the child it was shown. */
export const Walk = { Skip: 0, Into: 1, Done: 2 } as const;
type WalkResult = (typeof Walk)[keyof typeof Walk] | void;

/**
 * Calls `fn` with the name of each child of the element the scanner has just opened. `fn` answers `Walk.Into`
 * to read through a child as though its children were the parent's (a container with no meaning of its own),
 * `Walk.Done` when it read the child itself, and anything else to have the child stepped over, whatever it holds.
 */
export function eachChild(sc: Scanner, fn: (name: string) => WalkResult): void {
  if (sc.empty) return;
  const target = sc.depth - 1;
  while (sc.depth > target) {
    if (!sc.next()) return;
    if (sc.type !== 1) continue;
    const walk = fn(sc.name);
    if (walk !== Walk.Into && walk !== Walk.Done) sc.skip();
  }
}

export type RProps = {
  b?: boolean;
  i?: boolean;
  bCs?: boolean;
  iCs?: boolean;
  u?: boolean;
  s?: boolean;
  /** `null` says baseline: no raise or lower, whatever the style had. */
  v?: "sup" | "sub" | null;
  /** `null` says the default color (automatic, or black). */
  c?: PaletteColor | null;
  f?: PaletteColor | null;
  hide?: boolean;
  rtl?: boolean;
  /** The character style a run names. */
  style?: string;
};

export type PProps = {
  style?: string;
  align?: "start" | "center" | "end" | "justify";
  bidi?: boolean;
  /** Twips, as the file has them. */
  ind?: { l?: number; r?: number; f?: number };
  /** 0 to 8 for an outline level (a heading); 9 is body text. */
  outline?: number;
  numId?: number;
  ilvl?: number;
  pageBreakBefore?: boolean;
  /** A tracked change deleted the paragraph mark: the paragraph is not a paragraph of its own once the change is accepted, and takes no number. */
  markDeleted?: boolean;
};

export const isOn = (v: string | undefined) => !(v === "0" || v === "false" || v === "off" || v === "none");
const HEX6 = /^[0-9a-fA-F]{6}$/;

/** Word's highlight names, as the palette's. */
const HIGHLIGHT: Record<string, PaletteColor | null> = {
  yellow: "yellow",
  green: "green",
  cyan: "cyan",
  magenta: "magenta",
  red: "red",
  blue: "blue",
  darkBlue: "blue",
  darkCyan: "cyan",
  darkGreen: "green",
  darkMagenta: "magenta",
  darkRed: "red",
  darkYellow: "orange",
  lightGray: "gray",
  darkGray: "gray",
  none: null,
  white: null,
  black: null,
};

/** An integer attribute, clamped; `fallback` when it is not a number. */
export function intAttr(v: string | undefined, min: number, max: number, fallback?: number): number | undefined {
  if (v === undefined || v === "" || v.length > 12) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback;
}

/** Reads the `w:rPr` the scanner has just opened into `into`. Changes it records (`w:rPrChange`) are the old look and are never read. */
export function readRPr(sc: Scanner, into: RProps): void {
  eachChild(sc, (name) => {
    switch (name) {
      case "w:b": into.b = isOn(sc.attr("w:val")); break;
      case "w:i": into.i = isOn(sc.attr("w:val")); break;
      case "w:bCs": into.bCs = isOn(sc.attr("w:val")); break;
      case "w:iCs": into.iCs = isOn(sc.attr("w:val")); break;
      case "w:u": into.u = isOn(sc.attr("w:val")); break;
      case "w:strike":
      case "w:dstrike": into.s = isOn(sc.attr("w:val")); break;
      case "w:vanish": into.hide = isOn(sc.attr("w:val")); break;
      case "w:rtl": into.rtl = isOn(sc.attr("w:val")); break;
      case "w:vertAlign": {
        const v = sc.attr("w:val");
        into.v = v === "superscript" ? "sup" : v === "subscript" ? "sub" : null;
        break;
      }
      case "w:color": {
        const v = sc.attr("w:val") ?? "";
        into.c = HEX6.test(v) ? (snapColor(v, "text") ?? null) : null;
        break;
      }
      case "w:highlight": {
        const v = sc.attr("w:val") ?? "";
        into.f = Object.hasOwn(HIGHLIGHT, v) ? HIGHLIGHT[v] : null;
        break;
      }
      case "w:shd": {
        const v = sc.attr("w:fill") ?? "";
        if (HEX6.test(v)) into.f = snapColor(v, "fill") ?? null;
        break;
      }
      case "w:rStyle": into.style = sc.attr("w:val"); break;
    }
  });
}

/** Reads the `w:pPr` the scanner has just opened into `into`. The paragraph mark's own look (`w:rPr`) and changes it records are never read; only whether a tracked change deleted the mark is. */
export function readPPr(sc: Scanner, into: PProps): void {
  eachChild(sc, (name) => {
    switch (name) {
      case "w:pStyle": into.style = sc.attr("w:val"); break;
      case "w:jc": {
        const v = sc.attr("w:val");
        into.align = v === "center" ? "center" : v === "right" || v === "end" ? "end" : v === "both" || v === "distribute" || v === "justify" ? "justify" : "start";
        break;
      }
      case "w:bidi": into.bidi = isOn(sc.attr("w:val")); break;
      case "w:pageBreakBefore": into.pageBreakBefore = isOn(sc.attr("w:val")); break;
      // The paragraph mark's own look is not read, except whether a tracked change deleted it.
      case "w:rPr":
        eachChild(sc, (n) => {
          if (n === "w:del" || n === "w:moveFrom") into.markDeleted = true;
        });
        return Walk.Done;
      case "w:outlineLvl": into.outline = intAttr(sc.attr("w:val"), 0, 9); break;
      case "w:ind": {
        const ind: NonNullable<PProps["ind"]> = {};
        const tw = (n: string) => intAttr(sc.attr(n), -100_000, 100_000);
        const l = tw("w:start") ?? tw("w:left");
        const r = tw("w:end") ?? tw("w:right");
        const hang = tw("w:hanging");
        const first = hang !== undefined ? -hang : tw("w:firstLine");
        if (l !== undefined) ind.l = l;
        if (r !== undefined) ind.r = r;
        if (first !== undefined) ind.f = first;
        into.ind = { ...into.ind, ...ind };
        break;
      }
      case "w:numPr":
        eachChild(sc, (n) => {
          if (n === "w:ilvl") into.ilvl = intAttr(sc.attr("w:val"), 0, DOC_PREVIEW_MAX_LIST_LEVEL);
          else if (n === "w:numId") into.numId = intAttr(sc.attr("w:val"), 0, 1_000_000);
        });
        return Walk.Done;
    }
  });
}

const defined = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

/** `over` laid on `base`: what `over` says wins, what it leaves out is `base`'s. */
export const mergeR = (base: RProps, over: RProps): RProps => ({ ...base, ...defined(over) });
export const mergeP = (base: PProps, over: PProps): PProps => ({ ...base, ...defined(over), ind: base.ind || over.ind ? { ...base.ind, ...over.ind } : undefined });

/** Twips to px (a pixel is 15 twips), within what a page can use. */
export const px = (twips: number | undefined, min = 0): number | undefined => (twips === undefined ? undefined : Math.min(DOC_PREVIEW_MAX_INDENT_PX, Math.max(min, Math.round(twips / 15))));
