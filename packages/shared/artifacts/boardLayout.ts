// Board layout (ct-91884): turning a list of items into placed elements. The
// CLI verbs (boardVerbs.ts) and the web (paste a list, "Group into themes")
// both run these, so an agent and a person get the same clean layouts.
import type { ArtifactElement, ArtifactOp, Json } from "./core";
import { newElementKey } from "./spec";
import { boardArtFor, isBoardArt } from "./boardArt";
import type { ArtifactView } from "./spec";
import {
  BOARD_COLORS,
  BOARD_DEFAULT_SIZE,
  BOARD_SHAPES,
  elementBox,
  stickyFitHeight,
  stickyIconHeight,
  textHeight,
  textWidth,
  unionBox,
  type Box,
  type Pt,
} from "./boardGeometry";

/** One thing to place: what `place`, `add` and `timeline` read from a line. */
export type BoardItem = { kind: string; fields: Record<string, Json>; w: number; h: number };

const ITEM_KINDS = new Set(["sticky", "text", "shape", "frame", "stamp", "card", "image"]);
const ART_LEAD = /^:([a-z]+):\s+/;
const EMOJI_LEAD = /^(\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic}|\p{Emoji_Modifier})*)\s+/u;

/** "title | body" or a literal "\n" become a line break. */
export function itemText(raw: string): string {
  return raw.replace(/\\n/g, "\n").split(/\s+\|\s+/).join("\n").trim();
}

/**
 * Parse one item line: `[kind[:variant...]] text`. The kind defaults to
 * sticky. Variants are a color, a shape name or a number (text size). A
 * sticky or shape whose text starts with an emoji, or `:name:` naming a
 * bundled illustration (boardArt.ts), gets it as its icon.
 *
 *   Lock flavor | Huckleberry it is        -> yellow sticky, two lines
 *   sticky:green 🫐 Lock flavor             -> green sticky with an icon
 *   sticky:blue :rocket: Launch            -> blue sticky with the painted rocket
 *   shape:diamond:blue Ship?               -> blue diamond
 *   text:36 Launch timeline                -> 36px text
 *   card ct-4102                           -> live task card
 *   stamp 🎉                               -> stamp
 */
export function parseItem(line: string): BoardItem | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  const m = /^([a-z]+)((?::[A-Za-z0-9]+)*)(?:\s+(.*))?$/.exec(trimmed);
  let kind = "sticky";
  let variants: string[] = [];
  let rest = trimmed;
  if (m && ITEM_KINDS.has(m[1])) {
    kind = m[1];
    variants = m[2] ? m[2].slice(1).split(":") : [];
    rest = m[3] ?? "";
  } else if (m && m[2]) {
    // `circle:red Vote` is a mistyped kind, not a sticky that says so.
    throw new Error(`unknown kind "${m[1]}": use ${[...ITEM_KINDS].join(", ")} (a circle is shape:ellipse)`);
  }
  const fields: Record<string, Json> = {};
  let sizeW: number | null = null, sizeH: number | null = null;
  for (const v of variants) {
    if ((BOARD_COLORS as readonly string[]).includes(v)) fields.color = v;
    else if ((BOARD_SHAPES as readonly string[]).includes(v)) fields.shape = v;
    else if (/^\d+$/.test(v)) fields.size = Number(v);
    else if (/^w\d+$/.test(v)) sizeW = Number(v.slice(1));
    else if (/^h\d+$/.test(v)) sizeH = Number(v.slice(1));
  }
  const d = BOARD_DEFAULT_SIZE[kind];
  let w = sizeW ?? d.w, h = sizeH ?? d.h;
  if (kind === "card") {
    fields.ref = rest.trim();
    if (!fields.ref) return null;
  } else if (kind === "stamp" && /^@[\w.-]+$/.test(rest.trim())) {
    // A sticker of a person or a role: drawn as their face (or the role's art) with their name under it.
    fields.who = rest.trim().slice(1).toLowerCase();
    w = h = typeof fields.size === "number" ? fields.size : sizeW ?? sizeH ?? 56;
    fields.size = w;
  } else if (kind === "stamp") {
    const name = rest.trim().replace(/^:(.*):$/, "$1");
    fields.emoji = name || "👍";
    // A painted illustration is a sticker worth seeing; an emoji stays a small reaction.
    const base = isBoardArt(name) ? 120 : d.w;
    w = h = typeof fields.size === "number" ? fields.size : sizeW ?? sizeH ?? base;
    if (isBoardArt(name) && typeof fields.size !== "number") fields.size = w;
    if (sizeW !== null || sizeH !== null) fields.size = w;
  } else if (kind === "image") {
    fields.src = rest.trim();
    if (!fields.src) return null;
  } else if (kind === "frame") {
    fields.title = itemText(rest);
  } else {
    let text = rest;
    // A leading emoji or `:name:` (a bundled illustration) is the item's icon.
    const art = ART_LEAD.exec(text);
    const icon = art && isBoardArt(art[1]) ? art : EMOJI_LEAD.exec(text);
    if (icon && (kind === "sticky" || kind === "shape")) {
      fields.icon = icon[1];
      text = text.slice(icon[0].length);
    }
    fields.text = itemText(text);
    if (kind === "sticky") {
      if (fields.icon && sizeH === null) h = 200;
      // Long text grows the card rather than shrinking its type past reading size.
      h = stickyFitHeight(String(fields.text), w, h, stickyIconHeight(fields.icon, boardArtFor(fields.icon) !== null, w, h));
    }
    if (kind === "text") {
      const size = typeof fields.size === "number" ? fields.size : 20;
      w = sizeW ?? Math.min(Math.max(560, size * 26), Math.max(40, textWidth(String(fields.text), size) + 4));
      h = textHeight(String(fields.text), size, w);
    }
  }
  if (kind === "sticky" && !fields.color) fields.color = "yellow";
  return { kind, fields, w, h };
}

