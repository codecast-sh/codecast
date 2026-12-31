import { describe, expect, test } from "bun:test";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfm } from "micromark-extension-gfm";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { BIG_TABLE_ROWS, parseMarkdown } from "../planMarkdown";
import { planUnits } from "../planUnits";

// A table of thousands of rows parses in slices (micromark's table parse is quadratic). The tree must be the one a whole parse
// makes, and a table that is not surely top level must go through the parser whole.
const whole = (md: string) => fromMarkdown(md, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
const bare = (node: unknown): unknown => JSON.parse(JSON.stringify(node, (k, v) => (k === "position" ? undefined : v)));
const table = (rows: number, head = "| name | n |", delim = "| :- | -: |") => [head, delim, ...Array.from({ length: rows }, (_, i) => `| row ${i} with \`code\` | ${i} |`)].join("\n");
const rows = BIG_TABLE_ROWS + 150;

describe("a big table parsed in slices", () => {
  test("is the tree a whole parse makes, cell by cell, with its alignment", () => {
    const md = `# Plan\n\nIntro\n\n${table(rows)}\n\nTail paragraph`;
    expect(bare(parseMarkdown(md))).toEqual(bare(whole(md)));
  });

  test("two big tables and a text that is not a table in between", () => {
    const md = `${table(rows)}\n\nBetween | the tables\n\n${table(rows, "| a | b |", "| - | - |")}\n`;
    expect(bare(parseMarkdown(md))).toEqual(bare(whole(md)));
  });

  test("gives the same units as a whole parse", () => {
    const md = `# Plan\n\n${table(rows)}\n\nTail`;
    const units = planUnits(md);
    expect(units.map((u) => u.kind)).toEqual(["heading", "table", "para"]);
    expect(units[1].raw!.split("\n").length).toBe(rows + 1);
  });

  test("a cell that points at a definition elsewhere in the text keeps its reference", () => {
    const refs = ["[r]: https://a.example", "[^1]: one", "[A  *b* \\] c]: https://b.example", "[^2]: two", "> [q]: https://q.example", "[unused]: https://u.example"].join("\n\n");
    const md = `${table(rows)}\n| see [x][R] and [y][a *b* \\] c] and [q] | n[^1] m[^2] [none] |\n\nTail\n\n${refs}`;
    expect(bare(parseMarkdown(md))).toEqual(bare(whole(md)));
    expect(planUnits(md)[0].facets.link!.split("\n").length).toBe(3);
  });

  test("a table inside a fence, a list or a quote is not sliced and stays what it is", () => {
    for (const md of [`\`\`\`\n${table(rows)}\n\`\`\``, `- item\n\n  ${table(rows).replace(/\n/g, "\n  ")}`, `> ${table(rows).replace(/\n/g, "\n> ")}`]) {
      expect(bare(parseMarkdown(md))).toEqual(bare(whole(md)));
    }
  });

  test("a table with a row that is not a pipe row, or no delimiter, goes whole", () => {
    const broken = `${table(rows)}\nnot a row`;
    expect(bare(parseMarkdown(broken))).toEqual(bare(whole(broken)));
    const none = `| a | b |\n${Array.from({ length: rows }, (_, i) => `| ${i} | x |`).join("\n")}`;
    expect(bare(parseMarkdown(none))).toEqual(bare(whole(none)));
  });
});
