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
import { refsOf, shapeOf, type PlanRefs } from "./planShape";

export type PlanUnitKind = "para" | "heading" | "item" | "table" | "code" | "quote" | "rule" | "block";

/** What a unit carries besides its words, each a short text that is equal when the page draws the same. */
export type FacetName = "link" | "image" | "checkbox" | "format" | "language" | "list" | "numbering" | "nesting" | "alignment" | "footnote" | "break" | "html";
export const FACET_ORDER: readonly FacetName[] = ["link", "image", "checkbox", "format", "break", "language", "list", "numbering", "nesting", "alignment", "footnote", "html"];

/** Where in a unit's words each thing it carries sits, and where the blocks inside it start and end ("layout"). Only comparable between units with the same words. */
export type Places = Partial<Record<FacetName | "layout", string>>;

export type PlanUnit = {
  kind: PlanUnitKind;
  /** The unit's words as a reader sees them, whitespace squashed. */
  text: string;
  /** A heading's depth. */
  level?: number;
  /** A code block's text exactly as written, and a table's rows (cells joined by " | "): what a removed block is shown by, and what a code block's marks are measured on. */
  raw?: string;
  facets: Partial<Record<FacetName, string>>;
  /** The code blocks inside it (a list item or a quote may hold one), as written. */
  codes?: string[];
  places: Places;
  /** Equal for two units exactly when the page draws them the same: the facets name a change, and the whole of what is drawn (lib/planShape) finds it. */
  key: string;
};

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** `order`: the footnotes in the order they are first pointed at, which is their number. `inNote`: the words of a footnote are being read. */
type Ctx = PlanRefs & { order: string[]; inNote?: boolean };
type Acc = { facets: Partial<Record<FacetName, string[]>>; fmt: string[]; breaks: number; depth: number; codes: string[]; at: number; places: Places };

const blank = (): Acc => ({ facets: {}, fmt: [], breaks: 0, depth: 0, codes: [], at: 0, places: {} });
/** Notes where something sits: how many characters of the unit's words (spaces apart) stand before it. */
const place = (acc: Acc, name: keyof Places, what = "") => { acc.places[name] = `${acc.places[name] ?? ""}${what}@${acc.at};`; };
/** Words the unit holds, which move `at` on. */
const said = (acc: Acc, value: string) => { acc.at += value.replace(/\s+/g, "").length; return value; };
/** What follows it in a facet's entry is compared and never shown. */
export const HIDDEN = "\u0003";
const add = (acc: Acc, name: FacetName, value: string) => { (acc.facets[name] ??= []).push(value); };
const target = (url: string, title?: string | null) => `${url}${title ? ` "${title}"` : ""}`;

