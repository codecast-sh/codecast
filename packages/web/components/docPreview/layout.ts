// How the blocks of a document are laid out for drawing: consecutive list
// paragraphs become nested lists (a `ul` or `ol` per level, so a screen reader
// hears a list), and the whole is cut into pieces small enough to draw one after
// another instead of in one long task.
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

/** What drawing a block costs, in units a piece of the drawing is capped by. */
export function weightOf(block: Block): number {
  switch (block.k) {
    case "p": return 3 + block.runs.length;
    case "table": return 2 + block.rows.reduce((n, row) => n + 1 + row.cells.reduce((m, cell) => m + 2 + cell.blocks.reduce((k, b) => k + weightOf(b), 0), 0), 0);
    case "box": return 2 + block.blocks.reduce((n, b) => n + weightOf(b), 0);
    default: return 2;
  }
}

const listWeight = (list: ListGroup): number => list.items.reduce((n, item) => n + weightOf(item.para) + item.sub.reduce((m, s) => m + listWeight(s), 0), 1);
export const groupWeight = (g: Group): number => (g.k === "list" ? listWeight(g.list) : weightOf(g.block));

/** Where each piece of the drawing ends (an index into `groups`), so no piece holds more than `budget` units unless a single group does. */
export function chunkEnds(groups: Group[], budget: number): number[] {
  const ends: number[] = [];
  let spent = 0;
  groups.forEach((g, i) => {
    const w = groupWeight(g);
    if (spent > 0 && spent + w > budget) {
      ends.push(i);
      spent = 0;
    }
    spent += w;
  });
  if (groups.length) ends.push(groups.length);
  return ends;
}
