// Markdown to Atlassian Document Format (docs/architecture/issue-sync.md S14).
//
// The way out, for a task's description and a comment we post. It reads the
// Markdown adfToMarkdown.ts writes, and what people type: paragraphs, headings,
// bold, italic, strike, code, links, bullet, numbered and task lists, quotes,
// code blocks, rules and pipe tables. Anything else stays as the text it is, so
// no word is dropped: an image becomes a link to it, raw HTML is text.
//
// Two links turn back into the nodes they were written from: a mention
// (`jira-mention:`) and an attachment (`jira-adf:`), so a description with
// either can be edited here and sent back without losing them.
//
// Pure, no Convex imports.

import { MENTION_SCHEME, NODE_SCHEME, OPAQUE_NODE_TYPES, type AdfMark, type AdfNode } from "./adfToMarkdown";

const MAX_NODE_JSON_CHARS = 8192;
const MAX_DEPTH = 24;

export type AdfDoc = { version: 1; type: "doc"; content: AdfNode[] };

function decodeNode(encoded: string): AdfNode | null {
  try {
    const b64 = encoded.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    const json = new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
    if (json.length > MAX_NODE_JSON_CHARS) return null;
    const node = JSON.parse(json);
    return node && typeof node === "object" && OPAQUE_NODE_TYPES.has(node.type) ? (node as AdfNode) : null;
  } catch {
    return null;
  }
}

const SAFE_HREF = /^(https?:|mailto:|tel:|ftp:)/i;

/* ---------------- Inline ---------------- */