/** Give an item a new size; a sticky still grows to keep its text readable. */
export function resizeItem(item: BoardItem, w?: number, h?: number): BoardItem {
  const next = { ...item, w: w ?? item.w, h: h ?? item.h };
  if (item.kind === "stamp") {
    const size = w ?? h ?? item.w;
    return { ...item, w: size, h: size, fields: { ...item.fields, size } };
  }
  if (item.kind === "sticky") {
    next.h = stickyFitHeight(String(item.fields.text ?? ""), next.w, next.h, stickyIconHeight(item.fields.icon, boardArtFor(item.fields.icon) !== null, next.w, next.h));
  }
  if (item.kind === "text" && w !== undefined && h === undefined) {
    next.h = textHeight(String(item.fields.text ?? ""), typeof item.fields.size === "number" ? item.fields.size : 20, next.w);
  }
  return next;
}

export function parseItems(input: string): BoardItem[] {
  const out: BoardItem[] = [];
  for (const line of input.split("\n")) {
    const item = parseItem(line);
    if (item) out.push(item);
  }
  return out;
}

// ── Where things go ───────────────────────────────────────────────────────

/** The box around everything on the board, or null when it is empty. */
export function contentBox(view: Pick<ArtifactView, "elements">): Box | null {
  return unionBox(view.elements.filter((e) => e.kind !== "connector").map(elementBox));
}

/** The z just above every element. */
export function nextZ(view: Pick<ArtifactView, "elements">): number {
  let z = 0;
  for (const e of view.elements) if (typeof e.z === "number" && e.z >= z) z = e.z + 1;
  return z;
}

/** The z just below every element (for roads and frames that go under). */
export function bottomZ(view: Pick<ArtifactView, "elements">): number {
  let z = 0;
  for (const e of view.elements) if (typeof e.z === "number" && e.z <= z) z = e.z - 1;
  return z;
}

/** Where new content goes when no spot is named: below what is there, left-aligned. */
export function freeSpot(view: Pick<ArtifactView, "elements">, gap = 120): Pt {
  const b = contentBox(view);
  return b ? { x: Math.round(b.x), y: Math.round(b.y + b.h + gap) } : { x: 0, y: 0 };
}

export type GridOpts = { cols: number; gap: number; at: Pt };

/** Top-left of each item in a grid whose rows are as tall as their tallest item. */
export function gridPositions(sizes: readonly { w: number; h: number }[], opts: GridOpts): Pt[] {
  const cols = Math.max(1, Math.floor(opts.cols));
  const colW: number[] = [];
  const rowH: number[] = [];
  sizes.forEach((s, i) => {
    const c = i % cols, row = Math.floor(i / cols);
    colW[c] = Math.max(colW[c] ?? 0, s.w);
    rowH[row] = Math.max(rowH[row] ?? 0, s.h);
  });
  const colX: number[] = [];
  let x = opts.at.x;
  for (let c = 0; c < colW.length; c++) { colX[c] = x; x += colW[c] + opts.gap; }
  const rowY: number[] = [];
  let y = opts.at.y;
  for (let row = 0; row < rowH.length; row++) { rowY[row] = y; y += rowH[row] + opts.gap; }
  return sizes.map((_, i) => ({ x: colX[i % cols], y: rowY[Math.floor(i / cols)] }));
}

/** A near-square column count for n items, capped. */
export function squareCols(n: number, max = 6): number {
  return Math.max(1, Math.min(max, Math.ceil(Math.sqrt(n))));
}

/**
 * Tidy up (FigJam's): a loose set of boxes laid into an even grid from its
 * top-left corner, in reading order. Rows the set already has keep their
 * length; a pile with no rows becomes a near-square grid.
 */
export function tidyBoxes(boxes: ReadonlyMap<string, { x: number; y: number; w: number; h: number }>, gap = 24): Map<string, Pt> {
  const entries = [...boxes.entries()];
  const out = new Map<string, Pt>();
  if (entries.length < 2) return out;
  // Reading order: rows are boxes whose middles, or tops (a tidied row aligns tops), sit within half a box height of the row's first.
  const byY = entries.sort((a, b) => a[1].y + a[1].h / 2 - (b[1].y + b[1].h / 2));
  const rows: (typeof entries)[] = [];
  for (const e of byY) {
    const row = rows[rows.length - 1];
    const mid = e[1].y + e[1].h / 2;
    const tol = Math.min(row?.[0][1].h ?? 0, e[1].h) / 2;
    if (row && (Math.abs(mid - (row[0][1].y + row[0][1].h / 2)) < tol || Math.abs(e[1].y - row[0][1].y) < tol)) row.push(e);
    else rows.push([e]);
  }
  for (const row of rows) row.sort((a, b) => a[1].x - b[1].x);
  const order = rows.flat();
  const cols = rows.length > 1 && rows[0].length > 1 ? rows[0].length : squareCols(order.length, 8);
  const at = { x: Math.min(...order.map(([, b]) => b.x)), y: Math.min(...order.map(([, b]) => b.y)) };
  const spots = gridPositions(order.map(([, b]) => b), { cols, gap, at });
  order.forEach(([k], i) => out.set(k, { x: Math.round(spots[i].x), y: Math.round(spots[i].y) }));
  return out;
}

