// A plan's markdown cut into the units the page numbers its notes by, each with what the page draws of it besides its words
// (docs/architecture/plan-review.md P9). Pure: no DOM, no store.
//
// A unit is one top-level block, a list item (a list is one unit per item), or a whole table (the doc renderer wraps a table in
// one scroller div, so lib/quoteUnits sees one block). Besides its words it carries `facets`: the targets of its links and images,
// a task box, which words are bold or struck, a hard break, a code block's language, a list's type and number, nesting, a table's
// alignment, the text of the footnotes it points at, and the raw HTML text that sits beside it (a `<details>` tag or a comment: the
// page draws it as literal text between blocks, which are no units of their own). The page draws the same thing from every way of
// writing it (padding, a soft wrap, `*` against `-`, `_x_` against `*x*`), so none of those is a facet: the parse tree drops them.
import type { FootnoteDefinition, Nodes } from "mdast";
import { parseMarkdown } from "./planMarkdown";

export type PlanUnitKind = "para" | "heading" | "item" | "table" | "code" | "quote" | "rule" | "block";

/** What a unit carries besides its words, each a short text that is equal when the page draws the same. */
export type FacetName = "link" | "image" | "checkbox" | "format" | "language" | "list" | "numbering" | "nesting" | "alignment" | "footnote" | "break" | "html";
export const FACET_ORDER: readonly FacetName[] = ["link", "image", "checkbox", "format", "break", "language", "list", "numbering", "nesting", "alignment", "footnote", "html"];

export type PlanUnit = {
  kind: PlanUnitKind;
  /** The unit's words as a reader sees them, whitespace squashed. */
  text: string;
  /** A heading's depth. */
  level?: number;
  /** A code block's text exactly as written, and a table's rows (cells joined by " | "): what a removed block is shown by, and what a code block's marks are measured on. */
  raw?: string;
  facets: Partial<Record<FacetName, string>>;
  /** Equal for two units exactly when the page draws them the same. */
  key: string;
};

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

type Ctx = { defs: Map<string, { url: string; title: string }>; notes: Map<string, FootnoteDefinition>; order: string[] };
type Acc = { facets: Partial<Record<FacetName, string[]>>; fmt: string[]; breaks: number; depth: number };

const add = (acc: Acc, name: FacetName, value: string) => { (acc.facets[name] ??= []).push(value); };
const target = (url: string, title?: string | null) => `${url}${title ? ` "${title}"` : ""}`;

/** The words of a node the way the page shows them (markers dropped, an image holds no words, a block child sits apart from its neighbour), noting what else it draws in `acc`. */
function walk(node: Nodes, ctx: Ctx, acc: Acc, stack: string): string {
  const kids = (n: { children: Nodes[] }, join: string, st = stack) => n.children.map((c) => walk(c, ctx, acc, st)).join(join);
  switch (node.type) {
    case "text":
    case "inlineCode": {
      const st = node.type === "inlineCode" ? `${stack}c` : stack;
      if (node.value.trim()) { const token = st || "\u00b7"; if (acc.fmt[acc.fmt.length - 1] !== token) acc.fmt.push(token); }
      return node.value;
    }
    case "code":
    case "html":
      return node.value;
    case "break":
      acc.breaks++;
      return " ";
    case "image":
      add(acc, "image", `${node.alt ?? ""}\u2192${target(node.url, node.title)}`);
      return "";
    case "imageReference": {
      const def = ctx.defs.get(node.identifier);
      if (!def) return `![${node.alt ?? ""}]`;
      add(acc, "image", `${node.alt ?? ""}\u2192${target(def.url, def.title)}`);
      return "";
    }
    case "link": {
      const inner = kids(node, "");
      add(acc, "link", `${squash(inner)}\u2192${target(node.url, node.title)}`);
      return inner;
    }
    case "linkReference": {
      const inner = kids(node, "");
      const def = ctx.defs.get(node.identifier);
      if (!def) return `[${inner}]`;
      add(acc, "link", `${squash(inner)}\u2192${target(def.url, def.title)}`);
      return inner;
    }
    case "footnoteReference": {
      const def = ctx.notes.get(node.identifier);
      if (!def) return "";
      if (!ctx.order.includes(node.identifier)) ctx.order.push(node.identifier);
      add(acc, "footnote", `${ctx.order.indexOf(node.identifier) + 1}\u2192${footnoteWords(def, ctx)}`);
      return String(ctx.order.indexOf(node.identifier) + 1);
    }
    case "definition":
    case "footnoteDefinition":
      return "";
    case "emphasis": return kids(node, "", `${stack}i`);
    case "strong": return kids(node, "", `${stack}b`);
    case "delete": return kids(node, "", `${stack}s`);
    case "paragraph":
    case "heading":
    case "tableCell":
      return kids(node, "");
    case "tableRow":
      return node.children.map((cell) => squash(walk(cell, ctx, acc, stack))).join(" | ");
    case "table":
      if (node.align?.some(Boolean)) add(acc, "alignment", node.align.map((a) => a ?? "-").join(","));
      return kids(node, " ");
    case "listItem":
      if (node.checked !== null && node.checked !== undefined) add(acc, "checkbox", node.checked ? "x" : "o");
      return kids(node, " ");
    case "list": {
      acc.depth++;
      add(acc, "nesting", `${acc.depth}${node.ordered ? "ol" : "ul"}${node.ordered ? node.start ?? 1 : ""}:${node.children.length}`);
      const out = kids(node, " ");
      acc.depth--;
      return out;
    }
    default:
      return "children" in node ? kids(node as { children: Nodes[] }, " ") : "";
  }
}