const ESCAPABLE = /[\\`*_[\](){}#+\-.!|~<>&"']/;

// Reading is linear in the text, however hostile. Every scan for a closing delimiter spends from one budget per
// paragraph (a generous multiple of its length): an opener that never closes, repeated thousands of times, would
// otherwise rescan the rest of the text each time. Out of budget, an opener is the character it is.
let budget = 0;
const RUN = /`+/y;
const AUTOLINK = /<(https?:\/\/[^\s>]{1,2048})>/iy;

/** The index of the next run of backticks of exactly `run`'s length from `from`, or -1; the scan is paid for from the budget. */
function findRun(s: string, from: number, run: string): number {
  if (budget <= 0) return -1;
  const end = s.indexOf(run, from);
  budget -= (end < 0 ? s.length : end) - from + 1;
  return end;
}

/** The index of the delimiter that closes the one at `at`, or -1. */
function closer(s: string, at: number, delim: string): number {
  for (let j = at + delim.length; j < s.length; j++) {
    if (--budget < 0) return -1;
    const c = s[j];
    if (c === "\\") {
      j++;
    } else if (c === "`") {
      RUN.lastIndex = j;
      const run = RUN.exec(s)![0];
      const end = findRun(s, j + run.length, run);
      if (end < 0) return -1;
      j = end + run.length - 1;
    } else if (s.startsWith(delim, j) && j > at + delim.length && !/\s/.test(s[j - 1])) {
      // `_` closes only at a word's end, and a single `*` is not the start of `**`.
      if (delim === "_" && /[A-Za-z0-9]/.test(s[j + 1] ?? "")) continue;
      if (delim === "*" && s[j + 1] === "*") {
        j++;
        continue;
      }
      return j;
    }
  }
  return -1;
}

/** The `]` that closes the `[` at `at`, and the destination after it: `(...)` with balanced parentheses. */
function linkAt(s: string, at: number): { label: string; href: string; end: number } | null {
  let depth = 0;
  let j = at;
  for (; j < s.length; j++) {
    if (--budget < 0) return null;
    const c = s[j];
    if (c === "\\") j++;
    else if (c === "[") depth++;
    else if (c === "]" && --depth === 0) break;
  }
  if (j >= s.length || s[j + 1] !== "(") return null;
  let parens = 0;
  let k = j + 1;
  for (; k < s.length; k++) {
    if (--budget < 0) return null;
    const c = s[k];
    if (c === "\\") k++;
    else if (c === "(") parens++;
    else if (c === ")" && --parens === 0) break;
  }
  if (k >= s.length) return null;
  let href = s.slice(j + 2, k).trim();
  // A title after the address ("url \"title\"") is not part of it.
  href = href.replace(/\s+("[^"]*"|'[^']*')$/, "");
  if (href.startsWith("<") && href.endsWith(">")) href = href.slice(1, -1);
  return { label: s.slice(at + 1, j), href, end: k + 1 };
}

function withMark(nodes: AdfNode[], mark: AdfMark): AdfNode[] {
  return nodes.map((n) => {
    if (n.type !== "text") return n;
    const marks = n.marks ?? [];
    // A code span carries no emphasis of its own in ADF, only a link.
    if (marks.some((m) => m.type === "code") && mark.type !== "link") return n;
    if (mark.type === "code") return { ...n, marks: [...marks.filter((m) => m.type === "link"), mark] };
    return { ...n, marks: [...marks, mark] };
  });
}

function pushText(out: AdfNode[], text: string) {
  if (text === "") return;
  const last = out[out.length - 1];
  if (last?.type === "text" && !last.marks) last.text += text;
  else out.push({ type: "text", text });
}

/** Plain text of a run of inline nodes, for a label that is only text (a mention's name, a media link). */
function plain(nodes: AdfNode[]): string {
  return nodes.map((n) => (n.type === "text" ? n.text ?? "" : n.type === "hardBreak" ? "\n" : "")).join("");
}

export function parseInline(s: string, depth = 0): AdfNode[] {
  const out: AdfNode[] = [];
  if (depth > MAX_DEPTH) return s ? [{ type: "text", text: s }] : [];
  if (depth === 0) budget = 32 * s.length + 4096;
  let buf = "";
  const flush = () => {
    pushText(out, buf);
    buf = "";
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && i + 1 < s.length && s[i + 1] === "\n") {
      // A backslash at a line's end is a hard break, the same as a plain line break.
      flush();
      out.push({ type: "hardBreak" });
      i++;
    } else if (c === "\\" && ESCAPABLE.test(s[i + 1] ?? "")) {
      buf += s[++i];
    } else if (c === "\n") {
      flush();
      out.push({ type: "hardBreak" });
    } else if (c === "`") {
      RUN.lastIndex = i;
      const run = RUN.exec(s)![0];
      const end = findRun(s, i + run.length, run);
      if (end > i + run.length) {
        flush();
        let code = s.slice(i + run.length, end);
        if (/^ [\s\S]*[^ ][\s\S]* $/.test(code) && (code[1] === "`" || code[code.length - 2] === "`")) code = code.slice(1, -1);
        out.push({ type: "text", text: code, marks: [{ type: "code" }] });
        i = end + run.length - 1;
      } else {
        buf += run;
        i += run.length - 1;
      }
    } else if (c === "[" || (c === "!" && s[i + 1] === "[")) {
      const image = c === "!";
      const link = linkAt(s, image ? i + 1 : i);
      if (link) {
        flush();
        out.push(...linkNodes(link.label, link.href, image, depth));
        i = link.end - 1;
      } else {
        buf += c;
      }
    } else if (c === "<" && ((AUTOLINK.lastIndex = i), AUTOLINK.test(s))) {
      AUTOLINK.lastIndex = i;
      const url = AUTOLINK.exec(s)![1];
      flush();
      out.push({ type: "text", text: url, marks: [{ type: "link", attrs: { href: url } }] });
      i += url.length + 1;
    } else if (c === "*" || c === "_" || c === "~") {
      const delim = c === "*" && s.startsWith("***", i) && closer(s, i, "***") > 0 ? "***" : s.startsWith(c.repeat(2), i) && c !== "_" ? c.repeat(2) : s.startsWith("__", i) ? "__" : c;
      // `~` is strike only doubled; `_` opens only at a word's start.
      const opens = !/\s/.test(s[i + delim.length] ?? " ") && (c !== "_" || !/[A-Za-z0-9]/.test(s[i - 1] ?? "")) && (c !== "~" || delim === "~~");
      const end = opens ? closer(s, i, delim) : -1;
      if (end > 0) {
        flush();
        const inner = parseInline(s.slice(i + delim.length, end), depth + 1);
        const type = c === "~" ? "strike" : delim.length === 2 ? "strong" : "em";
        out.push(...(delim === "***" ? withMark(withMark(inner, { type: "em" }), { type: "strong" }) : withMark(inner, { type })));
        i = end + delim.length - 1;
      } else {
        buf += c;
      }
    } else {
      buf += c;
    }
  }
  flush();
  return out;
}

function linkNodes(label: string, href: string, image: boolean, depth: number): AdfNode[] {
  if (href.startsWith(MENTION_SCHEME)) {
    let id = "";
    try {
      id = decodeURIComponent(href.slice(MENTION_SCHEME.length));
    } catch {
      id = "";
    }
    const text = plain(parseInline(label, depth + 1));
    if (id) return [{ type: "mention", attrs: { id, text: text.startsWith("@") ? text : `@${text}` } }];
  }
  if (href.startsWith(NODE_SCHEME)) {
    const node = decodeNode(href.slice(NODE_SCHEME.length));
    if (node?.type === "media" || node?.type === "mediaInline") return [node];
    // A block node is read where it stands on a line of its own (see `blockNode`).
    if (node) return [{ type: "text", text: plain(parseInline(label, depth + 1)) }];
  }
  const inner = parseInline(label, depth + 1);
  if (!SAFE_HREF.test(href)) {
    // No address ADF accepts: the words stay, and the address with them.
    const words = plain(inner);
    return [{ type: "text", text: image ? `${words} (${href})`.trim() : href && words !== href ? `${words} (${href})` : words }].filter((n) => n.text);
  }
  const text = inner.length ? inner : [{ type: "text", text: href }];
  return withMark(text, { type: "link", attrs: { href: href.replace(/%28/g, "(").replace(/%29/g, ")").replace(/%20/g, " ").replace(/ /g, "%20") } });
}

/* ---------------- Blocks ---------------- */

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*)$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const ITEM = /^(\s*)([-+*]|\d{1,9}[.)])(?:\s+(.*)|\s*)$/;
// Tested on a trimmed line (`isSep`): leading spaces in front of two optional parts backtrack without end.
const TABLE_SEP = /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/;
const isSep = (line: string) => TABLE_SEP.test(line.trim());