/** Put ops for items at the given positions, each above the last. Returns keys in order. */
export function placeItems(items: readonly BoardItem[], at: readonly Pt[], z0: number): { ops: ArtifactOp[]; keys: string[] } {
  const ops: ArtifactOp[] = [];
  const keys: string[] = [];
  items.forEach((item, i) => {
    const k = newElementKey("el");
    keys.push(k);
    const sized: Record<string, Json> = item.kind === "stamp" ? {} : { w: item.w, h: item.h };
    ops.push({ k, put: { kind: item.kind, x: at[i].x, y: at[i].y, ...sized, ...item.fields, z: z0 + i } });
  });
  return { ops, keys };
}

// ── Timeline ──────────────────────────────────────────────────────────────

export type TimelineStop = { label: string; title: string; body?: string; icon?: string; color?: string };

/** `Day 1 | Lock flavor | Huckleberry it is | 🫐 | yellow` per line. Only label and title are required. */
export function parseTimeline(input: string): TimelineStop[] {
  const out: TimelineStop[] = [];
  for (const raw of input.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/\s*\|\s*/).map((p) => p.trim());
    const [label, title = "", body, icon, color] = parts;
    if (!label) continue;
    const art = icon ? /^:?([a-z]+):?$/.exec(icon) : null;
    out.push({
      label,
      title: title.replace(/\\n/g, "\n"),
      ...(body ? { body: body.replace(/\\n/g, "\n") } : {}),
      ...(icon ? { icon: art && isBoardArt(art[1]) ? art[1] : icon } : {}),
      ...(color && (BOARD_COLORS as readonly string[]).includes(color) ? { color } : {}),
    });
  }
  return out;
}

export type TimelineOpts = { at: Pt; step?: number; title?: string; subtitle?: string; road?: string; pill?: string; zBase: number; zRoad: number };

/**
 * An illustrated timeline like a launch plan: a winding road rising left to
 * right, a pill per stop on the road, and a card per stop alternating above
 * and below it on a short stem. Every stop is its own element, so people and
 * agents can move, recolor or replace any of them afterwards.
 */
export function timelineOps(stops: readonly TimelineStop[], opts: TimelineOpts): { ops: ArtifactOp[]; keys: string[] } {
  const ops: ArtifactOp[] = [];
  const keys: string[] = [];
  const n = stops.length;
  if (n === 0) return { ops, keys };
  const step = opts.step ?? 190;
  const cardW = 200;
  const hasIcon = stops.some((s) => s.icon);
  const cardH = hasIcon ? 196 : 148;
  const stem = 56;
  const rise = Math.min(200, 40 * (n - 1));
  const { x: x0, y: y0 } = opts.at;
  const headerH = opts.title ? (opts.subtitle ? 104 : 72) : 0;
  const base = y0 + headerH + cardH + stem + 40 + rise;
  const roadX = (i: number) => x0 + cardW / 2 + 40 + i * step;
  const roadY = (i: number) => {
    const t = n === 1 ? 0 : i / (n - 1);
    return Math.round(base - rise * t + (i % 2 === 0 ? 10 : -10));
  };
  let z = opts.zBase;
  const add = (op: ArtifactOp) => { ops.push(op); keys.push(op.k); };

  if (opts.title) {
    add({ k: newElementKey("el"), put: { kind: "text", x: x0, y: y0, text: opts.title, size: 36, weight: "bold", z: z++ } });
    if (opts.subtitle) add({ k: newElementKey("el"), put: { kind: "text", x: x0, y: y0 + 54, text: opts.subtitle, size: 16, color: "gray", z: z++ } });
  }

  // The road: one smooth stroke through every stop, overshooting both ends.
  const pts: number[] = [];
  const first = { x: roadX(0) - step * 0.7, y: roadY(0) + 14 };
  const last = { x: roadX(n - 1) + step * 0.7, y: roadY(n - 1) - 14 };
  const roadPts: Pt[] = [first, ...stops.map((_, i) => ({ x: roadX(i), y: roadY(i) })), last];
  const ox = Math.round(first.x), oy = Math.round(Math.min(...roadPts.map((p) => p.y)));
  for (const p of roadPts) pts.push(Math.round(p.x - ox), Math.round(p.y - oy));
  add({ k: newElementKey("el"), put: { kind: "pen", x: ox, y: oy, points: pts, width: 22, color: opts.road ?? "orange", opacity: 0.8, smooth: true, z: opts.zRoad } });

  stops.forEach((s, i) => {
    const cx = roadX(i), cy = roadY(i);
    const above = i % 2 === 0;
    const cardKey = newElementKey("el");
    // The last stop is the outcome the plan builds to: a bigger card, green unless named.
    const goal = n > 1 && i === n - 1;
    const text = s.body ? `${s.title}\n${s.body}` : s.title;
    const w = goal ? Math.round(cardW * 1.3) : cardW;
    const h0 = goal ? Math.round(cardH * 1.2) : cardH;
    const h = stickyFitHeight(text, w, h0, stickyIconHeight(s.icon, boardArtFor(s.icon) !== null, w, h0));
    const cardY = above ? cy - stem - 16 - h : cy + stem + 16;
    add({ k: cardKey, put: { kind: "sticky", x: Math.round(cx - w / 2), y: cardY, w, h, text, color: s.color ?? (goal ? "green" : "yellow"), ...(s.icon ? { icon: s.icon } : {}), z: z++ } });
    const pillW = Math.max(72, textWidth(s.label, 13) + 28);
    const pillKey = newElementKey("el");
    add({ k: pillKey, put: { kind: "shape", shape: "pill", x: Math.round(cx - pillW / 2), y: cy - 15, w: pillW, h: 30, text: s.label, color: opts.pill ?? "red", solid: true, z: z++ } });
    add({ k: newElementKey("el"), put: { kind: "connector", from: cardKey, to: pillKey, arrow: "none", color: "gray", z: opts.zRoad + 1 } });
  });
  return { ops, keys };
}