/** The words of a node the way the page shows them (markers dropped, an image holds no words, a block child sits apart from its neighbour), noting what else it draws in `acc`. */
function walk(node: Nodes, ctx: Ctx, acc: Acc, stack: string): string {
  const kids = (n: { children: Nodes[] }, join: string, st = stack) => n.children.map((c) => walk(c, ctx, acc, st)).join(join);
  switch (node.type) {
    case "text":
    case "inlineCode": {
      if (node.value.trim()) {
        // Bold inside italic is drawn as italic inside bold is.
        const token = [...new Set(node.type === "inlineCode" ? `${stack}c` : stack)].sort().join("") || "\u00b7";
        if (acc.fmt[acc.fmt.length - 1] !== token) { acc.fmt.push(token); place(acc, "format", token); }
      }
      return said(acc, node.value);
    }
    case "code":
      acc.codes.push(node.value);
      place(acc, "layout", "code");
      if (node.lang || node.meta) { add(acc, "language", squash(`${node.lang ?? ""} ${node.meta ?? ""}`)); place(acc, "language"); }
      return said(acc, node.value);
    case "html":
      return said(acc, node.value);
    case "break":
      acc.breaks++;
      place(acc, "break");
      return " ";
    case "image":
      place(acc, "image");
      add(acc, "image", `${node.alt ?? ""}\u2192${target(node.url, node.title)}`);
      return "";
    case "imageReference": {
      const def = ctx.defs.get(node.identifier);
      if (!def) return `![${node.alt ?? ""}]`;
      place(acc, "image");
      add(acc, "image", `${node.alt ?? ""}\u2192${target(def.url, def.title)}`);
      return "";
    }
    case "link": {
      place(acc, "link");
      const inner = kids(node, "");
      place(acc, "link");
      add(acc, "link", `${squash(inner)}\u2192${target(node.url, node.title)}`);
      return inner;
    }
    case "linkReference": {
      place(acc, "link");
      const inner = kids(node, "");
      place(acc, "link");
      const def = ctx.defs.get(node.identifier);
      if (!def) return `[${inner}]`;
      add(acc, "link", `${squash(inner)}\u2192${target(def.url, def.title)}`);
      return inner;
    }
    case "footnoteReference": {
      const def = ctx.notes.get(node.identifier);
      if (!def) return "";
      if (!ctx.order.includes(node.identifier)) ctx.order.push(node.identifier);
      const number = ctx.order.indexOf(node.identifier) + 1;
      // A footnote may point at a footnote, itself included: there it is only its number.
      if (!ctx.inNote) add(acc, "footnote", `${number}\u2192${footnoteWords(def, ctx)}${HIDDEN}${shapeOf(def.children, ctx)}`);
      return said(acc, String(number));
    }
    case "definition":
    case "footnoteDefinition":
      return "";
    case "emphasis": return kids(node, "", `${stack}i`);
    case "strong": return kids(node, "", `${stack}b`);
    case "delete": return kids(node, "", `${stack}s`);
    case "paragraph":
    case "heading":
      place(acc, "layout", node.type === "heading" ? `h${node.depth}` : "p");
      return kids(node, "");
    case "tableCell":
      return kids(node, "");
    case "tableRow":
      return node.children.map((cell) => squash(walk(cell, ctx, acc, stack))).join(" | ");
    case "table":
      if (node.align?.some(Boolean)) add(acc, "alignment", node.align.map((a) => a ?? "-").join(","));
      return kids(node, " ");
    case "listItem":
      if (node.checked !== null && node.checked !== undefined) { add(acc, "checkbox", node.checked ? "x" : "o"); place(acc, "checkbox"); }
      if (acc.depth) place(acc, "nesting", String(acc.depth));
      return kids(node, " ");
    case "list": {
      acc.depth++;
      add(acc, "nesting", `${acc.depth}${node.ordered ? "ol" : "ul"}${node.ordered ? node.start ?? 1 : ""}:${node.children.length}`);
      const out = kids(node, " ");
      acc.depth--;
      return out;
    }
    default: {
      place(acc, "layout", node.type);
      const out = "children" in node ? kids(node as { children: Nodes[] }, " ") : "";
      place(acc, "layout", "end");
      return out;
    }
  }
}

/** A footnote's words, apart from the unit that points at it (its own links and bold do not count for that unit). */
function footnoteWords(def: FootnoteDefinition, ctx: Ctx, acc = blank()): string {
  return squash(def.children.map((c) => walk(c, { ...ctx, inNote: true }, acc, "")).join(" "));
}

type Draft = { kind: PlanUnitKind; text: string; level?: number; raw?: string; acc: Acc; extra: Partial<Record<FacetName, string>>; html: string[]; shape: string };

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
  // The shape holds all that is drawn of the unit itself. The rest is what is drawn of it from outside: the list it is an item of, the footnotes it points at and the raw HTML beside it.
  const key = [d.kind, d.text, d.shape, facets.list, facets.numbering, facets.footnote, facets.html].map((v) => v ?? "").join("\u0000");
  return { kind: d.kind, text: d.text, ...(d.level ? { level: d.level } : {}), ...(d.raw !== undefined ? { raw: d.raw } : {}), ...(d.acc.codes.length ? { codes: d.acc.codes } : {}), facets, places: d.acc.places, key };
};

