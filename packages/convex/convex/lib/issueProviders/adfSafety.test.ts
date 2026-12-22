// What a description write must not do: send a node ADF refuses in that place, destroy what Markdown cannot say,
// or take a long line quadratic time (issue-sync.md S14).
import { describe, expect, test } from "bun:test";
import type { AdfNode } from "./adfToMarkdown";
import { adfLoss } from "./adfLoss";
import { adfToMarkdown } from "./adfToMarkdown";
import { markdownToAdf } from "./markdownToAdf";

const doc = (...content: AdfNode[]) => ({ version: 1, type: "doc", content });
const para = (...content: AdfNode[]): AdfNode => ({ type: "paragraph", content });
const text = (value: string, ...marks: Array<{ type: string; attrs?: Record<string, unknown> }>): AdfNode => ({ type: "text", text: value, ...(marks.length ? { marks } : {}) });

const kinds = (node: AdfNode, out: string[] = []): string[] => {
  out.push(node.type);
  for (const child of node.content ?? []) kinds(child, out);
  return out;
};

describe("a checklist where ADF allows no task list", () => {
  test("at the top it is a task list, and inside a bullet, a quote or an ordered item it is a bullet list that keeps the boxes", () => {
    expect(kinds(markdownToAdf("- [ ] todo\n- [x] done") as AdfNode)).toContain("taskList");
    for (const md of ["- item\n  - [ ] sub\n  - [x] sub2", "> - [ ] quoted", "1. one\n   - [ ] sub"]) {
      const out = markdownToAdf(md) as AdfNode;
      expect(kinds(out)).not.toContain("taskList");
      expect(kinds(out)).not.toContain("taskItem");
      expect(adfToMarkdown(out).replace(/\\/g, "")).toContain("[");
    }
    expect(adfToMarkdown(markdownToAdf("- item\n  - [x] sub2")).replace(/\\/g, "")).toContain("[x] sub2");
  });
});

describe("whether Jira's description comes back whole from Markdown", () => {
  test("plain text, lists, a table, code, a link and a task list are all written back as they are", () => {
    const md = "Plain **words** and a [link](https://example.com).\n\n- one\n- two\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n```ts\nconst a = 1;\n```\n\n- [ ] todo";
    expect(adfLoss(markdownToAdf(md))).toBeUndefined();
    expect(adfLoss(null)).toBeUndefined();
    expect(adfLoss("an older plain field")).toBeUndefined();
  });

  test("ids and layout Jira fills in, and the empty paragraph a document ends with, are no content", () => {
    const held = doc(
      { type: "paragraph", attrs: { localId: "abc" }, content: [text("Words")] },
      { type: "taskList", attrs: { localId: "t1" }, content: [{ type: "taskItem", attrs: { localId: "i1", state: "TODO" }, content: [text("do it")] }] },
      { type: "paragraph" },
    );
    expect(adfLoss(held)).toBeUndefined();
  });

  test("a panel, a colour, a macro, an emoji and a merged cell are named, so the note can say what would go", () => {
    const panel = doc({ type: "panel", attrs: { panelType: "info" }, content: [para(text("Heads up"))] });
    const colour = doc(para(text("red", { type: "textColor", attrs: { color: "#ff0000" } })));
    const macro = doc({ type: "extension", attrs: { extensionType: "x", extensionKey: "toc" } });
    const emoji = doc(para({ type: "emoji", attrs: { shortName: ":smile:", text: "😄" } }));
    const merged = doc({ type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", attrs: { colspan: 2 }, content: [para(text("wide"))] }] }] });
    expect(adfLoss(panel)).toContain("panel");
    expect(adfLoss(colour)).toContain("textColor");
    expect(adfLoss(macro)).toContain("extension");
    expect(adfLoss(emoji)).toContain("emoji");
    expect(adfLoss(merged)).toContain("merged");
  });
});

describe("a long line is read in linear time", () => {
  const INPUTS: Record<string, string> = {
    brackets: "[".repeat(32000),
    bangs: "![".repeat(16000),
    stars: "*a ".repeat(10000),
    tilde: "~~a ".repeat(8000),
    ticks: "`".repeat(32000) + "a",
    spaces: `a${" ".repeat(32000)}b`,
    under: "_a ".repeat(10000),
    quotes: "> ".repeat(16000),
    newlines: "a\n".repeat(16000),
    table: `|a\n- ${"-".repeat(30000)}`,
    table2: `|a\n   ${" ".repeat(30000)}x`,
  };
  for (const [name, input] of Object.entries(INPUTS)) {
    // The bound is generous (the fixed code takes tens of milliseconds, the quadratic one took seconds), so a busy machine does not fail it.
    test(`${name}: both ways in under a second`, () => {
      const start = performance.now();
      adfToMarkdown(markdownToAdf(input));
      expect(performance.now() - start).toBeLessThan(1000);
    });
  }
});