// ── Themes ────────────────────────────────────────────────────────────────

export type Theme = { title: string; keys: string[] };

/** `Theme name: el_a el_b el_c` per line. */
export function parseThemes(input: string): Theme[] {
  const out: Theme[] = [];
  for (const raw of input.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.lastIndexOf(":");
    if (i <= 0) continue;
    const keys = line.slice(i + 1).split(/[\s,]+/).filter(Boolean);
    if (keys.length) out.push({ title: line.slice(0, i).trim(), keys });
  }
  return out;
}

const THEME_COLORS = ["blue", "green", "violet", "orange", "cyan", "pink", "yellow", "red"] as const;

/**
 * Group elements into titled frames, one per theme, side by side, each
 * holding its members in a tidy grid. Members keep their keys, so connectors
 * and references to them stay intact.
 */
export function themesOps(view: ArtifactView, themes: readonly Theme[], at: Pt | null, zFrame: number): { ops: ArtifactOp[]; keys: string[]; missing: string[] } {
  const ops: ArtifactOp[] = [];
  const keys: string[] = [];
  const missing: string[] = [];
  const members = themes.map((t) => t.keys.map((k) => view.get(k)).filter((e): e is ArtifactElement => {
    return !!e && e.kind !== "connector";
  }));
  themes.forEach((t) => t.keys.forEach((k) => { if (!view.get(k)) missing.push(k); }));
  const allBoxes = members.flat().map(elementBox);
  const origin = at ?? (unionBox(allBoxes) ? { x: Math.round(unionBox(allBoxes)!.x), y: Math.round(unionBox(allBoxes)!.y) } : freeSpot(view));
  const pad = 32, head = 56, gap = 24, between = 64;
  let x = origin.x;
  themes.forEach((t, ti) => {
    const els = members[ti];
    if (els.length === 0) return;
    const sizes = els.map((e) => { const b = elementBox(e); return { w: b.w, h: b.h }; });
    const pos = gridPositions(sizes, { cols: Math.min(3, squareCols(els.length)), gap, at: { x: x + pad, y: origin.y + head } });
    const inner = unionBox(pos.map((p, i) => ({ x: p.x, y: p.y, w: sizes[i].w, h: sizes[i].h })))!;
    const frame = { x, y: origin.y, w: inner.x + inner.w + pad - x, h: inner.y + inner.h + pad - origin.y };
    const fk = newElementKey("el");
    ops.push({ k: fk, put: { kind: "frame", ...frame, title: t.title, color: THEME_COLORS[ti % THEME_COLORS.length], z: zFrame } });
    keys.push(fk);
    els.forEach((e, i) => {
      ops.push({ k: e.key, set: { x: pos[i].x, y: pos[i].y } });
      keys.push(e.key);
    });
    x += frame.w + between;
  });
  return { ops, keys, missing };
}

/** A frame that wraps the given elements, with room for its title. */
export function frameAround(boxes: readonly Box[], title: string, z: number, padding = 40, color?: string): ArtifactOp | null {
  const b = unionBox(boxes);
  if (!b) return null;
  return {
    k: newElementKey("el"),
    put: { kind: "frame", x: Math.round(b.x - padding), y: Math.round(b.y - padding - 24), w: Math.round(b.w + padding * 2), h: Math.round(b.h + padding * 2 + 24), title, ...(color ? { color } : {}), z },
  };
}

// ── Copy, paste, duplicate ────────────────────────────────────────────────

/**
 * Put ops for copies of `els` with fresh keys, shifted by (dx, dy) and
 * stacked above everything from `z0`. Connectors come along when both of
 * their ends do (re-pointed at the copies), or when the end they leave out
 * still exists on the board (`exists`). Groups get fresh ids, so a copy of
 * a group is its own group. Copy a folded frame together with its holds
 * (carriedKeys) so the copy has something to hide.
 */
