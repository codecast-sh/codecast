// A plan's markdown as a parse tree, fast for a table with thousands of rows (docs/architecture/plan-review.md P9).
//
// micromark's table construct is quadratic in a table's rows: 1,000 rows took 0.3 s, 2,000 took 1.3 s and 4,000 took 7.6 s, and a
// plan may be 200,000 bytes. A table that long is parsed in slices of CHUNK_ROWS rows, each under its own copy of the header and the
// delimiter row, and the slices' rows are joined into one table node: the same tree, in time linear in the rows. Only a table that
// is surely a top-level one is sliced (it starts at the left edge after a blank line, with or without a pipe at the start of its
// rows, and a blank line or the end follows it); anything else, and any slice that does not parse to a table, goes through the parser
// whole.
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfm } from "micromark-extension-gfm";
import { gfmFromMarkdown } from "mdast-util-gfm";
import type { Nodes, Root, Table } from "mdast";

const OPTIONS = { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] };

/** A table with more rows than this is parsed in slices. */
export const BIG_TABLE_ROWS = 200;
const CHUNK_ROWS = 100;

/** A delimiter row, with or without the pipe at its start (it holds a pipe, or it is no table's). */
const DELIMITER = /^(?:\|(?:\s*:?-+:?\s*\|)*(?:\s*:?-+:?\s*)?|\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?)\r?$/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

type Big = { header: string; delimiter: string; rows: string[] };

/** The markdown with each big table replaced by a one-word paragraph, and the tables. Null when no table is big. */
function cutBigTables(md: string): { text: string; tables: Big[]; token: string } | null {
  if (md.length < BIG_TABLE_ROWS * 4 || !md.includes("|")) return null;
  const lines = md.split("\n");
  const out: string[] = [];
  const tables: Big[] = [];
  const token = "zzplanbigtable";
  let fence: { char: string; size: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence.char && close[1].length >= fence.size) fence = null;
      out.push(line);
      continue;
    }
    const open = line.match(FENCE_OPEN);
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) { fence = { char: open[1][0], size: open[1].length }; out.push(line); continue; }
    if (/^\S/.test(line) && (i === 0 || !lines[i - 1].trim()) && i + 1 < lines.length && DELIMITER.test(lines[i + 1])) {
      let end = i + 2;
      while (end < lines.length && lines[end].trim()) end++;
      const clean = end >= lines.length || !lines[end].trim();
      if (clean && end - (i + 2) > BIG_TABLE_ROWS) {
        tables.push({ header: line, delimiter: lines[i + 1], rows: lines.slice(i + 2, end) });
        out.push(`${token}${tables.length - 1}zz`);
        i = end - 1;
        continue;
      }
    }
    out.push(line);
  }
  return tables.length ? { text: out.join("\n"), tables, token } : null;
}

type Defined = { identifier: string; line: string };

/** As the parser reads a label: one space for any run of them, and no case. */
const labelText = (s: string) => s.replace(/\s+/g, " ").toLowerCase().toUpperCase().toLowerCase();

/**
 * The link and footnote definitions of the text, each as a line: a slice is parsed by itself, and `[x][r]` or `[^1]` in a cell is
 * a reference only where its definition is known. What it points at is read from the whole text, so any target does here.
 */
function definitionsOf(tree: Root): Defined[] {
  const found: Defined[] = [];
  const visit = (node: Root | Nodes) => {
    if (node.type === "definition") found.push({ identifier: node.identifier, line: `[${node.identifier}]: <x>` });
    if (node.type === "footnoteDefinition") found.push({ identifier: node.identifier, line: `[^${node.identifier}]: x` });
    if ("children" in node) for (const child of node.children) visit(child as Nodes);
  };
  visit(tree);
  return found;
}

const parseTable = (big: Big, definitions: readonly Defined[]): Table | null => {
  let joined: Table | null = null;
  for (let at = 0; at < big.rows.length; at += CHUNK_ROWS) {
    const slice = [big.header, big.delimiter, ...big.rows.slice(at, at + CHUNK_ROWS)].join("\n");
    const said = definitions.length && slice.includes("[") ? labelText(slice) : "";
    // A blank line between them: a definition right under a footnote would be read as more of the footnote.
    const used = said ? definitions.filter((d) => said.includes(d.identifier)).map((d) => d.line) : [];
    const tree = fromMarkdown([slice, ...used].join("\n\n"), OPTIONS);
    const [first, ...rest] = tree.children;
    // As many nodes after the table as were given: one more is a definition that stood straight under the rows, and is not a row.
    const table = first?.type === "table" && rest.length === used.length && rest.every((n) => n.type === "definition" || n.type === "footnoteDefinition") ? first : null;
    if (!table) return null;
    if (!joined) joined = table; else joined.children.push(...table.children.slice(1));
  }
  return joined;
};

let last: { text: string; tree: Root } | null = null;

/** `md` as a tree. The last text parsed is kept: a unit list and a comparison of the same text parse it once. */
export function parseMarkdown(md: string): Root {
  if (last?.text === md) return last.tree;
  let tree: Root | null = null;
  const cut = cutBigTables(md);
  if (cut) {
    const sliced = fromMarkdown(cut.text, OPTIONS);
    const definitions = definitionsOf(sliced);
    const made = cut.tables.map((t) => parseTable(t, definitions));
    if (made.every(Boolean)) {
      const sentinel = (node: Root["children"][number]) => {
        if (node.type !== "paragraph" || node.children.length !== 1 || node.children[0].type !== "text") return -1;
        const m = node.children[0].value.match(new RegExp(`^${cut.token}(\\d+)zz$`));
        return m ? Number(m[1]) : -1;
      };
      let used = 0;
      sliced.children = sliced.children.map((node) => { const n = sentinel(node); if (n < 0 || !made[n]) return node; used++; return made[n]!; });
      if (used === cut.tables.length) tree = sliced;
    }
  }
  tree ??= fromMarkdown(md, OPTIONS);
  last = { text: md, tree };
  return tree;
}
