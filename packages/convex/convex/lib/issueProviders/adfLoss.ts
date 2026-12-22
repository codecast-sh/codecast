// Whether a description Jira holds would survive being written back from Markdown
// (docs/architecture/issue-sync.md S14).
//
// A description we hold is Markdown, and Markdown cannot say everything ADF can: a macro, a colour, a panel,
// a merged table cell, an attachment inside a table. When a person edits the description here and we send it
// back, the PUT replaces Jira's document whole, so whatever the Markdown could not carry is deleted at Jira
// without a word. This reads Jira's current document, writes it through Markdown and back the way a push
// would, and compares the two in a form that ignores what Jira fills in itself (ids, layout). When they
// differ the push does not send the description.
//
// Pure, no Convex imports.

import { adfToMarkdown, type AdfNode } from "./adfToMarkdown";
import { markdownToAdf } from "./markdownToAdf";

/** Nodes and marks the Markdown writer produces: any other kind in Jira's document is lost by a rewrite. */
const KNOWN_NODES = new Set([
  "doc", "paragraph", "text", "hardBreak", "heading", "bulletList", "orderedList", "listItem", "codeBlock", "blockquote", "rule",
  "table", "tableRow", "tableHeader", "tableCell", "taskList", "taskItem", "mention", "media", "mediaInline", "mediaSingle", "mediaGroup", "inlineCard",
]);
const KNOWN_MARKS = new Set(["strong", "em", "strike", "code", "link"]);

/** Attributes Jira fills in or the editor sets for looks: not content. */
const COSMETIC = new Set(["localId", "layout", "width", "widthType", "isNumberColumnEnabled", "accessLevel", "userType", "colwidth", "uniqueId", "__expand"]);
const DEFAULTS: Record<string, unknown> = { colspan: 1, rowspan: 1, order: 1 };

type Shaped = { type: string; text?: string; attrs?: Record<string, unknown>; marks?: string[]; content?: Shaped[] };

function shapeAttrs(attrs: unknown): Record<string, unknown> | undefined {
  if (!attrs || typeof attrs !== "object") return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(attrs as Record<string, unknown>)) {
    if (COSMETIC.has(k) || v === undefined || v === null || v === "" || DEFAULTS[k] === v) continue;
    out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

const BLOCKS_WITH_TEXT = new Set(["paragraph", "heading", "tableHeader", "tableCell"]);

/** A run of text with its edge spaces taken out of the marks: `**a **b` and `**a** b` are the same words. */
function spaced(node: Shaped): Shaped[] {
  if (!node.marks?.length || node.type !== "text") return [node];
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(node.text ?? "")!;
  const out: Shaped[] = [];
  if (m[1]) out.push({ type: "text", text: " " });
  if (m[2]) out.push({ ...node, text: m[2] });
  if (m[3]) out.push({ type: "text", text: " " });
  return out;
}

/**
 * A node in the form two documents are compared in: cosmetic attributes and empty ones gone, runs of text with the same
 * marks joined, and whitespace that only sits there (a trailing space, a blank paragraph, a break at the end of a line,
 * a space inside a bold run's edge) not counted, since Markdown does not keep it and nobody reads it. A smart link
 * (`inlineCard`) is compared as the link its address comes back as.
 */
function shape(node: AdfNode, inCode = false): Shaped {
  if (node.type === "inlineCard" && typeof node.attrs?.url === "string") {
    return shape({ type: "text", text: node.attrs.url, marks: [{ type: "link", attrs: { href: node.attrs.url } }] }, inCode);
  }
  const out: Shaped = { type: node.type };
  if (node.type === "text") {
    out.text = inCode ? node.text ?? "" : (node.text ?? "").replace(/[ \t]+/g, " ");
    const marks = (node.marks ?? []).map((m) => JSON.stringify([m.type, shapeAttrs(m.attrs)])).sort();
    if (marks.length) out.marks = marks;
    return out;
  }
  const attrs = shapeAttrs(node.attrs);
  if (attrs) out.attrs = attrs;
  const code = inCode || node.type === "codeBlock";
  let content: Shaped[] = [];
  for (const child of node.content ?? []) {
    for (const c of code ? [shape(child, true)] : spaced(shape(child))) {
      const last = content[content.length - 1];
      if (c.type === "text" && c.text === "") continue;
      if (c.type === "text" && last?.type === "text" && JSON.stringify(last.marks) === JSON.stringify(c.marks)) last.text = (last.text + (c.text ?? "")).replace(/[ \t]+/g, " ");
      else content.push(c);
    }
  }
  if (BLOCKS_WITH_TEXT.has(node.type)) {
    // A line starts and ends on a word: no space, no break at either edge.
    while (content[0]?.type === "hardBreak" || (content[0]?.type === "text" && !content[0].marks && content[0].text === " ")) content.shift();
    while (content[content.length - 1]?.type === "hardBreak" || (content[content.length - 1]?.type === "text" && !content[content.length - 1].marks && content[content.length - 1].text === " ")) content.pop();
    const first = content[0];
    if (first?.type === "text") first.text = (first.text ?? "").replace(/^ +/, "");
    const last = content[content.length - 1];
    if (last?.type === "text") last.text = (last.text ?? "").replace(/ +$/, "");
    content = content.filter((c) => !(c.type === "text" && c.text === ""));
  }
  // A blank paragraph between blocks (or ending a document, as one does while someone types) is not content.
  if (node.type === "doc" || node.type === "blockquote") content = content.filter((c) => !(c.type === "paragraph" && !c.content));
  if (content.length) out.content = content;
  return out;
}

/** Names of what a rewrite would drop, for the note a person reads: node kinds, marks and attributes the writer has no form for. */
function unwritable(node: AdfNode, found: Set<string>) {
  if (!KNOWN_NODES.has(node.type)) found.add(node.type);
  for (const m of node.marks ?? []) if (!KNOWN_MARKS.has(m.type)) found.add(m.type);
  const a = node.attrs ?? {};
  if ((node.type === "tableCell" || node.type === "tableHeader") && (Number(a.colspan) > 1 || Number(a.rowspan) > 1)) found.add("merged cells");
  if (a.background) found.add("cell colour");
  for (const child of node.content ?? []) unwritable(child, found);
}

/**
 * Why a rewrite of Jira's document from Markdown would lose something, or undefined when it would not (an
 * empty description is nothing to lose). The text names up to three kinds so a person knows where to look.
 */
export function adfLoss(doc: unknown): string | undefined {
  if (!doc || typeof doc !== "object" || (doc as AdfNode).type !== "doc") return undefined;
  const original = doc as AdfNode;
  if ((original.content ?? []).length === 0) return undefined;
  let back: string;
  try {
    back = JSON.stringify(shape(markdownToAdf(adfToMarkdown(original)) as AdfNode));
  } catch {
    return "content it could not read";
  }
  if (JSON.stringify(shape(original)) === back) return undefined;
  const found = new Set<string>();
  unwritable(original, found);
  const names = [...found].slice(0, 3).join(", ");
  return names || "layout it cannot write back unchanged";
}
