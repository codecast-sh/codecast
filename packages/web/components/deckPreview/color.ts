// A color a deck names: an RGB value, a theme color (through the master's color map) or a system color, with the
// transforms PowerPoint applies on top (lighter, darker, tinted, shaded, see-through). Read as a small spec first,
// because a master's style says "the accent color, lighter" before anyone knows which accent a shape means, and
// resolved to one CSS color string built from numbers only: nothing the file wrote ever reaches a style as text.
import { eachChild } from "../filePreview/walk";
import type { Scanner } from "../filePreview/xml";

export type Rgb = [number, number, number];
/** `base` is an RGB value, or the name of a theme color (`accent1`, `tx1`) or `phClr`, the color a style gives the thing that uses it. */
export type ColorSpec = { base: Rgb | string; ops: Array<[string, number]> };

const MAX_OPS = 8;
const HEX6 = /^[0-9a-fA-F]{6}$/;
const NAME = /^[A-Za-z0-9]{1,16}$/;
const PRESET: Record<string, Rgb> = {
  black: [0, 0, 0], white: [255, 255, 255], red: [255, 0, 0], green: [0, 128, 0], blue: [0, 0, 255], yellow: [255, 255, 0],
  gray: [128, 128, 128], grey: [128, 128, 128], orange: [255, 165, 0], purple: [128, 0, 128], cyan: [0, 255, 255], magenta: [255, 0, 255],
  darkBlue: [0, 0, 139], darkRed: [139, 0, 0], darkGreen: [0, 100, 0], lightGray: [211, 211, 211], lightGrey: [211, 211, 211], darkGray: [169, 169, 169], darkGrey: [169, 169, 169],
};
const SYSTEM: Record<string, Rgb> = { windowText: [0, 0, 0], window: [255, 255, 255], menuText: [0, 0, 0], btnFace: [240, 240, 240], grayText: [128, 128, 128] };
const OPS = new Set(["lumMod", "lumOff", "satMod", "satOff", "tint", "shade", "alpha", "alphaMod"]);

const num = (v: string | undefined, min: number, max: number): number | undefined => {
  if (v === undefined || v.length > 12) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : undefined;
};