export function cloneOps(els: readonly ArtifactElement[], dx: number, dy: number, z0: number, exists: (key: string) => boolean = () => false): { ops: ArtifactOp[]; keys: string[]; map: Map<string, string> } {
  const keyMap = new Map(els.map((e) => [e.key, newElementKey("el")]));
  const groupMap = new Map<string, string>();
  const ops: ArtifactOp[] = [];
  const sorted = [...els].sort((a, b) => (Number(a.z) || 0) - (Number(b.z) || 0));
  let z = z0;
  for (const e of sorted) {
    const { key, kind, rev, by, at, ...fields } = e as any;
    const out: Record<string, Json> = { ...fields, z: z++ };
    if (kind === "connector") {
      const ends = ["from", "to"] as const;
      let ok = true;
      for (const end of ends) {
        const ref = fields[end];
        if (typeof ref !== "string") continue;
        if (keyMap.has(ref)) out[end] = keyMap.get(ref)!;
        else if (!exists(ref)) ok = false;
      }
      if (!ok) continue;
      for (const [fx, fy] of [["x1", "y1"], ["x2", "y2"]] as const) {
        if (typeof fields[fx] === "number") out[fx] = fields[fx] + dx;
        if (typeof fields[fy] === "number") out[fy] = fields[fy] + dy;
      }
    } else {
      if (typeof fields.x === "number") out.x = Math.round(fields.x + dx);
      if (typeof fields.y === "number") out.y = Math.round(fields.y + dy);
    }
    // A folded frame's copy hides the copies of what it holds, never the originals.
    if (kind === "frame" && fields.collapsed && Array.isArray(fields.collapsed.holds)) {
      out.collapsed = { ...fields.collapsed, holds: fields.collapsed.holds.filter((k: string) => keyMap.has(k)).map((k: string) => keyMap.get(k)!) };
    }
    // A piece of a crux map belongs to the copy of its map, or to no map: never two claims on one place in the tree.
    if (typeof fields.map === "string") {
      if (keyMap.has(fields.map)) out.map = keyMap.get(fields.map)!;
      else { delete out.map; delete out.slot; delete out.drawn; delete out.under; }
    }
    if (typeof fields.group === "string") {
      if (!groupMap.has(fields.group)) groupMap.set(fields.group, newElementKey("g"));
      out.group = groupMap.get(fields.group)!;
    }
    ops.push({ k: keyMap.get(key)!, put: { kind, ...out } as any });
  }
  return { ops, keys: ops.map((o) => o.k), map: keyMap };
}

/**
 * The offset that moves a block of new content (its box) off everything
 * already on the board: the nearest clear spot on a ring search outward,
 * preferring down and right. Pasted lists and dropped content land beside
 * what is there, never on top of it.
 */
export function clearOffset(block: Box, taken: readonly Box[], step = 40, maxRings = 30): Pt {
  const gap = 24;
  const hits = (dx: number, dy: number) => {
    const b = { x: block.x + dx - gap, y: block.y + dy - gap, w: block.w + gap * 2, h: block.h + gap * 2 };
    return taken.some((t) => t.x < b.x + b.w && b.x < t.x + t.w && t.y < b.y + b.h && b.y < t.y + t.h);
  };
  if (!hits(0, 0)) return { x: 0, y: 0 };
  for (let ring = 1; ring <= maxRings; ring++) {
    const d = ring * step;
    const candidates: Pt[] = [];
    for (let i = -ring; i <= ring; i++) {
      candidates.push({ x: i * step, y: d }, { x: d, y: i * step }, { x: i * step, y: -d }, { x: -d, y: i * step });
    }
    candidates.sort((a, b) => Math.hypot(a.x, a.y) - Math.hypot(b.x, b.y) || (b.x + b.y) - (a.x + a.y));
    for (const c of candidates) if (!hits(c.x, c.y)) return c;
  }
  return { x: 0, y: 0 };
}

// ── Matrix ────────────────────────────────────────────────────────────────

export type MatrixRow = { label: string; cells: (BoardItem | null)[] };

/** `Row label :: item :: item` per line; `-` leaves a cell empty. */
export function parseMatrix(input: string): MatrixRow[] {
  const out: MatrixRow[] = [];
  for (const raw of input.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const [label, ...cells] = line.split(/\s*::\s*/);
    out.push({ label: label.trim(), cells: cells.map((c) => (c.trim() === "-" || !c.trim() ? null : parseItem(c))) });
  }
  return out;
}

export type MatrixOpts = { at: Pt; cols: readonly string[]; cell: { w: number; h: number }; gap: number; title?: string; colColor?: string; zFrame: number; z: number };

/**
 * A grid of rows by columns (a journey map, a comparison, a swimlane plan):
 * a header pill per column, then each row as a titled band holding one item
 * per column. Every cell in a column has the column's width; a row is as tall
 * as its tallest cell, so long text grows its row instead of overflowing.
 */
