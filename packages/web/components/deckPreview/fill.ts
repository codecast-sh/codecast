// Fills and outlines a deck gives a shape, read as specs (colors still unresolved: see color.ts) and
// resolved against a palette once the shape is known. A gradient keeps at most DECK_MAX_STOPS stops.
import { eachChild, intAttr, Walk } from "../filePreview/walk";
import type { Rel } from "../filePreview/parts";
import type { Scanner } from "../filePreview/xml";
import { cssColor, readColor, type ColorSpec, type Palette, type Rgb } from "./color";
import { DECK_MAX_LINE_EMU, DECK_MAX_STOPS } from "./limits";
import type { Fill, Line } from "./model";

export type SFill =
  | { k: "solid"; c: ColorSpec }
  | { k: "grad"; deg: number; radial: boolean; stops: Array<[number, ColorSpec]> }
  /** A picture by its relationship: of the part being read, or of the part that lent the fill (`from`: a theme's style, a layout's or a master's placeholder). `tone` is the lighter of the two colors a duotone paints it in. */
  | { k: "pic"; rid: string; tone?: ColorSpec; from?: { rels: Map<string, Rel>; dir: string; theme?: true } };
export type SLine = { w?: number; fill?: SFill | null; dash?: "dash" | "dot" };

const FILLS = new Set(["a:solidFill", "a:gradFill", "a:blipFill", "a:noFill", "a:pattFill", "a:grpFill"]);
export const isFillName = (name: string) => FILLS.has(name);

/** The first color a fill element holds. */
function firstColor(sc: Scanner): ColorSpec | undefined {
  let found: ColorSpec | undefined;
  eachChild(sc, () => {
    const c = readColor(sc);
    if (!found) found = c;
    return Walk.Done;
  });
  return found;
}

/** The fill the element the scanner has just opened is: null for "no fill", undefined for one this reader does not follow (the fill of its group is up to the shape that asks for it). */
export function readFill(sc: Scanner): SFill | null | undefined {
  switch (sc.name) {
    case "a:noFill":
      return null;
    case "a:solidFill": {
      const c = firstColor(sc);
      return c ? { k: "solid", c } : undefined;
    }
    case "a:pattFill": {
      // A pattern is drawn as its foreground color: a flat approximation.
      let c: ColorSpec | undefined;
      eachChild(sc, (name) => {
        if (name === "a:fgClr") {
          c = firstColor(sc);
          return Walk.Done;
        }
      });
      return c ? { k: "solid", c } : undefined;
    }
    case "a:gradFill": {
      const stops: Array<[number, ColorSpec]> = [];
      let deg = 90;
      let radial = false;
      eachChild(sc, (name) => {
        if (name === "a:gsLst") {
          eachChild(sc, (n) => {
            if (n !== "a:gs") return;
            const pos = intAttr(sc.attr("pos"), 0, 100_000, 0)! / 1000;
            const c = firstColor(sc);
            if (c && stops.length < DECK_MAX_STOPS) stops.push([pos, c]);
            return Walk.Done;
          });
          return Walk.Done;
        }
        if (name === "a:lin") deg = ((intAttr(sc.attr("ang"), -21_600_000, 21_600_000, 0)! / 60_000) + 90 + 360) % 360;
        if (name === "a:path") radial = true;
      });
      if (!stops.length) return undefined;
      return stops.length === 1 ? { k: "solid", c: stops[0][1] } : { k: "grad", deg, radial, stops };
    }
    case "a:blipFill": {
      let rid: string | undefined;
      let tone: ColorSpec | undefined;
      eachChild(sc, (name) => {
        if (name !== "a:blip") return;
        rid = sc.attr("r:embed") ?? sc.attr("r:link");
        eachChild(sc, (n) => {
          if (n !== "a:duotone") return;
          // The darker color comes first, the lighter second.
          eachChild(sc, () => {
            tone = readColor(sc) ?? tone;
            return Walk.Done;
          });
          return Walk.Done;
        });
        return Walk.Done;
      });
      return rid ? { k: "pic", rid, ...(tone ? { tone } : {}) } : undefined;
    }
  }
  return undefined;
}

/** Reads the `a:ln` the scanner has just opened. */
export function readLine(sc: Scanner): SLine {
  const ln: SLine = {};
  const w = sc.attr("w");
  if (w !== undefined) ln.w = intAttr(w, 0, DECK_MAX_LINE_EMU, undefined);
  eachChild(sc, (name) => {
    if (isFillName(name)) {
      const f = readFill(sc);
      if (f !== undefined) ln.fill = f;
      return Walk.Done;
    }
    if (name === "a:prstDash") {
      const v = sc.attr("val") ?? "";
      ln.dash = v === "solid" ? undefined : /dot/i.test(v) && !/dash/i.test(v) ? "dot" : "dash";
    }
  });
  return ln;
}

/** Puts `over` on top of `base`: what it names replaces what the base had. */
export function mergeLine(base: SLine | undefined, over: SLine | undefined): SLine | undefined {
  if (!base || !over) return over ?? base;
  return { w: over.w ?? base.w, fill: over.fill !== undefined ? over.fill : base.fill, dash: over.dash ?? base.dash };
}

/** A fill as the page draws it. `pic` turns a relationship id into a picture fill (and notes its use). */
export function resolveFill(f: SFill | null | undefined, pal: Palette, ph: Rgb | undefined, pic: (rid: string) => Fill | undefined): Fill | undefined {
  if (!f) return undefined;
  if (f.k === "pic") return pic(f.rid);
  if (f.k === "solid") {
    const c = cssColor(f.c, pal, ph);
    return c ? { k: "solid", c } : undefined;
  }
  const stops: Array<[number, string]> = [];
  for (const [pos, spec] of f.stops) {
    const c = cssColor(spec, pal, ph);
    if (c) stops.push([pos, c]);
  }
  if (!stops.length) return undefined;
  return stops.length === 1 ? { k: "solid", c: stops[0][1] } : { k: "grad", deg: f.deg, ...(f.radial ? { radial: true as const } : {}), stops };
}

/** An outline as the page draws it: it needs a color and a width above nothing. A solid color is taken as is; a gradient outline by its first stop. */
export function resolveLine(l: SLine | undefined, pal: Palette, ph: Rgb | undefined): Line | undefined {
  if (!l || !l.fill || (l.w !== undefined && l.w <= 0)) return undefined;
  const f = l.fill;
  const spec = f.k === "solid" ? f.c : f.k === "grad" ? f.stops[0]?.[1] : undefined;
  const c = cssColor(spec, pal, ph);
  if (!c) return undefined;
  return { c, w: l.w ?? 12_700, ...(l.dash ? { dash: l.dash } : {}) };
}