const draft = (kind: PlanUnitKind, node: Nodes, ctx: Ctx, extra: Draft["extra"] = {}): Draft => {
  const acc = blank();
  const text = squash(walk(node, ctx, acc, ""));
  return { kind, text, acc, extra, html: [], shape: shapeOf(node, ctx) };
};

/**
 * The quote units of a plan's markdown, in the order the page draws them (lib/quoteUnits): a table is ONE unit because the page's
 * table component wraps it in a scroller div (lib/markdownComponents), so lib/quoteUnits sees a block, not a TABLE with rows (the
 * phone splits a table into rows). A raw HTML block is drawn as literal text between blocks and is no unit: it rides with the
 * unit before it. The footnotes the page draws at the end are one unit.
 */
export function planUnits(md: string): PlanUnit[] {
  // A line end is no part of what the page draws: a plan saved with CRLF and the same plan with LF are the same plan (a code block keeps its line ends in its text).
  const tree = parseMarkdown(md.includes("\r") ? md.replace(/\r\n?/g, "\n") : md);
  const ctx: Ctx = { ...refsOf(tree), order: [] };
  const drafts: Draft[] = [];
  let leading: string[] = [];
  // The block before this one, bar the definitions the page does not draw: a numbered list straight after another one counts on from nothing.
  let before: Nodes | null = null;
  for (const node of tree.children as Nodes[]) {
    if (node.type === "definition" || node.type === "footnoteDefinition") continue;
    const first = drafts.length;
    const after = before;
    before = node;
    if (node.type === "html") {
      const text = squash(node.value);
      if (drafts.length) drafts[drafts.length - 1].html.push(text); else leading.push(`${text}${HIDDEN}before`);
      continue;
    }
    if (node.type === "list") {
      // `1. 2. 3. 4.` that becomes `1. 2. 1) 2)` draws 1 2 1 2: the second list starts over, so its items are marked as that.
      const restart = node.ordered && after?.type === "list" && after.ordered ? "+" : "";
      for (const item of node.children) drafts.push({ ...draft("item", item, ctx, { list: node.ordered ? "ol" : "ul", ...(node.ordered ? { numbering: `${node.start ?? 1}${restart}` } : {}) }), html: [] });
    } else if (node.type === "table") {
      const d = draft("table", node, ctx);
      d.raw = node.children.map((row) => row.children.map((cell) => squash(walk(cell, ctx, blank(), ""))).join(" | ")).join("\n");
      drafts.push(d);
    } else if (node.type === "heading") drafts.push({ ...draft("heading", node, ctx), level: node.depth });
    else if (node.type === "paragraph") drafts.push(draft("para", node, ctx));
    else if (node.type === "code") drafts.push({ ...draft("code", node, ctx), raw: node.value });
    else if (node.type === "blockquote") drafts.push(draft("quote", node, ctx));
    else if (node.type === "thematicBreak") drafts.push(draft("rule", node, ctx));
    else drafts.push(draft("block", node, ctx));
    if (leading.length && drafts.length > first) { drafts[first].html.unshift(...leading); leading = []; }
  }
  // Nothing but raw HTML: one block, so that a change there is still one (the page has no block for it, and the view says it cannot mark it).
  if (leading.length) drafts.push({ kind: "block", text: "", acc: blank(), extra: {}, html: leading, shape: "" });
  // The footnotes the page draws after the last block: the ones a unit points at, in the order they were first pointed at. One may
  // point at another, which then joins the end.
  if (ctx.order.length) {
    const acc = blank();
    const body: string[] = [];
    const shapes: string[] = [];
    for (let i = 0; i < ctx.order.length; i++) {
      const def = ctx.notes.get(ctx.order[i])!;
      body.push(`${footnoteWords(def, ctx, acc)} \u21a9`);
      shapes.push(shapeOf(def.children, ctx));
    }
    drafts.push({ kind: "block", text: `Footnotes ${body.join(" ")}`, acc, extra: {}, html: [], shape: shapes.join("\u0001") });
  }
  return drafts.map(finish);
}
