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
const CHARS_PER_UNIT = 100;
const LINES_PER_UNIT = 1;

/** What the text of a paragraph costs to draw: its characters, and its line breaks as lines. */
function textWeight(p: Para): number {
  let chars = 0;
  let lines = 0;
  for (const run of p.runs) {
    if (run.k !== "t") continue;
    chars += run.text.length;
    // A plain loop: a run of millions of line breaks is counted in a few milliseconds, where one `indexOf` call for each took a quarter of a second.
    for (let i = 0; i < run.text.length; i++) if (run.text.charCodeAt(i) === 10) lines++;
  }
  return Math.ceil(chars / CHARS_PER_UNIT) + Math.ceil(lines / LINES_PER_UNIT);
}

/**
 * What a thing weighs is worked out once: the model is never changed after it is read, and a thing is asked about when the
 * pieces are cut, again when each is drawn, and by every table or list that holds it.
 */
const known = new WeakMap<object, number>();
function once<T extends object>(thing: T, work: (thing: T) => number): number {
  let w = known.get(thing);
  if (w === undefined) known.set(thing, (w = work(thing)));
  return w;
}

/** Units of drawing one piece may hold (see `weightOf`): about a page or two of ordinary text. */
export const PIECE = 400;

/** Where what a unit holds starts: all at once ("whole"), its first piece at once ("first"), or from nothing ("zero"). See DocBlocks. */
export type Start = "first" | "whole" | "zero";

/** Where each of `weights` starts when they are drawn together in one commit, after `base` units already are. */
export function startsFor(base: number, weights: readonly number[]): Start[] {
  let used = base;
  return weights.map((w) => {
    if (used + w <= PIECE) {
      used += w;
      return "whole";
    }
    // A heavy part takes the commit if at least half of it is still free, and any later part waits for the pacer.
    if (used * 2 <= PIECE) {
      used = PIECE;
      return "first";
    }
    return "zero";
  });
}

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