export function matrixOps(rows: readonly MatrixRow[], opts: MatrixOpts): { ops: ArtifactOp[]; keys: string[] } {
  const ops: ArtifactOp[] = [];
  let z = opts.z;
  const { at, cell, gap } = opts;
  const ncols = Math.max(opts.cols.length, ...rows.map((r) => r.cells.length));
  const pad = 24;
  let y = at.y;
  if (opts.title) {
    ops.push({ k: newElementKey("el"), put: { kind: "text", x: at.x, y, text: opts.title, size: 36, weight: "bold", z: z++ } });
    y += 76;
  }
  const colX = (c: number) => at.x + pad + c * (cell.w + gap);
  opts.cols.forEach((name, c) => {
    ops.push({ k: newElementKey("el"), put: { kind: "shape", shape: "pill", x: colX(c), y, w: cell.w, h: 36, text: name, color: opts.colColor ?? "blue", solid: true, z: z++ } });
  });
  if (opts.cols.length) y += 36 + 48;
  const width = pad * 2 + ncols * cell.w + (ncols - 1) * gap;
  for (const row of rows) {
    const sized = row.cells.map((it) => (it ? resizeItem(it, cell.w, it.kind === "sticky" || it.kind === "shape" ? cell.h : undefined) : null));
    const rowH = Math.max(cell.h, ...sized.map((it) => (it ? it.h : 0)));
    ops.push({ k: newElementKey("el"), put: { kind: "frame", x: at.x, y, w: width, h: rowH + pad * 2, title: row.label, color: "gray", z: opts.zFrame } });
    sized.forEach((it, c) => {
      if (!it) return;
      const k = newElementKey("el");
      const box: Record<string, Json> = it.kind === "stamp" ? {} : { w: it.w, h: it.kind === "sticky" || it.kind === "shape" ? rowH : it.h };
      ops.push({ k, put: { kind: it.kind, x: colX(c), y: y + pad, ...box, ...it.fields, z: z++ } });
    });
    y += rowH + pad * 2 + 52;
  }
  return { ops, keys: ops.map((o) => o.k) };
}

// ── Crux map ──────────────────────────────────────────────────────────────

/** A disagreement as a tree: the question, the cruxes under it, each crux's sides with the faces of who holds them. */
export type CruxMap = {
  root: string;
  cruxes: { text: string; named: boolean; sides: { text: string; who: string[] }[] }[];
  agreed: { text: string; who: string[] }[];
  settle: string[];
};

