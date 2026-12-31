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

// Pipes at the start of a row are optional in GFM: a table written without them is the same table, and as slow to parse whole.
const bareTable = (n: number, head = "name | n", delim = ":- | -:") => [head, delim, ...Array.from({ length: n }, (_, i) => `row ${i} with \`code\` | ${i}`)].join("\n");
/** The processor time this process has used, in milliseconds: other work on the machine does not count in it. */
const cpuMs = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };

describe("a big table written without the pipes at the start of its rows", () => {
  test("is the tree a whole parse makes, and the units of one", () => {
    const md = `# Plan\n\nIntro\n\n${bareTable(rows)}\n\nTail paragraph`;
    expect(bare(parseMarkdown(md))).toEqual(bare(whole(md)));
    const units = planUnits(md);
    expect(units.map((u) => u.kind)).toEqual(["heading", "para", "table", "para"]);
    expect(units[2].raw!.split("\n").length).toBe(rows + 1);
  });

  test("a row with no pipe at all, a trailing pipe or an empty cell is read as a whole parse reads it", () => {
    for (const md of [`${bareTable(rows)}\nno pipe in this row`, `${bareTable(rows, "a | b |", "--|--|")}\nlast | row |`, `${bareTable(rows)}\n | empty`, `${bareTable(rows)}\n[r]: https://a.example\nlast | row`]) {
      expect(bare(parseMarkdown(md))).toEqual(bare(whole(md)));
    }
  });

  test("a block that ends the table early, or a table the delimiter does not make, goes whole", () => {
    for (const md of [`${bareTable(rows)}\n# A heading right after`, `${bareTable(rows)}\n- a list right after`, `${bareTable(rows)}\n> a quote right after`, `${bareTable(rows, "a | b | c", ":- | -:")}`, `${bareTable(rows, "a | b", "--- --- ")}`]) {
      expect(bare(parseMarkdown(md))).toEqual(bare(whole(md)));
    }
  });

  test("a footnote definition straight under the rows is kept as the footnote it is", () => {
    for (const t of [table(rows), bareTable(rows)]) {
      for (const md of [`${t}\n[^1]: note`, `${t}\nsee[^1] | 1\n[^1]: note\n\nTail`, `${t}\nsee[^2] | 1\n[^1]: note\n\n[^2]: elsewhere`]) {
        expect(bare(parseMarkdown(md))).toEqual(bare(whole(md)));
      }
    }
  });

  test("a table inside a fence, a list or a quote is not sliced and stays what it is", () => {
    for (const md of [`\`\`\`\n${bareTable(rows)}\n\`\`\``, `- item\n\n  ${bareTable(rows).replace(/\n/g, "\n  ")}`, `> ${bareTable(rows).replace(/\n/g, "\n> ")}`, `Paragraph\n${bareTable(rows)}`]) {
      expect(bare(parseMarkdown(md))).toEqual(bare(whole(md)));
    }
  });

  // 2,500 rows cost 1.1 s of processor time parsed whole and 0.26 s in slices, as the same table with its pipes does: the limit sits between.
  test("2,500 rows are parsed in slices", () => {
    const md = `# Plan\n\n${bareTable(2500)}\n`;
    parseMarkdown(md.replace("Plan", "Warm"));
    const c0 = cpuMs();
    parseMarkdown(md);
    expect(cpuMs() - c0).toBeLessThan(600);
  });
});

