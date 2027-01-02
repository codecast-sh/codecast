// The look of what a slide holds, as CSS built from the model's numbers. A slide is drawn in a box that is a size
// container, and every length is in `cqw` (a hundredth of the slide's width), so one slide scales to any width
// with no script. Every value here is made from a number or a color string the reader built: nothing the file
// wrote is ever put in a style as text.
import type { CSSProperties } from "react";
import type { Box, Cell, Fill, Line, Para, Run, Shape, Slide } from "./model";
import { DECK_MAX_OUTLINE_CHARS } from "./limits";

/** What drawing a slide needs: the deck's width, the object URL of each picture, and the number of the slide (for its number fields). */
export type Draw = { cx: number; urls: string[]; number: number };

const r4 = (n: number) => Math.round(n * 10_000) / 10_000;
/** A length in EMU as a share of the slide's width. */
export const cq = (emu: number, cx: number): string => `${r4((emu / cx) * 100)}cqw`;
/** A size in points, the same way (a point is 12,700 EMU). */
export const pt = (points: number, cx: number): string => cq(points * 12_700, cx);

export function fillStyle(fill: Fill | undefined, urls: string[]): CSSProperties {
  if (!fill) return {};
  if (fill.k === "solid") return { backgroundColor: fill.c };
  if (fill.k === "grad") {
    const stops = fill.stops.map(([pos, c]) => `${c} ${r4(pos)}%`).join(", ");
    return { backgroundImage: fill.radial ? `radial-gradient(circle, ${stops})` : `linear-gradient(${r4(fill.deg)}deg, ${stops})` };
  }
  const url = urls[fill.at];
  return url ? { backgroundImage: `url("${url}")`, backgroundSize: "cover", backgroundPosition: "center" } : {};
}

export function lineStyle(ln: Line | undefined, cx: number): CSSProperties {
  if (!ln) return {};
  return { border: `${cq(Math.max(ln.w, 6_350), cx)} ${ln.dash === "dot" ? "dotted" : ln.dash === "dash" ? "dashed" : "solid"} ${ln.c}`, boxSizing: "border-box" };
}

/** Where a shape sits: its box, its rotation and its flips. */
export function boxStyle(b: Box, cx: number): CSSProperties {
  const style: CSSProperties = { left: cq(b.x, cx), top: cq(b.y, cx), width: cq(b.w, cx), height: cq(b.h, cx) };
  const turn = [b.rot ? `rotate(${b.rot}deg)` : "", b.fh ? "scaleX(-1)" : "", b.fv ? "scaleY(-1)" : ""].filter(Boolean).join(" ");
  if (turn) style.transform = turn;
  return style;
}

/** A straight line from corner to corner of its box: a bar as long as the diagonal, turned to meet it. */
export function diagonalStyle(b: Box, ln: Line | undefined, cx: number): CSSProperties {
  const length = Math.hypot(b.w, b.h);
  const up = !!b.fh !== !!b.fv;
  const angle = (Math.atan2(b.h, b.w) * 180) / Math.PI;
  // The end the bar starts from, carried around the middle of the box when the shape is turned.
  const turn = ((b.rot ?? 0) * Math.PI) / 180;
  const dx = -b.w / 2;
  const dy = up ? b.h / 2 : -b.h / 2;
  const x = b.x + b.w / 2 + dx * Math.cos(turn) - dy * Math.sin(turn);
  const y = b.y + b.h / 2 + dx * Math.sin(turn) + dy * Math.cos(turn);
  return {
    left: cq(x, cx),
    top: cq(y, cx),
    width: cq(length, cx),
    height: 0,
    borderTop: ln ? `${cq(Math.max(ln.w, 6_350), cx)} ${ln.dash === "dot" ? "dotted" : ln.dash === "dash" ? "dashed" : "solid"} ${ln.c}` : "none",
    transformOrigin: "0 0",
    transform: `rotate(${r4((up ? -angle : angle) + (b.rot ?? 0))}deg)`,
  };
}

export function paraStyle(p: Para, cx: number): CSSProperties {
  const style: CSSProperties = { fontSize: pt(p.sz, cx), color: p.c, lineHeight: r4((p.line ?? 1) * 1.2) };
  if (p.algn) style.textAlign = p.algn === "c" ? "center" : p.algn === "r" ? "right" : p.algn === "j" ? "justify" : "left";
  if (p.before) style.marginTop = pt(p.before, cx);
  if (p.after) style.marginBottom = pt(p.after, cx);
  const marL = p.marL ?? 0;
  const ind = p.ind ?? 0;
  if (p.bu) {
    // A hanging bullet: the marker sits in the indent, the text starts at the margin.
    style.paddingLeft = cq(Math.max(0, marL + Math.min(0, ind)), cx);
  } else {
    if (marL) style.paddingLeft = cq(Math.max(0, marL), cx);
    if (ind) style.textIndent = cq(ind, cx);
  }
  return style;
}

export function runStyle(r: Run, cx: number): CSSProperties {
  const style: CSSProperties = {};
  if (r.b) style.fontWeight = 700;
  if (r.i) style.fontStyle = "italic";
  if (r.u || r.s) style.textDecoration = [r.u ? "underline" : "", r.s ? "line-through" : ""].filter(Boolean).join(" ");
  if (r.sz) style.fontSize = pt(r.sz, cx);
  if (r.c) style.color = r.c;
  if (r.v) {
    style.verticalAlign = r.v > 0 ? "super" : "sub";
    if (!r.sz) style.fontSize = "0.7em";
  }
  return style;
}

export function cellStyle(c: Cell): CSSProperties {
  const style: CSSProperties = {};
  if (c.fill) style.backgroundColor = c.fill;
  if (c.line) style.borderColor = c.line;
  if (c.anchor) style.verticalAlign = c.anchor === "c" ? "middle" : "bottom";
  return style;
}

// ── What a slide that is not drawn still says ──────────────────────────────

const textOfParas = (paras: Para[], into: string[], number: string) => {
  for (const p of paras) {
    const line = p.runs.map((r) => (r.n ? number : r.t)).join("").trim();
    if (line) into.push(line);
  }
};

/** What of a slide is already on the page: how many of its own shapes are in, and how many rows of a table among them. */
export type Drawn = { shapes: number; rows: (own: number) => number };

/**
 * The text of a slide in reading order, without its title: what a screen reader and find in page have of the part of a slide
 * that is not on the page. A slide that is not drawn has all of it, one that is coming onto the page piece by piece has what
 * is not in yet, so that every word is on the page once. Cut at a fixed length.
 */
export function outlineOf(slide: Slide, drawn: Drawn = { shapes: 0, rows: () => 0 }, slideNumber?: number): string {
  const number = String(slideNumber ?? "");
  const lines: string[] = [];
  let used = 0;
  for (const [at, s] of slide.shapes.entries()) {
    if (used >= DECK_MAX_OUTLINE_CHARS) break;
    const before = lines.length;
    const done = at < drawn.shapes;
    if (s.k === "sp" && s.text && !s.text.head) {
      if (!done) textOfParas(s.text.paras, lines, number);
    } else if (s.k === "tbl") {
      for (const row of s.rows.slice(done ? drawn.rows(at) : 0)) for (const cell of row.cells) textOfParas(cell.paras, lines, number);
    } else if (s.k === "pic" && s.alt && !done) lines.push(s.alt);
    for (let i = before; i < lines.length; i++) used += lines[i].length;
  }
  return lines.join("\n").slice(0, DECK_MAX_OUTLINE_CHARS);
}