let counter = 0;
const localId = () => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;

function splitRow(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\" && line[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (line[i] === "|") {
      cells.push(cell);
      cell = "";
    } else {
      cell += line[i];
    }
  }
  cells.push(cell);
  const trimmed = line.trim();
  if (trimmed.startsWith("|")) cells.shift();
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) cells.pop();
  return cells.map((c) => c.trim());
}

const isBlockStart = (line: string) => FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || /^\s{0,3}([-+*]|\d{1,9}[.)])\s+\S/.test(line);

const paragraph = (text: string): AdfNode => {
  const content = parseInline(text);
  return content.length ? { type: "paragraph", content } : { type: "paragraph" };
};

/** A block node a line of its own may hold: an attachment written by adfToMarkdown. */
function blockNode(text: string): AdfNode | null {
  const m = /^\[([^\]]*(?:\\.[^\]]*)*)\]\(jira-adf:([A-Za-z0-9_-]+)\)$/.exec(text.trim());
  if (!m) return null;
  const node = decodeNode(m[2]);
  return node && (node.type === "mediaSingle" || node.type === "mediaGroup") ? node : null;
}

/** What an ADF container accepts: a heading, a quote or a table inside a list item or a quote becomes the text it holds. */
function within(nodes: AdfNode[]): AdfNode[] {
  const out: AdfNode[] = [];
  for (const n of nodes) {
    if (n.type === "heading") out.push({ type: "paragraph", content: (n.content ?? []).map((c) => (c.type === "text" ? { ...c, marks: [...(c.marks ?? []).filter((m) => m.type !== "code"), { type: "strong" }] } : c)) });
    else if (n.type === "blockquote") out.push(...within(n.content ?? []));
    else if (n.type === "rule") out.push({ type: "paragraph", content: [{ type: "text", text: "---" }] });
    // ADF lets a task list stand in the document, not inside a list item or a quote: it is written as a bullet list of its boxes.
    else if (n.type === "taskList") {
      out.push({ type: "bulletList", content: (n.content ?? []).map((it) => ({ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: it.attrs?.state === "DONE" ? "[x] " : "[ ] " }, ...(it.content ?? [])] }] })) });
    }
    else if (n.type === "table") {
      for (const row of n.content ?? []) out.push({ type: "paragraph", content: [{ type: "text", text: (row.content ?? []).map((c) => plain(c.content?.[0]?.content ?? [])).join(" | ") }] });
    } else out.push(n);
  }
  return out;
}

