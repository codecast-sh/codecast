// Where a shape sits: its box in the slide's coordinates, the group transforms that carry a child's box up to
// the slide, and which of the preset shapes the page draws. Every number is clamped (a hostile file can say
// NaN, a negative size or a position a million slides away), and a rotation is taken modulo a turn.
import { eachChild, intAttr, Walk } from "../filePreview/walk";
import type { Scanner } from "../filePreview/xml";
import { DECK_MAX_COORD } from "./limits";
import type { Box } from "./model";

const FLIP = (v: string | undefined) => v === "1" || v === "true";

/** What `a:xfrm` (or `p:xfrm`) says, and for a group the child coordinate space it maps. */
export type Xfrm = { box: Box; ch?: { x: number; y: number; w: number; h: number } };

/** Reads the `a:xfrm` the scanner has just opened; undefined when it has no size. */
export function readXfrm(sc: Scanner): Xfrm | undefined {
  const rot = intAttr(sc.attr("rot"), -2_147_483_647, 2_147_483_647, 0)! / 60_000;
  const fh = FLIP(sc.attr("flipH"));
  const fv = FLIP(sc.attr("flipV"));
  let x = 0, y = 0, w: number | undefined, h: number | undefined;
  let cx = 0, cy = 0, cw: number | undefined, chh: number | undefined;
  eachChild(sc, (name) => {
    const n = (a: string) => intAttr(sc.attr(a), -DECK_MAX_COORD, DECK_MAX_COORD);
    if (name === "a:off") {
      x = n("x") ?? 0;
      y = n("y") ?? 0;
    } else if (name === "a:ext") {
      w = Math.max(0, n("cx") ?? 0);
      h = Math.max(0, n("cy") ?? 0);
    } else if (name === "a:chOff") {
      cx = n("x") ?? 0;
      cy = n("y") ?? 0;
    } else if (name === "a:chExt") {
      cw = Math.max(0, n("cx") ?? 0);
      chh = Math.max(0, n("cy") ?? 0);
    }
  });
  if (w === undefined || h === undefined) return undefined;
  const box: Box = { x, y, w, h };
  const r = ((rot % 360) + 360) % 360;
  if (r) box.rot = Math.round(r * 100) / 100;
  if (fh) box.fh = true;
  if (fv) box.fv = true;
  return { box, ch: cw !== undefined && chh !== undefined ? { x: cx, y: cy, w: cw, h: chh } : undefined };
}

/** A group's transform: its box in the space it sits in, and the space its children are written in. */
export type Tf = { box: Box; ch: { x: number; y: number; w: number; h: number } };

/** The box in slide coordinates of a box written in a group's child space; `tfs` runs from the outermost group to the innermost. */
export function place(box: Box, tfs: Tf[]): Box {
  let out = { ...box };
  for (let i = tfs.length - 1; i >= 0; i--) {
    const { box: g, ch } = tfs[i];
    const sx = ch.w > 0 ? g.w / ch.w : 1;
    const sy = ch.h > 0 ? g.h / ch.h : 1;
    const w = out.w * sx;
    const h = out.h * sy;
    let ccx = g.x + (out.x - ch.x) * sx + w / 2;
    let ccy = g.y + (out.y - ch.y) * sy + h / 2;
    const gx = g.x + g.w / 2;
    const gy = g.y + g.h / 2;
    let fh = out.fh;
    let fv = out.fv;
    if (g.fh) {
      ccx = 2 * gx - ccx;
      fh = fh ? undefined : true;
    }
    if (g.fv) {
      ccy = 2 * gy - ccy;
      fv = fv ? undefined : true;
    }
    let rot = out.rot ?? 0;
    if (g.rot) {
      const a = (g.rot * Math.PI) / 180;
      const dx = ccx - gx;
      const dy = ccy - gy;
      ccx = gx + dx * Math.cos(a) - dy * Math.sin(a);
      ccy = gy + dx * Math.sin(a) + dy * Math.cos(a);
      rot = (rot + g.rot) % 360;
    }
    // `+ 0` turns a negative zero into zero.
    const next: Box = { x: Math.round(ccx - w / 2) + 0, y: Math.round(ccy - h / 2) + 0, w: Math.round(w) + 0, h: Math.round(h) + 0 };
    if (rot) next.rot = Math.round(rot * 100) / 100;
    if (fh) next.fh = true;
    if (fv) next.fv = true;
    out = next;
  }
  return out;
}

/** `simpler`: the page draws a plainer shape than the deck names (a box for a star, a straight line for a curved one). */
export type Geom = { geom: "rect" | "round" | "ellipse" | "line"; radius?: number; simpler?: true };

/** Presets that are a plain box: a rectangle, the process box of a flow chart and a text box's own shape. */
const BOXES = new Set(["rect", "flowChartProcess", "textPlain", "textNoShape"]);

/** The preset shapes the page draws as themselves; every other one is drawn as its bounding box, with its fill. A bent or curved connector is drawn as the straight line between its ends. */
export function geomOf(prst: string | undefined, adj: number | undefined): Geom {
  if (!prst) return { geom: "rect" };
  if (prst === "ellipse") return { geom: "ellipse" };
  if (prst === "roundRect") return { geom: "round", radius: Math.min(0.5, Math.max(0, (adj ?? 16_667) / 100_000)) };
  if (prst === "line" || prst === "straightConnector1") return { geom: "line" };
  if (/^(bent|curved)Connector\d$/.test(prst)) return { geom: "line", simpler: true };
  return BOXES.has(prst) ? { geom: "rect" } : { geom: "rect", simpler: true };
}

/** Reads the `a:prstGeom` the scanner has just opened, with its first adjustment. */
export function readPrst(sc: Scanner): Geom {
  const prst = sc.attr("prst");
  let adj: number | undefined;
  eachChild(sc, (name) => {
    if (name !== "a:avLst") return;
    eachChild(sc, (n) => {
      if (n !== "a:gd" || adj !== undefined) return;
      const m = /^val (-?\d{1,9})$/.exec(sc.attr("fmla") ?? "");
      if (m && (sc.attr("name") === "adj" || sc.attr("name") === "adj1")) adj = Number(m[1]);
    });
    return Walk.Done;
  });
  return geomOf(prst, adj);
}