const CRUX_SECTION = /^(agreed|settle|ways to settle it)\s*:\s*$/i;
const CRUX_REF = /^(?:(?:ct|pl|pri|in|chg)-\d+|jx[0-9a-z]{5,}|doc:\S+|#\d+)$/i;

/** Trailing `@handle`s off a line: the words and the lowercased handles. */
function faces(line: string): { text: string; who: string[] } {
  const who: string[] = [];
  let text = line;
  for (let m = /\s+@([a-z0-9][\w.-]*)\s*$/i.exec(text); m; m = /\s+@([a-z0-9][\w.-]*)\s*$/i.exec(text)) {
    who.unshift(m[1].toLowerCase());
    text = text.slice(0, m.index);
  }
  return { text: text.trim(), who: [...new Set(who)] };
}

/**
 * Read a crux map from indented lines:
 *
 *   Rewrite the billing service this quarter, or keep patching it?
 *     Is the outage rate rising?
 *       Yes: three outages since June @dana
 *       No: one root cause, fixed @lee @ravi
 *   Agreed:
 *     Billing can't page anyone twice a week @dana @lee
 *   Settle:
 *     Count last quarter's pages before Friday
 *     ct-1234
 *     Open: would a page count settle it?
 *
 * The least-indented first line is the question; lines under it are cruxes (★
 * marks the one the room named), lines under a crux are its sides. `Agreed:` and
 * `Settle:` start their sections at any indent. Errors say what to change.
 */
export function parseCruxMap(input: string): CruxMap {
  const map: CruxMap = { root: "", cruxes: [], agreed: [], settle: [] };
  const rows = input.split("\n").filter((r) => r.trim() && !r.trim().startsWith("#")).map((r) => ({ indent: r.replace(/\t/g, "  ").search(/\S/), line: r.trim().replace(/^[-*]\s+/, "") }));
  // A tree pasted with every line indented reads as if it were not.
  const base = Math.min(...rows.map((r) => r.indent));
  let section: "tree" | "agreed" | "settle" = "tree";
  let cruxIndent = -1;
  for (const { indent: raw, line } of rows) {
    const indent = raw - base;
    const head = CRUX_SECTION.exec(line);
    if (head) { section = head[1].toLowerCase() === "agreed" ? "agreed" : "settle"; continue; }
    if (section === "agreed") { map.agreed.push(faces(line)); continue; }
    if (section === "settle") { map.settle.push(faces(line).text); continue; }
    if (indent === 0) {
      if (map.root) throw new Error(`one question per map: "${line}" is a second unindented line (indent it under the question, or start Agreed: or Settle:)`);
      map.root = line;
      continue;
    }
    if (!map.root) throw new Error("start with the question in dispute on an unindented line");
    if (cruxIndent < 0) cruxIndent = indent;
    if (indent <= cruxIndent) {
      const named = line.startsWith("★");
      map.cruxes.push({ text: named ? `★ ${line.slice(1).trim()}` : line, named, sides: [] });
    } else map.cruxes[map.cruxes.length - 1].sides.push(faces(line));
  }
  if (!map.root) throw new Error("no question: the first unindented line is the question in dispute");
  if (map.cruxes.length === 0) throw new Error("no cruxes: indent under the question each underlying question whose answer would change someone's mind");
  if (map.cruxes.length > 4) throw new Error(`merge cruxes: at most 4 (this has ${map.cruxes.length})`);
  for (const c of map.cruxes) if (c.sides.length < 2) throw new Error(`a crux needs at least two sides, indented under it: "${c.text}"`);
  if (map.agreed.length > 3) throw new Error(`merge agreements: at most 3 under Agreed: (this has ${map.agreed.length})`);
  const open = map.settle.filter((s) => /^open:/i.test(s));
  if (open.length > 1) throw new Error("one Open: line under Settle:");
  if (map.settle.length - open.length > 4) throw new Error(`at most 4 ways to settle it (this has ${map.settle.length - open.length})`);
  // The Open line reads last.
  map.settle = [...map.settle.filter((s) => !/^open:/i.test(s)), ...open];
  return map;
}

/** Every face the map draws, by slot, with the slot of the piece it sits on and whose face it is. */
export function cruxMapFaces(map: CruxMap): { slot: string; host: string; who: string }[] {
  const on = (host: string, who: readonly string[]) => who.map((w) => ({ slot: `face:${host}:${w}`, host, who: w }));
  return [...map.cruxes.flatMap((c, i) => c.sides.flatMap((s, j) => on(`side:${i}:${j}`, s.who))), ...map.agreed.flatMap((a, i) => on(`agreed:${i}`, a.who))];
}

export type CruxMapOpts = {
  at: Pt;
  frame: string;
  z: number;
  zFrame: number;
  title: string;
  ref?: string;
  /** A redraw: the key a slot reuses (the agent's old piece that said the same words), so arrows into the map stay attached. */
  keys?: ReadonlyMap<string, string>;
  /** A redraw: slots a person's piece already says, word for word. It stays as it is (faces go on its real edge) and the slot is not drawn again. */
  held?: ReadonlyMap<string, { key: string; box: Box }>;
  /** A redraw: every person's element in the frame. New pieces land clear of them. */
  avoid?: readonly Box[];
};

/** The pieces of a map that say something, by slot, with the words each says: what a redraw matches old pieces against. */
export function cruxMapSlots(map: CruxMap): { slot: string; text: string }[] {
  return [
    { slot: "root", text: map.root },
    ...map.cruxes.flatMap((c, i) => [{ slot: `crux:${i}`, text: c.text }, ...c.sides.map((s, j) => ({ slot: `side:${i}:${j}`, text: s.text }))]),
    ...map.agreed.map((a, i) => ({ slot: `agreed:${i}`, text: a.text })),
    ...map.settle.map((s, i) => ({ slot: `settle:${i}`, text: s })),
  ];
}

const MAP = { pad: 40, band: 24, gap: 40, row: 60, side: 260, minCol: 360, face: 56, faceStep: 64, card: { w: 320, h: 168 } };

function shapeHeight(text: string, w: number): number {
  return Math.max(100, textHeight(text, 20, w - 48) + 40);
}

/** A sticky wide enough for its faces along the bottom edge. */
function faceWidth(n: number): number {
  return Math.max(MAP.side, 16 + MAP.faceStep * n);
}

/**
 * Lay a crux map out inside one frame (key `opts.frame`) at `opts.at`: the
 * question across the top, a column per crux with its sides under it and the
 * faces of who holds each on the sticky's bottom edge, then Agreed and Ways to
 * settle it. Every element carries `map: <frame>` and a `slot` naming its place
 * in the tree (`side:1:0`, `face:side:1:0:dana`), so `map --in` redraws it on
 * the same keys; the frame carries `layout: "map"` so nothing else re-lays it.
 */
export function cruxMapOps(map: CruxMap, opts: CruxMapOpts): { ops: ArtifactOp[]; keys: string[]; frame: ArtifactOp; faces: number; slots: Map<string, string>; kept: string[] } {
  const ops: ArtifactOp[] = [];
  const slots = new Map<string, string>();
  const kept: string[] = [];
  let z = opts.z;
  // A person's kept pieces stay where they are; a new piece that would land on one moves clear of it.
  const heldBoxes = opts.avoid ?? [];
  const placed = new Map<string, Box>();
  const put = (slot: string, fields: Record<string, Json>): string => {
    const held = opts.held?.get(slot);
    if (held) { kept.push(held.key); placed.set(slot, held.box); slots.set(slot, held.key); return held.key; }
    if (fields.kind !== "connector" && fields.kind !== "stamp" && typeof fields.x === "number" && typeof fields.y === "number") {
      const box = { x: fields.x, y: fields.y, w: Number(fields.w ?? 0), h: Number(fields.h ?? 0) };
      const off = heldBoxes.length ? clearOffset(box, heldBoxes) : { x: 0, y: 0 };
      fields = { ...fields, x: box.x + off.x, y: box.y + off.y };
      placed.set(slot, { ...box, x: box.x + off.x, y: box.y + off.y });
    }
    const k = opts.keys?.get(slot) ?? newElementKey("el");
    slots.set(slot, k);
    // What this piece says as drawn: a redraw finds it again by these words even when the tree's order changes.
    const drawn = typeof fields.text === "string" ? { drawn: fields.text } : typeof fields.ref === "string" ? { drawn: fields.ref } : {};
    ops.push({ k, put: { ...fields, ...drawn, map: opts.frame, slot, z: z++ } as any });
    return k;
  };
  const arrow = (from: string, fromSlot: string, to: string, toSlot: string) => put(`arrow:${fromSlot}>${toSlot}`, { kind: "connector", from, to, arrow: "end", curve: "elbow" });
  let nFaces = 0;
  let faceBottom = -Infinity;
  // Faces sit on the host's bottom edge (a person's kept sticky: its real edge), wrapping to a second row when the edge is full.
  const stamp = (host: string, s: { x: number; y: number; w: number; h: number }, who: readonly string[]) => {
    const b = placed.get(host) ?? s;
    const perRow = Math.max(1, Math.floor((b.w - 8) / MAP.faceStep));
    who.forEach((w, i) => {
      nFaces++;
      const y = b.y + b.h - MAP.face / 2 + Math.floor(i / perRow) * MAP.faceStep;
      put(`face:${host}:${w}`, { kind: "stamp", who: w, size: MAP.face, x: b.x + 8 + MAP.faceStep * (i % perRow), y });
      // The face and its name pill under it.
      faceBottom = Math.max(faceBottom, y + MAP.face + 16);
    });
  };
  const stickyH = (text: string, w: number) => stickyFitHeight(text, w, 160, 0);

  const ox = opts.at.x + MAP.pad, oy = opts.at.y + MAP.pad + MAP.band;
  const spans = map.cruxes.map((c) => c.sides.reduce((w, s) => w + faceWidth(s.who.length), 0) + (c.sides.length - 1) * MAP.gap);
  const cols = spans.map((w) => Math.max(MAP.minCol, w));
  const width = cols.reduce((a, b) => a + b, 0) + (cols.length - 1) * MAP.gap;

  const rootH = shapeHeight(map.root, width);
  const root = put("root", { kind: "shape", shape: "rect", color: "violet", text: map.root, x: ox, y: oy, w: width, h: rootH });

  const cruxY = oy + rootH + MAP.row;
  const cruxH = Math.max(...map.cruxes.map((c, i) => shapeHeight(c.text, cols[i])));
  const sideY = cruxY + cruxH + MAP.row;
  const sideH = Math.max(...map.cruxes.flatMap((c) => c.sides.map((s) => stickyH(s.text, faceWidth(s.who.length)))));
  let x = ox;
  map.cruxes.forEach((c, i) => {
    const cs = `crux:${i}`;
    const crux = put(cs, { kind: "shape", shape: "rect", color: c.named ? "orange" : "yellow", text: c.text, x, y: cruxY, w: cols[i], h: cruxH });
    arrow(root, "root", crux, cs);
    let sx = x + (cols[i] - spans[i]) / 2;
    c.sides.forEach((s, j) => {
      const ss = `side:${i}:${j}`, w = faceWidth(s.who.length);
      // `under` holds the words of the crux this side hangs from: a side is the same side only under the same question.
      const k = put(ss, { kind: "sticky", color: "blue", text: s.text, under: c.text, x: sx, y: sideY, w, h: sideH });
      arrow(crux, cs, k, ss);
      stamp(ss, { x: sx, y: sideY, w, h: sideH }, s.who);
      sx += w + MAP.gap;
    });
    x += cols[i] + MAP.gap;
  });

  // Agreed on the left, ways to settle it on the right, each under its own label.
  const sidesBottom = Math.max(sideY + sideH + MAP.face / 2, faceBottom);
  const lowY = sidesBottom + MAP.row;
  let right = ox + width, bottom = sidesBottom;
  let lx = ox;
  type Item = { slot: string; kind: string; fields: Record<string, Json>; w: number; h: number; who?: string[] };
  const block = (label: string, items: Item[]) => {
    if (!items.length) return;
    put(`label:${label}`, { kind: "text", text: `**${label}**`, size: 24, x: lx, y: lowY });
    const y = lowY + 48;
    let ix = lx;
    for (const it of items) {
      put(it.slot, { kind: it.kind, ...it.fields, x: ix, y, w: it.w, h: it.h });
      if (it.who) stamp(it.slot, { x: ix, y, w: it.w, h: it.h }, it.who);
      bottom = Math.max(bottom, y + it.h + (it.who?.length ? MAP.face / 2 : 0));
      ix += it.w + MAP.gap;
    }
    right = Math.max(right, ix - MAP.gap);
    lx = ix + MAP.gap;
  };
  const agreedH = Math.max(0, ...map.agreed.map((a) => stickyH(a.text, faceWidth(a.who.length))));
  block("Agreed", map.agreed.map((a, i): Item => ({ slot: `agreed:${i}`, kind: "sticky", fields: { text: a.text, color: "green" }, w: faceWidth(a.who.length), h: agreedH, who: a.who })));
  block("Ways to settle it", map.settle.map((s, i): Item => {
    if (CRUX_REF.test(s)) return { slot: `settle:${i}`, kind: "card", fields: { ref: s.toLowerCase() }, w: MAP.card.w, h: MAP.card.h };
    return { slot: `settle:${i}`, kind: "sticky", fields: { text: s, color: /^open:/i.test(s) ? "violet" : "blue" }, w: MAP.side, h: stickyH(s, MAP.side) };
  }));

  const frame: ArtifactOp = {
    k: opts.frame,
    put: {
      kind: "frame", layout: "map", title: opts.title, ...(opts.ref ? { ref: opts.ref } : {}),
      x: opts.at.x, y: opts.at.y, w: Math.round(right + MAP.pad - opts.at.x), h: Math.round(bottom + MAP.pad - opts.at.y), z: opts.zFrame,
    },
  };
  return { ops, keys: ops.map((o) => o.k), frame, faces: nFaces, slots, kept };
}
