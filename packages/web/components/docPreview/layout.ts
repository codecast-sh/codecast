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
 * What text costs the page to lay out, in ticks (a hundredth of a unit). Measured in Chromium (60,000 characters in a 600 px
 * box), text the page lays out from its cache of words costs next to nothing, whatever the script: Latin, Cyrillic, Greek and
 * Latin Extended words took 3 to 4 ms, Chinese with its punctuation 8, Hebrew 17. What costs is a long word, a stretch with no
 * break opportunity in it, once it holds a character the cache does not serve: one unbroken Cyrillic word took 74 ms, quotes
 * alone 930, and `a` with a curly quote or a Cyrillic letter in turn, with no space, 400 to 1,100 ms for 188,000 characters,
 * though Latin alone costs nothing. A tab or a line break is laid out as a line. The scripts the browser draws through a
 * fallback font (Arabic, Thai, the Indic scripts) cost 300 to 500 ms even in words with spaces, and one word at a time:
 * a space and an Arabic letter in turn took 3.4 s.
 * So a character has a price by its class, and past `WORD_CHARS` characters in a word (a space, a hyphen, an ideograph, a
 * kana, a hangul syllable, an emoji or a control ends the word) every costly one costs `OTHER_TICKS`:
 *   plain (Latin, Latin-1, CJK, kana, hangul, emoji, the spaces): 1
 *   Latin Extended, Cyrillic, Greek, Armenian, Georgian, punctuation, arrows, symbols, CJK punctuation: 2
 *   Hebrew letters: 6
 *   Arabic, Thai, the Indic scripts and the other scripts drawn through a fallback font: 20, and `WORD_TICKS` more for the first letter of a word
 *   a combining mark, a joiner, a bidi control, a private-use or unassigned code point: 80, always
 *   a tab, a line break, NEL and the other controls: a line, 100
 */
export const TICKS_PER_UNIT = CHARS_PER_UNIT;
const LINE_TICKS = TICKS_PER_UNIT / LINES_PER_UNIT;
const OTHER_TICKS = 80;
/** Characters in a word that keep their own price. */
export const WORD_CHARS = 64;
/** What a word of a fallback-font script costs to start. */
const WORD_TICKS = 100;
const FALLBACK = 20;

/** Plain characters: one that ends a word (a space, a hyphen, a CJK character, an emoji), and one that does not (a Latin letter, a digit, a mark of punctuation). Both cost a tick. */
const BREAK = 1;
const LETTER = 101;
/** The price of the low half of a pair: one tick, and it leaves the word as the high half had it. */
const PAIR_END = 0;

/** The price of each code unit, by class. Built once: a table read is the whole cost of a character. */
const PRICE = (() => {
  const t = new Uint8Array(0x10000).fill(FALLBACK);
  const set = (price: number, ...ranges: Array<number | [number, number]>) => {
    for (const r of ranges) {
      const [from, to] = typeof r === "number" ? [r, r] : r;
      t.fill(price, from, to + 1);
    }
  };
  set(2, [0x100, 0x2ff], [0x370, 0x3ff], [0x400, 0x52f], [0x530, 0x58f], [0x10a0, 0x10ff], [0x1d00, 0x1dbf], [0x1e00, 0x1fff], [0x2010, 0x205e], [0x2070, 0x20cf], [0x2100, 0x24ff], [0x2580, 0x27bf], [0x2900, 0x2bff], [0x3001, 0x303f]);
  set(6, [0x590, 0x5ff]);
  set(80, [0x300, 0x36f], [0x378, 0x379], [0x380, 0x383], 0x38b, 0x38d, 0x3a2, [0x483, 0x489], [0x591, 0x5bd], 0x5bf, [0x5c1, 0x5c2], [0x5c4, 0x5c5], 0x5c7, [0x1ab0, 0x1aff], [0x1dc0, 0x1dff], [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x206f], [0x20d0, 0x20ff], [0xd800, 0xd83b], [0xd83f, 0xdbff], [0xe000, 0xf8ff], [0xfe00, 0xfe0f], [0xfe20, 0xfe2f], 0xfeff, [0xfff0, 0xffff]);
  set(LETTER, [0x21, 0x2c], [0x2e, 0x7e], [0xa0, 0xff], 0x20ac, [0x2500, 0x257f]);
  // What ends a word: the spaces, the hyphen, the ideographs, the kana, the hangul, the fullwidth forms, and the first half of an emoji.
  set(BREAK, 0x20, 0x2d, [0x2000, 0x200a], 0x3000, [0x3040, 0x30ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xff00, 0xffef], [0xd83c, 0xd83e]);
  set(PAIR_END, [0xdc00, 0xdfff]);
  set(LINE_TICKS, [0, 0x1f], [0x7f, 0x9f]);
  return t;
})();

/** Where the last `scan` stopped, and the characters of the word it ended in. */
let stoppedAt = 0;
let endWord = 0;
/** The ticks of the first `end` code units of `text`, from `word` characters into a word, up to the first that does not fit in `room`. */
function scan(text: string, end: number, word: number, room: number): number {
  let ticks = 0;
  let w = word;
  let i = 0;
  for (; i < end; i++) {
    const price = PRICE[text.charCodeAt(i)];
    let cost: number;
    if (price === BREAK || price === LINE_TICKS) {
      cost = price;
      w = 0;
    } else if (price === PAIR_END) cost = 1;
    else {
      if (price === LETTER) cost = 1;
      else if (w >= WORD_CHARS) cost = OTHER_TICKS;
      else cost = price === FALLBACK && w === 0 ? price + WORD_TICKS : price;
      if (w < WORD_CHARS) w++;
    }
    if (ticks + cost > room) break;
    ticks += cost;
  }
  stoppedAt = i;
  endWord = w;
  return ticks;
}

/** What `text` costs to lay out, in ticks, after `word` characters of a word (the end of the text before it, when it joins it). */
export function ticksOf(text: string, word = 0): number {
  return scan(text, text.length, word, Infinity);
}

/** The characters of a word `text` ends in, after `word` before it (a word longer than `WORD_CHARS` counts as that many). */
export function wordAfter(text: string, word = 0): number {
  scan(text, text.length, word, Infinity);
  return endWord;
}

/** How much of the first `end` characters of `text` fits in `ticks` ticks (after `word` characters of a word), never ending between the halves of a pair. */
export function fitTicks(text: string, end: number, ticks: number, word = 0): number {
  scan(text, end, word, ticks);
  const last = text.charCodeAt(stoppedAt - 1);
  return stoppedAt < text.length && last >= 0xd800 && last <= 0xdbff ? stoppedAt - 1 : stoppedAt;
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