function parseList(lines: string[], start: number, depth: number): { node: AdfNode; next: number } {
  const first = ITEM.exec(lines[start])!;
  const base = first[1].length;
  const ordered = /\d/.test(first[2]);
  const items: Array<{ lines: string[] }> = [];
  let i = start;
  while (i < lines.length) {
    const m = ITEM.exec(lines[i]);
    if (!m || m[1].length !== base || /\d/.test(m[2]) !== ordered) break;
    const body: string[] = [m[3] ?? ""];
    const width = m[1].length + m[2].length + 1;
    i++;
    while (i < lines.length) {
      const line = lines[i];
      if (line.trim() === "") {
        // A blank line stays in the item only when an indented line follows.
        let k = i;
        while (k < lines.length && lines[k].trim() === "") k++;
        if (k < lines.length && /^\s+\S/.test(lines[k]) && lines[k].search(/\S/) > base) {
          for (; i < k; i++) body.push("");
          continue;
        }
        break;
      }
      const indent = line.search(/\S/);
      if (indent > base) {
        body.push(line.slice(Math.min(indent, width)));
        i++;
      } else if (indent === base && ITEM.test(line)) {
        break;
      } else if (isBlockStart(line)) {
        break;
      } else {
        // A line that carries on the item's text with no indent.
        body.push(line.trim());
        i++;
      }
    }
    items.push({ lines: body });
  }
  const tasks = items.map((it) => /^\[([ xX])\]\s+/.exec(it.lines[0]));
  if (items.length > 0 && tasks.every(Boolean)) {
    const content: AdfNode[] = items.map((it, k) => {
      const done = tasks[k]![1].toLowerCase() === "x";
      const text = [it.lines[0].slice(tasks[k]![0].length), ...it.lines.slice(1).map((l) => l.trim()).filter(Boolean)].join("\n");
      return { type: "taskItem", attrs: { localId: localId(), state: done ? "DONE" : "TODO" }, ...(parseInline(text).length ? { content: parseInline(text) } : {}) };
    });
    return { node: { type: "taskList", attrs: { localId: localId() }, content }, next: i };
  }
  const content = items.map((it) => {
    const blocks = within(parseBlocks(it.lines, depth + 1));
    return { type: "listItem", content: blocks.length ? blocks : [{ type: "paragraph" }] } as AdfNode;
  });
  const startAt = ordered ? parseInt(first[2], 10) : undefined;
  return { node: { type: ordered ? "orderedList" : "bulletList", ...(ordered && startAt !== 1 ? { attrs: { order: startAt } } : {}), content }, next: i };
}

function parseBlocks(lines: string[], depth: number): AdfNode[] {
  const out: AdfNode[] = [];
  if (depth > MAX_DEPTH) return lines.join("\n").trim() ? [paragraph(lines.join("\n").trim())] : [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === "") {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const [, marks, lang] = fence;
      const body: string[] = [];
      i++;
      while (i < lines.length) {
        const close = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(lines[i]);
        if (close && close[1][0] === marks[0] && close[1].length >= marks.length) break;
        body.push(lines[i]);
        i++;
      }
      i++;
      const text = body.join("\n");
      out.push({ type: "codeBlock", ...(lang ? { attrs: { language: lang } } : {}), ...(text ? { content: [{ type: "text", text }] } : {}) });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      const content = parseInline(heading[2].trim());
      out.push({ type: "heading", attrs: { level: heading[1].length }, ...(content.length ? { content } : {}) });
      i++;
      continue;
    }
    if (RULE.test(line)) {
      out.push({ type: "rule" });
      i++;
      continue;
    }
    if (QUOTE.test(line)) {
      const inner: string[] = [];
      for (; i < lines.length && QUOTE.test(lines[i]); i++) inner.push(QUOTE.exec(lines[i])![1]);
      const blocks = within(parseBlocks(inner, depth + 1));
      out.push({ type: "blockquote", content: blocks.length ? blocks : [{ type: "paragraph" }] });
      continue;
    }
    if (ITEM.test(line) && /^\s{0,3}([-+*]|\d{1,9}[.)])\s+\S/.test(line)) {
      const list = parseList(lines, i, depth);
      out.push(list.node);
      i = list.next;
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && isSep(lines[i + 1]) && lines[i + 1].includes("-") && splitRow(lines[i + 1]).length === splitRow(line).length) {
      const rows = [splitRow(line)];
      i += 2;
      while (i < lines.length && lines[i].trim() !== "" && lines[i].includes("|")) rows.push(splitRow(lines[i++]));
      const width = rows[0].length;
      out.push({
        type: "table",
        attrs: { isNumberColumnEnabled: false, layout: "default" },
        content: rows.map((row, r) => ({
          type: "tableRow",
          content: Array.from({ length: width }, (_, c) => ({ type: r === 0 ? "tableHeader" : "tableCell", content: [paragraph(row[c] ?? "")] })),
        })),
      });
      continue;
    }
    const text: string[] = [line.trim()];
    i++;
    while (i < lines.length && lines[i].trim() !== "" && !isBlockStart(lines[i]) && !(lines[i].includes("|") && i + 1 < lines.length && isSep(lines[i + 1]) && lines[i + 1].includes("-"))) text.push(lines[i++].trim());
    const joined = text.join("\n");
    out.push(blockNode(joined) ?? paragraph(joined));
  }
  return out;
}

/** The ADF document for some Markdown. Empty input is an empty document. */
export function markdownToAdf(markdown: string): AdfDoc {
  counter = 0;
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  return { version: 1, type: "doc", content: parseBlocks(lines, 0) };
}

/** Whether a Markdown string holds nothing a person would see. */
export const isBlankMarkdown = (markdown: string) => markdown.trim() === "";
