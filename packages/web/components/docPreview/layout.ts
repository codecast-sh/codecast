// How the blocks of a document are laid out for drawing: consecutive list
// paragraphs become nested lists (a `ul` or `ol` per level, so a screen reader
// hears a list), and the whole is cut into pieces small enough to draw one after
// another instead of in one long task. The same cut is made of a long table's rows and a long list's items.
import type { CSSProperties } from "react";
import type { Block, Para } from "./model";

export type ListItem = { para: Para; sub: ListGroup[] };
export type ListGroup = { ordered: boolean; items: ListItem[] };
export type Group = { k: "block"; block: Block } | { k: "list"; list: ListGroup };

/** Runs of list paragraphs as lists nested by level; every other block stands alone. A list that starts deeper than level 0, or jumps a level, nests one step from what is open. */
export function groupBlocks(blocks: Block[]): Group[] {
  const out: Group[] = [];
  /** The lists open from the outermost in, each with the level of its items, and the item it sits in. */
  let open: Array<{ list: ListGroup; level: number; host?: ListItem }> = [];
  for (const block of blocks) {
    if (block.k !== "p" || !block.list) {
      open = [];
      out.push({ k: "block", block });
      continue;
    }
    const { level, ordered } = block.list;
    while (open.length > 1 && open[open.length - 1].level > level) open.pop();
    const top = open[open.length - 1];
    const fresh = (host?: ListItem) => {
      const list: ListGroup = { ordered, items: [] };
      if (host) host.sub.push(list);
      else out.push({ k: "list", list });
      open.push({ list, level, host });
    };
    if (!top) fresh();
    else if (level > top.level) fresh(top.list.items[top.list.items.length - 1]);
    else if (top.list.ordered !== ordered) {
      // The kind of list changed at the same level: the new list is the old one's sibling.
      const host = top.host;
      open.pop();
      fresh(host);
    }
    open[open.length - 1].list.items.push({ para: block, sub: [] });
  }
  return out;
}

/** Characters of text that cost one unit of drawing (a unit is about a run: 1,000,000 characters took 95 ms), and line breaks that do (a line break is a line the page lays out: 12 us in a page of many). */
export const CHARS_PER_UNIT = 100;
export const LINES_PER_UNIT = 1;

/**
 * What a character costs the page to lay out, in ticks (a hundredth of a unit). Measured in Chromium, one run of 188,000 of
 * the same character took no time at all for what the page draws as it is (Latin, Latin-1, CJK, kana, hangul, emoji, the
 * spaces), and a tab 130 ms, a next line 1.4 s: the page lays those out one by one, as a line each. The letters of another
 * script (Cyrillic, Greek, Hebrew), a combining mark, a joiner, a bidi control, a private-use or unassigned code point, an
 * arrow, a bullet cost between 0.3 and 6 s, and Thai and Arabic more. So a plain character is one tick, a control (the tab,
 * the line break, the next line) and the CJK punctuation a line, and any other character most of one.
 */
export const TICKS_PER_UNIT = CHARS_PER_UNIT;
const LINE_TICKS = TICKS_PER_UNIT / LINES_PER_UNIT;
const OTHER_TICKS = 80;

/** The ticks of one UTF-16 code unit; the low half of a pair is a plain one, the high half says what the pair is. */
function tickOf(c: number): number {
  if (c < 0x100) return c >= 0x20 && c < 0x7f ? 1 : c >= 0xa0 ? 1 : LINE_TICKS;
  if (c < 0x2000) return OTHER_TICKS;
  if (c <= 0x200a || c === 0x20ac || (c >= 0x2500 && c <= 0x257f)) return 1;
  if (c >= 0x3001 && c <= 0x303f) return LINE_TICKS;
  if (c === 0x3000 || (c >= 0x3040 && c <= 0x30ff) || (c >= 0x3400 && c <= 0x4dbf) || (c >= 0x4e00 && c <= 0x9fff)) return 1;
  if ((c >= 0xac00 && c <= 0xd7a3) || (c >= 0xff00 && c <= 0xffef)) return 1;
  // An emoji is a pair that starts D83C to D83E; any other pair is a rare plane.
  if (c >= 0xd800 && c <= 0xdbff) return c >= 0xd83c && c <= 0xd83e ? 1 : OTHER_TICKS;
  if (c >= 0xdc00 && c <= 0xdfff) return 1;
  return OTHER_TICKS;
}

/** What `text` costs to lay out, in ticks. A plain loop: a run of millions of line breaks is counted in a few milliseconds, where one `indexOf` call for each took a quarter of a second. */
export function ticksOf(text: string): number {
  let ticks = 0;
  for (let i = 0; i < text.length; i++) ticks += tickOf(text.charCodeAt(i));
  return ticks;
}

/** How much of the first `end` characters of `text` fits in `ticks` ticks, never ending between the halves of a pair. */
export function fitTicks(text: string, end: number, ticks: number): number {
  let i = 0;
  for (; i < end; i++) {
    ticks -= tickOf(text.charCodeAt(i));
    if (ticks < 0) break;
  }
  const last = text.charCodeAt(i - 1);
  return i < text.length && last >= 0xd800 && last <= 0xdbff ? i - 1 : i;
}

/** What the text of a paragraph costs to draw, in units: the ticks of its text. */
function textWeight(p: Para): number {
  let ticks = 0;
  for (const run of p.runs) if (run.k === "t") ticks += ticksOf(run.text);
  return Math.ceil(ticks / TICKS_PER_UNIT);
}

