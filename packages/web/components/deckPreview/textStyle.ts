// The looks a deck gives text, level by level: read from a list style (`a:lvl1pPr` to `a:lvl9pPr`, in the master's
// title, body and other styles, a placeholder's, a shape's own) or from a paragraph's or a run's properties, and
// merged in the order PowerPoint applies them. A property that is absent is inherited, so each is optional.
import { unescapeUpTo } from "../filePreview/unescape";
import { eachChild, intAttr, isOn, Walk } from "../filePreview/walk";
import type { Scanner } from "../filePreview/xml";
import { readColor, type ColorSpec } from "./color";
import { DECK_MAX_FONT_PT, DECK_MAX_LEVEL } from "./limits";

export type Spacing = { pct: number } | { pt: number };
export type Bu = { k: "char"; ch: string } | { k: "num"; type: string; start: number };

export type Lvl = {
  marL?: number;
  ind?: number;
  algn?: "l" | "c" | "r" | "j";
  /** `null` says no bullet, whatever the style above had. */
  bu?: Bu | null;
  buClr?: ColorSpec;
  buFont?: string;
  buSz?: number;
  before?: Spacing;
  after?: Spacing;
  line?: Spacing;
  sz?: number;
  b?: boolean;
  i?: boolean;
  u?: boolean;
  s?: boolean;
  c?: ColorSpec;
  font?: string;
  base?: number;
  /** The relationship a run's link names. */
  rid?: string;
};

/** The nine levels of a list style; a level nobody wrote is undefined. */
export type Style = Array<Lvl | undefined>;
export const newStyle = (): Style => [];

const EMU = 4_000_000;

/** An attribute the file wrote as text: unescaped (a bullet is `&#8226;`), and cut before that. */
export const textAttr = (v: string | undefined, max: number) => (v === undefined ? "" : unescapeUpTo(v, max));

/** Puts `over` on top of `into`: what it names replaces what was there. */
export function mergeLvl(into: Lvl, over: Lvl | undefined): Lvl {
  if (over) for (const k of Object.keys(over) as Array<keyof Lvl>) if (over[k] !== undefined) (into as Record<string, unknown>)[k] = over[k];
  return into;
}

/** Reads the run properties element the scanner has just opened (`a:rPr`, `a:defRPr`, `a:endParaRPr`) into `into`. */
export function readRPr(sc: Scanner, into: Lvl): void {
  const sz = intAttr(sc.attr("sz"), 100, DECK_MAX_FONT_PT * 100);
  if (sz !== undefined) into.sz = sz / 100;
  const b = sc.attr("b");
  if (b !== undefined) into.b = isOn(b);
  const i = sc.attr("i");
  if (i !== undefined) into.i = isOn(i);
  const u = sc.attr("u");
  if (u !== undefined) into.u = u !== "none";
  const s = sc.attr("strike");
  if (s !== undefined) into.s = s !== "noStrike";
  const base = intAttr(sc.attr("baseline"), -100_000, 100_000);
  if (base !== undefined) into.base = base;
  eachChild(sc, (name) => {
    if (name === "a:solidFill") {
      eachChild(sc, () => {
        const c = readColor(sc);
        if (c && !into.c) into.c = c;
        return Walk.Done;
      });
      return Walk.Done;
    }
    if (name === "a:latin") into.font = textAttr(sc.attr("typeface"), 64);
    if (name === "a:hlinkClick") into.rid = sc.attr("r:id");
  });
}

function spacing(sc: Scanner): Spacing | undefined {
  let out: Spacing | undefined;
  eachChild(sc, (name) => {
    const v = intAttr(sc.attr("val"), 0, 1_000_000);
    if (v === undefined) return;
    if (name === "a:spcPct") out = { pct: v / 100_000 };
    else if (name === "a:spcPts") out = { pt: v / 100 };
  });
  return out;
}

/** Reads the paragraph properties element the scanner has just opened (`a:pPr`, `a:lvl1pPr`, `a:defPPr`) into `into`. */
export function readPPr(sc: Scanner, into: Lvl): void {
  const marL = intAttr(sc.attr("marL"), -EMU, EMU);
  if (marL !== undefined) into.marL = marL;
  const indent = intAttr(sc.attr("indent"), -EMU, EMU);
  if (indent !== undefined) into.ind = indent;
  const algn = sc.attr("algn");
  if (algn !== undefined) into.algn = algn === "ctr" ? "c" : algn === "r" ? "r" : algn === "just" || algn === "dist" || algn === "justLow" ? "j" : "l";
  eachChild(sc, (name) => {
    switch (name) {
      case "a:lnSpc": into.line = spacing(sc) ?? into.line; return Walk.Done;
      case "a:spcBef": into.before = spacing(sc) ?? into.before; return Walk.Done;
      case "a:spcAft": into.after = spacing(sc) ?? into.after; return Walk.Done;
      case "a:buNone": into.bu = null; break;
      case "a:buChar": {
        const ch = textAttr(sc.attr("char"), 2);
        if (ch) into.bu = { k: "char", ch };
        break;
      }
      case "a:buAutoNum": into.bu = { k: "num", type: (sc.attr("type") ?? "arabicPeriod").slice(0, 32), start: intAttr(sc.attr("startAt"), 1, 32_000, 1)! }; break;
      case "a:buFont": into.buFont = textAttr(sc.attr("typeface"), 64); break;
      case "a:buSzPct": into.buSz = intAttr(sc.attr("val"), 25_000, 400_000, 100_000)! / 100_000; break;
      case "a:buClr":
        eachChild(sc, () => {
          into.buClr = readColor(sc) ?? into.buClr;
          return Walk.Done;
        });
        return Walk.Done;
      case "a:defRPr": readRPr(sc, into); return Walk.Done;
    }
  });
}

/** Reads the list style the scanner has just opened (`a:lstStyle`, `p:titleStyle`, `a:defaultTextStyle`) into `into`. */
export function readListStyle(sc: Scanner, into: Style): void {
  eachChild(sc, (name) => {
    const m = /^a:lvl([1-9])pPr$/.exec(name);
    if (m) {
      const at = Number(m[1]) - 1;
      const lvl = into[at] ?? {};
      readPPr(sc, lvl);
      into[at] = lvl;
      return Walk.Done;
    }
    if (name === "a:defPPr") {
      // The properties of every level that does not say otherwise: a level's own are laid over it when they are merged.
      const base: Lvl = {};
      readPPr(sc, base);
      for (let l = 0; l <= DECK_MAX_LEVEL; l++) into[l] = { ...base, ...(into[l] ?? {}) };
      return Walk.Done;
    }
  });
}

/** The properties of a level once every style that applies has been laid on: `chain` runs from the weakest to the strongest. */
export function effective(chain: Style[], level: number): Lvl {
  const out: Lvl = {};
  for (const style of chain) mergeLvl(out, style[level]);
  return out;
}
