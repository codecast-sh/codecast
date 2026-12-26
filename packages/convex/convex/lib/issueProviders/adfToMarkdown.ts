// Atlassian Document Format to Markdown (docs/architecture/issue-sync.md S14).
//
// Jira Cloud holds a description and a comment as an ADF document, a tree of
// nodes. A task holds Markdown. This is the way in: every piece of text in the
// tree comes out as text, whatever the node around it. A node with no Markdown
// counterpart (a panel, a status lozenge, a date, an emoji) is written as its
// readable text. Two kinds of node must survive a trip back to Jira and are
// written as links a person can still read: a mention, and an attachment (media).
// markdownToAdf.ts reads those links back into the nodes they came from.
//
// Pure, no Convex imports.

export type AdfMark = { type: string; attrs?: Record<string, any> };
export type AdfNode = { type: string; attrs?: Record<string, any>; content?: AdfNode[]; text?: string; marks?: AdfMark[] };

/** The schemes of the links that carry a node Markdown cannot spell. */
export const MENTION_SCHEME = "jira-mention:";
export const NODE_SCHEME = "jira-adf:";

/** The node types that travel as a `jira-adf:` link, and so are the only ones a link may turn back into. */
export const OPAQUE_NODE_TYPES = new Set(["media", "mediaInline", "mediaSingle", "mediaGroup"]);

const MAX_DEPTH = 32;