/**
 * What a thing weighs is worked out once: the model is never changed after it is read, and a thing is asked about when the
 * pieces are cut, again when each is drawn, and by every table or list that holds it.
 */
const known = new WeakMap<object, number>();
export function once<T extends object>(thing: T, work: (thing: T) => number): number {
  let w = known.get(thing);
  if (w === undefined) known.set(thing, (w = work(thing)));
  return w;
}

/** Units of drawing one piece may hold (see `weightOf`): about a page or two of ordinary text. */
export const PIECE = 400;

/** Where what a unit holds starts: all at once ("whole"), its first piece at once ("first"), or from nothing ("zero"). See DocBlocks. */
export type Start = "first" | "whole" | "zero";

/**
 * Where each of `weights` starts when they are drawn together in one commit, after `base` units already are, within `budget`
 * units (a piece for one thing in a unit, a frame for the parts that sit side by side, as the cells of a row do).
 */
export function startsFor(base: number, weights: readonly number[], budget = PIECE): Start[] {
  let used = base;
  return weights.map((w) => {
    if (used + w <= budget) {
      used += w;
      return "whole";
    }
    // A heavy part takes the commit if at least half of it is still free, and any later part waits for the pacer.
    if (used * 2 <= budget) {
      used = budget;
      return "first";
    }
    return "zero";
  });
}

/**
 * Units a table weighs from which its columns are laid out at fixed widths. A table that grows is laid out again whole for each
 * frame in automatic layout, which measures every cell of every row. Measured in Chromium with 16 cells of 26 lines in each
 * row, the longest task was 46 ms at 53,000 units (100 rows), 76 ms at 212,000, 147 ms at 423,000 and 273 ms at 794,000, and
 * the last took 67 s to draw, where equal fixed columns in the width of the frame took 47 ms and 7 s at 423,000. A table of 3,000 rows of six sentences weighs 129,000 and
 * draws in 3 s with tasks of 45 ms, so what counts is lines and not cells: the line is under 250,000, where the columns keep
 * fitting their text and a task stays under about 100 ms.
 */
export const FIXED_TABLE_WEIGHT = 250_000;

/** What drawing a table's rows costs, and how many columns the widest row has. */
export const tableWeight = (rows: ReadonlyArray<Extract<Block, { k: "table" }>["rows"][number]>): number => rows.reduce((n, row) => n + rowWeight(row), 0);
export const columnsOf = (rows: ReadonlyArray<Extract<Block, { k: "table" }>["rows"][number]>): number =>
  rows.reduce((m, row) => Math.max(m, row.cells.reduce((n, cell) => n + (cell.span ?? 1), 0)), 0);

/** What drawing a block costs, in units a piece of the drawing is capped by. */
export function weightOf(block: Block): number {
  return once(block, (b) => {
    switch (b.k) {
      case "p": return 3 + b.runs.length + textWeight(b);
      case "table": return 2 + b.rows.reduce((n, row) => n + rowWeight(row), 0);
      case "box": return 2 + b.blocks.reduce((n, x) => n + weightOf(x), 0);
      default: return 2;
    }
  });
}

export const listWeight = (list: ListGroup): number => once(list, (l) => l.items.reduce((n, item) => n + itemWeight(item), 1));
export const groupWeight = (g: Group): number => (g.k === "list" ? listWeight(g.list) : weightOf(g.block));

/** Where each piece of a drawing ends (an index into `items`), so no piece holds more than `budget` units unless a single item does. */
export function splitEnds<T>(items: readonly T[], weight: (item: T) => number, budget: number): number[] {
  const ends: number[] = [];
  let spent = 0;
  items.forEach((item, i) => {
    const w = weight(item);
    if (spent > 0 && spent + w > budget) {
      ends.push(i);
      spent = 0;
    }
    spent += w;
  });
  if (items.length) ends.push(items.length);
  return ends;
}

/** The pieces `ends` cut `items` into. */
export function piecesOf<T>(items: readonly T[], ends: readonly number[]): T[][] {
  return ends.map((end, i) => items.slice(ends[i - 1] ?? 0, end));
}

/** What drawing a row, or a list item with its sublists, costs. */
export const rowWeight = (row: Extract<Block, { k: "table" }>["rows"][number]): number =>
  once(row, (r) => 1 + r.cells.reduce((m, cell) => m + cellWeight(cell), 0));
/** What drawing a cell costs. */
export const cellWeight = (cell: Extract<Block, { k: "table" }>["rows"][number]["cells"][number]): number => once(cell, (c) => 2 + c.blocks.reduce((k, b) => k + weightOf(b), 0));
export const itemWeight = (item: ListItem): number => once(item, (i) => weightOf(i.para) + i.sub.reduce((m, s) => m + listWeight(s), 0));

/** Alignment and indents as a paragraph's style. An indent is a share of the width at most, so a narrow card is never left with a letter to a line, and a hanging first line never starts off the page. */
export function paraStyle(p: Para): CSSProperties | undefined {
  if (!p.align && !p.ind) return undefined;
  const f = p.ind?.f;
  return {
    ...(p.align ? { textAlign: p.align } : {}),
    ...(p.ind?.l ? { marginInlineStart: `min(${p.ind.l}px, 40%)` } : {}),
    ...(p.ind?.r ? { marginInlineEnd: `min(${p.ind.r}px, 20%)` } : {}),
    ...(f ? { textIndent: f > 0 ? `min(${f}px, 20%)` : `calc(-1 * min(${-f}px, 40%))` } : {}),
  };
}