/** The spec of the color element the scanner has just opened (`a:srgbClr` and its kin), or undefined for anything that is not one. The element is read to its end either way, so a caller answers `Walk.Done`. */
export function readColor(sc: Scanner): ColorSpec | undefined {
  let base: Rgb | string | undefined;
  switch (sc.name) {
    case "a:srgbClr": {
      const v = sc.attr("val") ?? "";
      if (HEX6.test(v)) base = [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
      break;
    }
    case "a:schemeClr": {
      const v = sc.attr("val") ?? "";
      if (NAME.test(v)) base = v;
      break;
    }
    case "a:sysClr": {
      const last = sc.attr("lastClr") ?? "";
      base = HEX6.test(last) ? [parseInt(last.slice(0, 2), 16), parseInt(last.slice(2, 4), 16), parseInt(last.slice(4, 6), 16)] : SYSTEM[sc.attr("val") ?? ""];
      break;
    }
    case "a:prstClr": {
      const v = sc.attr("val") ?? "";
      base = Object.hasOwn(PRESET, v) ? PRESET[v] : undefined;
      break;
    }
    case "a:scrgbClr": {
      const c = (n: string) => Math.round(((num(sc.attr(n), 0, 100_000) ?? 0) / 100_000) * 255);
      base = [c("r"), c("g"), c("b")];
      break;
    }
    case "a:hslClr": {
      const [r, g, b] = fromHsl((num(sc.attr("hue"), 0, 21_600_000) ?? 0) / 60_000, (num(sc.attr("sat"), 0, 100_000) ?? 0) / 100_000, (num(sc.attr("lum"), 0, 100_000) ?? 0) / 100_000);
      base = [r, g, b];
      break;
    }
    default:
      sc.skip();
      return undefined;
  }
  const ops: Array<[string, number]> = [];
  eachChild(sc, (name) => {
    const op = name.slice(2);
    const v = num(sc.attr("val"), -1_000_000, 10_000_000);
    if (name.startsWith("a:") && OPS.has(op) && v !== undefined && ops.length < MAX_OPS) ops.push([op, v]);
  });
  return base === undefined ? undefined : { base, ops };
}

/** The theme's colors by name, and the master's map from the names a shape uses (`tx1`, `bg1`) to them. */
export type Palette = { scheme: Map<string, Rgb>; map: Record<string, string> };
export const DEFAULT_MAP: Record<string, string> = { bg1: "lt1", tx1: "dk1", bg2: "lt2", tx2: "dk2" };

function toHsl([r, g, b]: Rgb): [number, number, number] {
  const R = r / 255, G = g / 255, B = b / 255;
  const max = Math.max(R, G, B), min = Math.min(R, G, B);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === R ? (G - B) / d + (G < B ? 6 : 0) : max === G ? (B - R) / d + 2 : (R - G) / d + 4;
  return [h * 60, s, l];
}

function fromHsl(h: number, s: number, l: number): Rgb {
  const hue = (((h % 360) + 360) % 360) / 360;
  if (s === 0) return [Math.round(l * 255), Math.round(l * 255), Math.round(l * 255)];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const f = (t: number) => {
    const x = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
    return x < 1 / 6 ? p + (q - p) * 6 * x : x < 1 / 2 ? q : x < 2 / 3 ? p + (q - p) * (2 / 3 - x) * 6 : p;
  };
  return [Math.round(f(hue + 1 / 3) * 255), Math.round(f(hue) * 255), Math.round(f(hue - 1 / 3) * 255)];
}

const clamp255 = (n: number) => (Number.isFinite(n) ? Math.min(255, Math.max(0, Math.round(n))) : 0);
const hex = (n: number) => clamp255(n).toString(16).padStart(2, "0");

/** The RGB a spec names under a palette, with `ph` for `phClr`; undefined when it names a color the theme lacks. */
export function rgbOf(spec: ColorSpec, pal: Palette, ph?: Rgb): { rgb: Rgb; a: number } | undefined {
  let rgb: Rgb | undefined;
  if (typeof spec.base !== "string") rgb = spec.base;
  else if (spec.base === "phClr") rgb = ph;
  else {
    const name = Object.hasOwn(pal.map, spec.base) ? pal.map[spec.base] : spec.base;
    rgb = pal.scheme.get(name);
  }
  if (!rgb) return undefined;
  let a = 1;
  let cur: Rgb = rgb;
  for (const [op, v] of spec.ops) {
    const f = v / 100_000;
    if (op === "alpha") a = Math.min(1, Math.max(0, f));
    else if (op === "alphaMod") a = Math.min(1, Math.max(0, a * f));
    else if (op === "tint") cur = [clamp255(cur[0] * f + 255 * (1 - f)), clamp255(cur[1] * f + 255 * (1 - f)), clamp255(cur[2] * f + 255 * (1 - f))];
    else if (op === "shade") cur = [clamp255(cur[0] * f), clamp255(cur[1] * f), clamp255(cur[2] * f)];
    else {
      const [h, s, l] = toHsl(cur);
      if (op === "lumMod") cur = fromHsl(h, s, Math.min(1, Math.max(0, l * f)));
      else if (op === "lumOff") cur = fromHsl(h, s, Math.min(1, Math.max(0, l + f)));
      else if (op === "satMod") cur = fromHsl(h, Math.min(1, Math.max(0, s * f)), l);
      else cur = fromHsl(h, Math.min(1, Math.max(0, s + f)), l);
    }
  }
  return { rgb: cur, a };
}

/** The CSS color a spec names: `#rrggbb`, or `rgba(...)` when it is see-through. Built from numbers only. */
export function cssColor(spec: ColorSpec | undefined, pal: Palette, ph?: Rgb): string | undefined {
  if (!spec) return undefined;
  const got = rgbOf(spec, pal, ph);
  if (!got) return undefined;
  const [r, g, b] = got.rgb;
  return got.a >= 1 ? `#${hex(r)}${hex(g)}${hex(b)}` : `rgba(${clamp255(r)},${clamp255(g)},${clamp255(b)},${Math.round(got.a * 1000) / 1000})`;
}