/** Base64url of a node's JSON, so it is one run of link-safe characters. */
export function encodeNode(node: AdfNode): string {
  const bytes = new TextEncoder().encode(JSON.stringify(node));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The id of a mention or a media file as one link-safe run (no parentheses, which end a link early). */
export function encodeRef(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Text with the characters that would read as Markdown made literal. */
function escapeText(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    // A lone star with spaces round it opens nothing, so it is left as it was typed.
    if (c === "*" && /\s/.test(text[i - 1] ?? "") && /\s/.test(text[i + 1] ?? "")) out += c;
    else if (c === "\\" || c === "`" || c === "*" || c === "[" || c === "]" || c === "~") out += `\\${c}`;
    else if (c === "_") {
      // An underscore inside a word is not emphasis (markdownToAdf reads it the same way).
      const inWord = /[A-Za-z0-9]/.test(text[i - 1] ?? "") && /[A-Za-z0-9]/.test(text[i + 1] ?? "");
      out += inWord ? c : "\\_";
    } else if (c === "<" && /^<https?:\/\//i.test(text.slice(i))) out += "\\<";
    else out += c;
  }
  return out;
}

/** A line that would start a block when it starts with this, made literal. */
function escapeLineStart(line: string): string {
  return line
    .replace(/^(\s*)(#{1,6})(\s|$)/, "$1\\$2$3")
    .replace(/^(\s*)([-+])(\s|$)/, "$1\\$2$3")
    .replace(/^(\s*)(\d+)([.)])(\s|$)/, "$1$2\\$3$4")
    .replace(/^(\s*)([>|])/, "$1\\$2")
    .replace(/^(\s*)(-{3,})\s*$/, (_m, sp, dashes) => `${sp}\\${dashes}`);
}

const hasMark = (node: AdfNode, type: string) => !!node.marks?.some((m) => m.type === type);
const markKey = (node: AdfNode) => JSON.stringify((node.marks ?? []).map((m) => [m.type, m.attrs?.href ?? ""]).sort());

function mergeText(nodes: AdfNode[]): AdfNode[] {
  const out: AdfNode[] = [];
  for (const node of nodes) {
    const last = out[out.length - 1];
    if (node.type === "text" && last?.type === "text" && markKey(last) === markKey(node)) out[out.length - 1] = { ...last, text: (last.text ?? "") + (node.text ?? "") };
    else out.push(node);
  }
  return out;
}

/** The longest run of `ch` in `text`, so a code span or fence can be made longer. */
function longestRun(text: string, ch: string): number {
  let best = 0;
  let run = 0;
  for (const c of text) {
    run = c === ch ? run + 1 : 0;
    if (run > best) best = run;
  }
  return best;
}

const SAFE_HREF = /^(https?:|mailto:|tel:|ftp:)/i;

function linkTarget(href: string): string {
  return href.replace(/[\s()<>]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
}

function inlineText(node: AdfNode): string {
  const text = node.text ?? "";
  if (text === "") return "";
  let body: string;
  if (hasMark(node, "code")) {
    const fence = "`".repeat(longestRun(text, "`") + 1);
    body = `${fence}${text.startsWith("`") || text.endsWith("`") ? ` ${text} ` : text}${fence}`;
  } else {
    // Spaces at the edges stay outside the emphasis marks, where Markdown wants them.
    // Scanned by hand: `/\s*$/` tries every start of a long run of spaces, which is quadratic.
    let from = 0;
    while (from < text.length && /\s/.test(text[from])) from++;
    let to = text.length;
    while (to > from && /\s/.test(text[to - 1])) to--;
    const lead = text.slice(0, from);
    const trail = text.slice(to);
    let core = escapeText(text.slice(lead.length, text.length - trail.length));
    if (core !== "") {
      if (hasMark(node, "strike")) core = `~~${core}~~`;
      if (hasMark(node, "em")) core = `*${core}*`;
      if (hasMark(node, "strong")) core = `**${core}**`;
    }
    body = lead + core + trail;
  }
  const link = node.marks?.find((m) => m.type === "link");
  const href = typeof link?.attrs?.href === "string" ? link.attrs.href : "";
  if (link && SAFE_HREF.test(href) && body.trim() !== "") return `[${body}](${linkTarget(href)})`;
  return body;
}

function mediaLabel(node: AdfNode): string {
  const names: string[] = [];
  const visit = (n: AdfNode) => {
    const name = n.attrs?.alt ?? n.attrs?.name ?? n.attrs?.fileName;
    if (n.type === "media" || n.type === "mediaInline") names.push(typeof name === "string" && name ? name : "attachment");
    for (const child of n.content ?? []) visit(child);
  };
  visit(node);
  return escapeText(names.join(", ") || "attachment");
}

function inline(nodes: AdfNode[] | undefined, depth: number): string {
  if (!nodes || depth > MAX_DEPTH) return "";
  let out = "";
  for (const node of mergeText(nodes)) {
    switch (node.type) {
      case "text":
        out += inlineText(node);
        break;
      case "hardBreak":
        out += "\n";
        break;
      case "mention": {
        const id = typeof node.attrs?.id === "string" ? node.attrs.id : "";
        const label = String(node.attrs?.text ?? "").replace(/^@/, "") || "user";
        out += id ? `[@${escapeText(label)}](${MENTION_SCHEME}${encodeRef(id)})` : `@${escapeText(label)}`;
        break;
      }
      case "emoji":
        out += escapeText(String(node.attrs?.text ?? (node.attrs?.shortName ? node.attrs.shortName : "")));
        break;
      case "inlineCard": {
        const url = typeof node.attrs?.url === "string" ? node.attrs.url : "";
        out += SAFE_HREF.test(url) ? `[${escapeText(url)}](${linkTarget(url)})` : escapeText(url);
        break;
      }
      case "status":
        out += escapeText(String(node.attrs?.text ?? ""));
        break;
      case "date": {
        const at = Number(node.attrs?.timestamp);
        out += Number.isFinite(at) ? new Date(at).toISOString().slice(0, 10) : "";
        break;
      }
      case "media":
      case "mediaInline":
        out += `[${mediaLabel(node)}](${NODE_SCHEME}${encodeNode(node)})`;
        break;
      default:
        // A node this does not know: its children's text, so nothing written there is lost.
        out += node.content ? inline(node.content, depth + 1) : typeof node.text === "string" ? escapeText(node.text) : "";
    }
  }
  return out;
}

const PANEL_LABEL: Record<string, string> = { info: "Info", note: "Note", warning: "Warning", error: "Error", success: "Success", tip: "Tip" };

function indentLines(text: string, first: string, rest: string): string {
  return text.split("\n").map((line, i) => (i === 0 ? first + line : line === "" ? "" : rest + line)).join("\n");
}

function listItem(node: AdfNode, marker: string, depth: number): string {
  const blocks = blocksOf(node.content, depth + 1);
  // A nested list follows its item's text on the next line, any other block after a blank line.
  let body = "";
  blocks.forEach((block, i) => {
    const nested = /^(\s*)([-*+]|\d+[.)]) /.test(block) && i > 0;
    body += i === 0 ? block : nested ? `\n${block}` : `\n\n${block}`;
  });
  return indentLines(body, marker, " ".repeat(marker.length));
}

function cellText(cell: AdfNode, depth: number): string {
  return blocksOf(cell.content, depth + 1).join(" ").split("\n").map((l) => l.trim()).filter(Boolean).join(" ").replace(/\|/g, "\\|").trim();
}

function table(node: AdfNode, depth: number): string {
  const rows = (node.content ?? []).filter((r) => r.type === "tableRow").map((r) => (r.content ?? []).map((c) => cellText(c, depth)));
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((r) => r.length), 1);
  const pad = (r: string[]) => Array.from({ length: width }, (_, i) => r[i] ?? "");
  const line = (r: string[]) => `| ${pad(r).join(" | ")} |`;
  return [line(rows[0]), `| ${Array.from({ length: width }, () => "---").join(" | ")} |`, ...rows.slice(1).map(line)].join("\n");
}

function block(node: AdfNode, depth: number): string[] {
  if (depth > MAX_DEPTH) return [];
  const kids = node.content;
  switch (node.type) {
    case "paragraph": {
      const text = inline(kids, depth);
      return text === "" ? [] : [text.split("\n").map(escapeLineStart).join("\n")];
    }
    case "heading": {
      const level = Math.min(6, Math.max(1, Number(node.attrs?.level) || 1));
      const text = inline(kids, depth).replace(/\n/g, " ");
      return text === "" ? [] : [`${"#".repeat(level)} ${text}`];
    }
    case "bulletList":
      return [(kids ?? []).map((item) => listItem(item, "- ", depth)).join("\n")];
    case "orderedList": {
      const start = Number.isInteger(node.attrs?.order) ? Number(node.attrs!.order) : 1;
      return [(kids ?? []).map((item, i) => listItem(item, `${start + i}. `, depth)).join("\n")];
    }
    case "taskList": {
      const lines: string[] = [];
      for (const item of kids ?? []) {
        if (item.type === "taskList") {
          lines.push(indentLines(block(item, depth + 1).join("\n"), "  ", "  "));
          continue;
        }
        const done = item.attrs?.state === "DONE";
        lines.push(indentLines(inline(item.content, depth), `- [${done ? "x" : " "}] `, "  "));
      }
      return [lines.join("\n")];
    }
    case "decisionList":
      return [(kids ?? []).map((item) => indentLines(inline(item.content, depth), "- ", "  ")).join("\n")];
    case "codeBlock": {
      const text = (kids ?? []).map((c) => c.text ?? "").join("");
      const fence = "`".repeat(Math.max(3, longestRun(text, "`") + 1));
      const lang = typeof node.attrs?.language === "string" ? node.attrs.language.replace(/[^\w+#.-]/g, "") : "";
      return [`${fence}${lang}\n${text}\n${fence}`];
    }
    case "blockquote":
      return [quote(blocksOf(kids, depth + 1))];
    case "panel": {
      const label = PANEL_LABEL[String(node.attrs?.panelType)] ?? "Note";
      const inner = blocksOf(kids, depth + 1);
      inner.unshift(`**${label}:**`);
      return [quote(inner)];
    }
    case "rule":
      return ["---"];
    case "table":
      return [table(node, depth)].filter(Boolean);
    case "expand":
    case "nestedExpand": {
      const title = String(node.attrs?.title ?? "");
      return [...(title ? [`**${escapeText(title)}**`] : []), ...blocksOf(kids, depth + 1)];
    }
    case "mediaSingle":
    case "mediaGroup":
      return [`[${mediaLabel(node)}](${NODE_SCHEME}${encodeNode(node)})`];
    case "blockCard":
    case "embedCard": {
      const url = typeof node.attrs?.url === "string" ? node.attrs.url : "";
      return url ? [SAFE_HREF.test(url) ? `[${escapeText(url)}](${linkTarget(url)})` : escapeText(url)] : [];
    }
    default: {
      if (!kids) return typeof node.text === "string" && node.text ? [escapeText(node.text)] : [];
      // A container with blocks in it, or a run of inline nodes.
      const blockish = kids.some((k) => ["paragraph", "heading", "bulletList", "orderedList", "codeBlock", "blockquote", "table", "panel", "rule", "taskList"].includes(k.type));
      if (blockish) return blocksOf(kids, depth + 1);
      const text = inline(kids, depth);
      return text === "" ? [] : [text];
    }
  }
}

function quote(blocks: string[]): string {
  return blocks.join("\n\n").split("\n").map((line) => (line === "" ? ">" : `> ${line}`)).join("\n");
}

function blocksOf(nodes: AdfNode[] | undefined, depth: number): string[] {
  const out: string[] = [];
  for (const node of nodes ?? []) out.push(...block(node, depth));
  return out;
}

/** A line without trailing spaces and tabs, found by a scan (a regex over a long run of spaces is quadratic). */
function stripLineEnd(line: string): string {
  let end = line.length;
  while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) end--;
  return end === line.length ? line : line.slice(0, end);
}

/**
 * The Markdown for an ADF document. A string is returned as it is (an older
 * field Jira still holds as plain text), and anything that is not a document is
 * the empty string, so a field Jira left null reads as cleared.
 */
export function adfToMarkdown(doc: unknown): string {
  if (typeof doc === "string") return doc;
  if (!doc || typeof doc !== "object") return "";
  const root = doc as AdfNode;
  const blocks = root.type === "doc" ? blocksOf(root.content, 0) : block(root, 0);
  return blocks.join("\n\n").split("\n").map(stripLineEnd).join("\n").trim();
}