/** A footnote's words, apart from the unit that points at it (its own links and bold do not count for that unit). */
function footnoteWords(def: FootnoteDefinition, ctx: Ctx): string {
  return squash(def.children.map((c) => walk(c, { ...ctx, order: [] }, { facets: {}, fmt: [], breaks: 0, depth: 0 }, "")).join(" "));
}

type Draft = { kind: PlanUnitKind; text: string; level?: number; raw?: string; acc: Acc; extra: Partial<Record<FacetName, string>>; html: string[] };

const finish = (d: Draft): PlanUnit => {
  const facets: Partial<Record<FacetName, string>> = { ...d.extra };
  for (const name of FACET_ORDER) {
    const own = d.acc.facets[name];
    if (own?.length) facets[name] = own.join("\n");
  }
  // Formatting is which stretches are bold, struck, italic or code, and where plain words stand between them: a plain word added
  // at either end is no formatting change, so the plain stretches at the ends are dropped.
  const fmt = [...d.acc.fmt];
  while (fmt[0] === "\u00b7") fmt.shift();
  while (fmt[fmt.length - 1] === "\u00b7") fmt.pop();
  if (fmt.some((t) => t !== "\u00b7")) facets.format = fmt.join(",");
  if (d.acc.breaks) facets.break = String(d.acc.breaks);
  if (d.html.length) facets.html = d.html.join("\n");
  const key = `${d.kind}${d.level ?? ""}\u0000${d.text}\u0000${FACET_ORDER.map((n) => facets[n] ?? "").join("\u0001")}\u0000${d.raw ?? ""}`;
  return { kind: d.kind, text: d.text, ...(d.level ? { level: d.level } : {}), ...(d.raw !== undefined ? { raw: d.raw } : {}), facets, key };
};

const draft = (kind: PlanUnitKind, node: Nodes, ctx: Ctx, extra: Draft["extra"] = {}): Draft => {
  const acc: Acc = { facets: {}, fmt: [], breaks: 0, depth: 0 };
  const text = squash(walk(node, ctx, acc, ""));
  return { kind, text, acc, extra, html: [] };
};

/**
 * The quote units of a plan's markdown, in the order the page draws them (lib/quoteUnits): a table is ONE unit because the page's
 * table component wraps it in a scroller div (lib/markdownComponents), so lib/quoteUnits sees a block, not a TABLE with rows (the
 * phone splits a table into rows). A raw HTML block is drawn as literal text between blocks and is no unit: it rides with the
 * unit before it. The footnotes the page draws at the end are one unit.
 */
export function planUnits(md: string): PlanUnit[] {
  const tree = parseMarkdown(md);
  const ctx: Ctx = { defs: new Map(), notes: new Map(), order: [] };
  for (const node of tree.children) {
    if (node.type === "definition" && !ctx.defs.has(node.identifier)) ctx.defs.set(node.identifier, { url: node.url, title: node.title ?? "" });
    else if (node.type === "footnoteDefinition" && !ctx.notes.has(node.identifier)) ctx.notes.set(node.identifier, node);
  }
  const drafts: Draft[] = [];
  let leading: string[] = [];
  for (const node of tree.children as Nodes[]) {
    if (node.type === "definition" || node.type === "footnoteDefinition") continue;
    const first = drafts.length;
    if (node.type === "html") {
      const text = squash(node.value);
      if (drafts.length) drafts[drafts.length - 1].html.push(text); else leading.push(text);
      continue;
    }
    if (node.type === "list") {
      for (const item of node.children) drafts.push({ ...draft("item", item, ctx, { list: node.ordered ? "ol" : "ul", ...(node.ordered ? { numbering: String(node.start ?? 1) } : {}) }), html: [] });
    } else if (node.type === "table") {
      const d = draft("table", node, ctx);
      d.raw = node.children.map((row) => row.children.map((cell) => squash(walk(cell, { ...ctx, order: [] }, { facets: {}, fmt: [], breaks: 0, depth: 0 }, ""))).join(" | ")).join("\n");
      drafts.push(d);
    } else if (node.type === "heading") drafts.push({ ...draft("heading", node, ctx), level: node.depth });
    else if (node.type === "paragraph") drafts.push(draft("para", node, ctx));
    else if (node.type === "code") drafts.push({ ...draft("code", node, ctx, node.lang || node.meta ? { language: squash(`${node.lang ?? ""} ${node.meta ?? ""}`) } : {}), raw: node.value });
    else if (node.type === "blockquote") drafts.push(draft("quote", node, ctx));
    else if (node.type === "thematicBreak") drafts.push(draft("rule", node, ctx));
    else drafts.push(draft("block", node, ctx));
    if (leading.length && drafts.length > first) { drafts[first].html.unshift(...leading); leading = []; }
  }
  // The footnotes the page draws after the last block: the ones a unit points at, in the order they were first pointed at.
  if (ctx.order.length) {
    const body = ctx.order.map((id) => `${footnoteWords(ctx.notes.get(id)!, ctx)} \u21a9`).join(" ");
    drafts.push({ kind: "block", text: `Footnotes ${body}`, acc: { facets: {}, fmt: [], breaks: 0, depth: 0 }, extra: {}, html: [] });
  }
  return drafts.map(finish);
}
