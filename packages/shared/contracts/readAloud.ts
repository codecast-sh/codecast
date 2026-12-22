// Read aloud: an agent's reply turned into words a voice can say.
//
// One function for the web and the phone (and the server, which builds the
// text it sends to the voice from the stored message, never from anything a
// client sends). It keeps prose and drops what a listener should not hear:
//
// - code: fenced blocks (also inside a quote or a list item, at any indent),
//   indented blocks and <pre>; tool-call blocks and reminder tags, terminal
//   colour, box drawing, and the CLI's own API error rows. A fence with a
//   closer ahead stays open to it whatever its body's indent, and the closer
//   counts only at the opener's quote depth and at most three spaces deeper;
//   an unclosed fence runs to the end of its quote or list item, or of the
//   message. Where it is unclear whether a line is code, it is not said;
// - a table is said as its columns ("Table with columns A, B and C.");
// - a link reads as its text, a bare URL as its host or "link", an image as
//   its alt text;
// - markdown marks (headings, emphasis, lists, quotes, rules) go, while a
//   heading or a list item keeps a full stop so the voice pauses;
// - ids and secrets go: uuids, commit hashes, long mixed tokens (also dotted,
//   slashed or inside one-line JSON), any URL with user info. A path reads as
//   its last segment, inline code reads only when it is short. Dates, word
//   lists ("read/write/execute") and model names stay as they are;
//   a red cross and a green check read as "failed" and "passed".
//
// Only a message's own `content` is ever passed in: tool results and tool
// inputs live in other fields and never reach this function.

import { isApiErrorBanner } from "./apiErrorBanner";
import { ANSI_RE } from "./plainText";

/** Characters per chunk handed to the voice (OpenAI's speech input cap is 4096). */
export const READ_ALOUD_CHUNK_CHARS = 1200;
/** Chunks per message. A longer reply is read up to here and no further. */
export const READ_ALOUD_MAX_CHUNKS = 6;
/** Inline code at most this long reads aloud, longer is dropped. */
const INLINE_CODE_MAX = 30;

// ── Block level ───────────────────────────────────────────────────────────

/** A fence opens on a line of its own or on a list item's line ("- ```"), at any indent: models nest them. */
const FENCE_OPEN = /^((\s*)(?:(?:[-*+]|\d{1,3}[.)])\s+)?)(`{3,}|~{3,})(.*)$/;
const QUOTE_PREFIX = /^(?:\s{0,3}>\s?)+/;
/** Four spaces or a tab: an indented code block, when nothing above it continues a paragraph or a list item. */
const INDENTED = /^(?: {4}|\t)/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/;
const HORIZONTAL_RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const SETEXT_UNDERLINE = /^\s{0,3}=+\s*$/;
const LINK_DEFINITION = /^\s{0,3}\[[^\]]+\]:\s+\S+.*$/;
const LIST_ITEM = /^\s*(?:([-*+])|(\d{1,3})[.)])\s+(.*)$/;
const TASK_MARK = /^\[[ xX]\]\s+/;
/** Whole blocks a machine wrote around the prose: reminders, thinking, tool calls. */
const MACHINE_BLOCKS =
  /<(system-reminder|thinking|antml:[\w-]+|function_calls|function_results|tool_use|tool_result|command-[\w-]+|local-command-[\w-]+|task-notification|bash-[\w-]+)(?:\s[^<>]*)?>[\s\S]*?<\/\1>/gi;
/** Preformatted output (logs, listings): never prose. An unclosed one runs to the end. */
const PRE_BLOCK = /<pre(?:\s[^<>]*)?>[\s\S]*?(?:<\/pre>|$)/gi;
const HTML_COMMENT = /<!--[\s\S]*?-->/g;
const HTML_TAG = /<\/?[A-Za-z][\w:-]*(?:\s[^<>]*)?\/?>/g;
/** An insight box: its header line, its body and the closing rule. */
const INSIGHT_BLOCK = /`?[★⭐]\s*Insight[^\n]*\n[\s\S]*?\n`?─{5,}`?/g;
const BOX_DRAWING = /[─-╿]/g;
/** Pictographs, dingbats, regional flags and the joiners that glue them. */
const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}\u{20E3}]/gu;

/** The cells of a table row, outer pipes dropped. */
function tableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

function joinWords(words: string[]): string {
  if (words.length <= 1) return words[0] ?? "";
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

function endSentence(s: string): string {
  const t = s.trim();
  if (!t) return "";
  return /[.!?:;…。！？]["')\]]*$/.test(t) ? t : `${t}.`;
}

// ── Inline level ──────────────────────────────────────────────────────────

const HEX_SHA = /^(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKENISH = /^[A-Za-z0-9+/_=-]+$/;
const PATHISH = /^[~.]{0,2}\/?(?:[\w.@+%-]+\/)+[\w.@+%-]*$/;
/** Where a path starts: the root, home, or the working directory. Nothing else is told from a list of words. */
const PATH_ANCHOR = /^(?:~|\.{1,2})?\//;
/** The marks inside a one-line JSON, a query string or a connection string, around the values. */
const STRUCTURE = /([\u201C\u201D"{}[\],:=&;]+)/;

/** A run of letters and digits long enough, and mixed enough, to be an id or a secret and not a word or a number. */
const randomRun = (r: string) => r.length >= 16 && /[A-Za-z]/.test(r) && /\d/.test(r);

/**
 * Whether a word is a token, a key or a hash and not language. The hyphen, the
 * underscore, the dot and the slash end a run: "claude-sonnet-4-5-20250929"
 * is a name made of short runs, a JWT or "ya29.a0Af..." has a long mixed one.
 */
function secretLike(core: string): boolean {
  if (UUID.test(core) || HEX_SHA.test(core)) return true;
  if (core.split(/[-_./:+=]+/).some(randomRun)) return true;
  // A long run is data whatever it holds.
  if (TOKENISH.test(core) && !/[/]/.test(core) && core.length >= 48) return true;
  // The tail of a cloud secret: mixed case with a digit or a plus, cut by slashes, not a path from the root.
  return core.includes("/") && !PATH_ANCHOR.test(core) && core.length >= 24 && /[a-z]/.test(core) && /[A-Z]/.test(core) && /[\d+]/.test(core);
}

/** What one whitespace-separated word reads as: itself, its last path segment, or nothing for an id. */
function speakWord(core: string): string {
  if (!core) return core;
  // One-line JSON, a query string: each value on its own.
  if (STRUCTURE.test(core)) return core.split(STRUCTURE).map((part, i) => (i % 2 ? part : speakWord(part))).join("");
  if (secretLike(core)) return "";
  if (core.includes("/") && PATHISH.test(core)) {
    const parts = core.split("/").filter(Boolean);
    const last = parts[parts.length - 1] ?? "";
    // "and/or", "read/write/execute" and "12/22/2026" stay words; a path starts at the root or ends in a file name.
    if (parts.length >= 2 && (PATH_ANCHOR.test(core) || /[A-Za-z]\.\w{1,8}$/.test(last))) return secretLike(last) ? "" : last;
  }
  return core;
}

function speakWords(text: string): string {
  return text
    .split(/(\s+)/)
    .map((tok) => {
      if (!tok || /^\s+$/.test(tok)) return tok;
      const m = /^([("'[“‘]*)(.*?)([)"'\],.;:!?”’]*)$/.exec(tok);
      if (!m) return tok;
      const core = speakWord(m[2]!);
      // An id that goes keeps the sentence's punctuation behind it.
      return core ? `${m[1]}${core}${m[3]}` : m[3]!.replace(/[)"'\]”’]/g, "");
    })
    .join("")
    .replace(/\s+([,.;:!?])(?=\s|$)/g, "$1");
}

function urlSpoken(url: string): string {
  const trailing = /[.,;:!?)\]]+$/.exec(url)?.[0] ?? "";
  const bare = trailing ? url.slice(0, -trailing.length) : url;
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:www\.)?([^/?#\s]+)([/?#].*)?$/i.exec(bare);
  const rest = m?.[2] ?? "";
  const host = m?.[1] ?? "";
  // User info ("user:password@host", "token@host") is a credential: the whole address goes.
  if (host.includes("@")) return trailing;
  const word = host && (!rest || rest === "/") && host.length <= 30 ? host : "link";
  return word + trailing;
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&apos;": "'", "&nbsp;": " " };

/** One line or paragraph of markdown as words. */
function inlineText(raw: string): string {
  let s = raw;
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  s = s.replace(/\[([^\]]+)\]\((?:[^()]|\([^)]*\))*\)/g, "$1");
  s = s.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1");
  s = s.replace(/\[\^[^\]]+\]/g, "");
  s = s.replace(/<(https?:\/\/[^>\s]+)>/gi, "$1");
  // Inline code: short enough to be a word or a name, read as it is. A path or id is handled below.
  s = s.replace(/(`+)([^`]+?)\1/g, (_m, _ticks, code: string) => (code.trim().length <= INLINE_CODE_MAX ? code.trim() : ""));
  s = s.replace(/\b(?:[a-z][a-z0-9+.-]{1,24}:\/\/|www\.)[^\s<>"']+/gi, (u) => urlSpoken(u));
  s = s.replace(/(\*\*|__|~~)(\S|\S.*?\S)\1/g, "$2");
  s = s.replace(/\*(\S|\S[^*\n]*?\S)\*/g, "$1");
  s = s.replace(/(^|[^\w])_(\S|\S[^_\n]*?\S)_(?=[^\w]|$)/g, "$1$2");
  s = s.replace(/`+/g, "");
  s = s.replace(HTML_TAG, "");
  s = s.replace(/&(?:amp|lt|gt|quot|apos|nbsp|#39);/g, (e) => ENTITIES[e] ?? e);
  // The two marks that carry a result keep it; every other pictograph goes.
  s = s.replace(/\u274C/g, " failed ").replace(/\u2705/g, " passed ");
  s = s.replace(EMOJI, "").replace(BOX_DRAWING, "");
  return speakWords(s).replace(/\s+/g, " ").trim();
}

// ── The function ──────────────────────────────────────────────────────────

const leading = (s: string) => s.length - s.trimStart().length;

/**
 * A code fence being skipped: what closes it, and the containers it sits in.
 * `column` is where the fence itself starts (after a list marker), `closer`
 * the line that closes it, or -1 when none does ahead: such a fence runs to the
 * end of its quote or list item.
 */
type Fence = { ch: string; len: number; depth: number; listIndent: number; column: number; closer: number };

/** Where a fence's closer is: the next line at the opener's quote depth, of the same mark, indented at most three spaces past the opener. */
function findCloser(lines: readonly string[], depth: readonly number[], from: number, ch: string, len: number, column: number, at: number): number {
  const close = new RegExp(`^${ch === "`" ? "`" : "~"}{${len},}\\s*$`);
  for (let j = from; j < lines.length; j++) {
    const line = lines[j]!.replace(/\t/g, "    ");
    if (depth[j] === at && leading(line) <= column + 3 && close.test(line.trimStart())) return j;
  }
  return -1;
}

/** The kind of line above, for what may start an indented code block under it. */
type Above = "blank" | "code" | "heading" | "item" | "text" | "other";

/**
 * The words of an agent message, one paragraph, heading or list item per line.
 * Empty when nothing in it is prose (only code, only a table of ids).
 */
export function speakableText(raw: string | null | undefined): string {
  if (!raw) return "";
  // The CLI's own failure rows ("API Error: 529 ...") are state, not a reply.
  if (isApiErrorBanner(raw)) return "";
  const text = raw
    .replace(/\r\n?/g, "\n")
    .replace(ANSI_RE, "")
    .replace(MACHINE_BLOCKS, "\n")
    .replace(PRE_BLOCK, "\n")
    .replace(HTML_COMMENT, "")
    .replace(INSIGHT_BLOCK, "");
  // Each line without its quote markers, and how deep the quote is: a fence
  // inside a quote is still a fence, and it ends where the quote does.
  const depth: number[] = [];
  const lines = text.split("\n").map((l, i) => {
    const q = QUOTE_PREFIX.exec(l);
    depth[i] = q ? (q[0].match(/>/g) ?? []).length : 0;
    return q ? l.slice(q[0].length) : l;
  });
  const out: string[] = [];
  let para: string[] = [];
  let fence: Fence | null = null;
  let above: Above = "blank";
  /** Inside a list item: the column its text starts at, else -1. */
  let listColumn = -1;

  const flush = () => {
    if (!para.length) return;
    const t = inlineText(para.join(" "));
    if (t) out.push(t);
    para = [];
  };
  const unit = (s: string, sentence = true) => {
    flush();
    const t = inlineText(s);
    if (t) out.push(sentence ? endSentence(t) : t);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const blank = !line.trim();
    if (fence) {
      if (fence.closer >= 0) {
        // A closer is ahead: the fence holds whatever its body's indent or quote.
        if (i >= fence.closer) fence = null;
        continue;
      }
      // No closer: the quote or the list item holding the fence ended, and so did the fence.
      const left = !blank && (depth[i]! < fence.depth || (fence.listIndent > 0 && leading(line) < fence.listIndent));
      if (!left) continue;
      fence = null;
    }
    if (blank) {
      flush();
      above = "blank";
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open && !(open[3]![0] === "`" && open[4]!.includes("`"))) {
      flush();
      const marked = open[1]!.trim() !== "";
      const ch = open[3]![0]!;
      const column = open[1]!.replace(/\t/g, "    ").length;
      fence = { ch, len: open[3]!.length, depth: depth[i]!, listIndent: marked ? column : 0, column, closer: findCloser(lines, depth, i + 1, ch, open[3]!.length, column, depth[i]!) };
      above = "other";
      continue;
    }
    // An indented code block: four spaces after a blank line (or another code line),
    // unless a list item's own continuation is what is indented.
    const indent = INDENTED.test(line) ? leading(line.replace(/\t/g, "    ")) : 0;
    // Under a heading or a list item it is code too: whether it continues the item's text is unclear, and unclear is not said.
    if (indent && !para.length && above !== "text" && (listColumn < 0 || indent >= listColumn + 4)) {
      above = "code";
      continue;
    }
    // A table: a row of cells and a rule of dashes under it. Said as its columns.
    if (line.includes("|") && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1]!) && lines[i + 1]!.includes("-")) {
      flush();
      const cols = tableCells(line).map(inlineText).filter(Boolean);
      out.push(cols.length ? `Table with columns ${joinWords(cols)}.` : "A table.");
      above = "other";
      i += 1;
      while (i + 1 < lines.length && lines[i + 1]!.trim() && lines[i + 1]!.includes("|")) i += 1;
      continue;
    }
    if (HORIZONTAL_RULE.test(line) || SETEXT_UNDERLINE.test(line) || LINK_DEFINITION.test(line)) {
      flush();
      above = "other";
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      listColumn = -1;
      unit(heading[1]!);
      above = "heading";
      continue;
    }
    const item = LIST_ITEM.exec(line);
    if (item) {
      listColumn = line.length - item[3]!.length;
      const body = item[3]!.replace(TASK_MARK, "");
      unit(item[2] ? `${item[2]}. ${body}` : body);
      above = "item";
      continue;
    }
    if (!leading(line)) listColumn = -1;
    para.push(line.trim());
    above = "text";
  }
  flush();
  return out.join("\n");
}

// ── Chunks ────────────────────────────────────────────────────────────────

/** Where a long run may be cut when it has no space: after a comma, a colon or a CJK mark. */
const SOFT_BREAKS = [" ", ",", ";", ":", "\u3001", "\u3002", "\uFF0C", "\uFF1B", "\uFF1A", "\uFF09", "\u300D"];

/** A piece of text no longer than `max`, cut at a space (or another break) when there is one, never inside a character. */
function hardSplit(piece: string, max: number): string[] {
  const parts: string[] = [];
  let rest = piece.trim();
  while (rest.length > max) {
    let cut = 0;
    for (const b of SOFT_BREAKS) cut = Math.max(cut, rest.lastIndexOf(b, max - 1) + 1);
    if (cut < max * 0.5) {
      cut = max;
      // Never between the halves of a surrogate pair.
      const c = rest.charCodeAt(cut - 1);
      if (c >= 0xd800 && c <= 0xdbff) cut -= 1;
    }
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

/**
 * A sentence ends at a CJK mark, or at . ! ? that is followed by a space or the
 * end of the line: "3.5", "foo.ts" and "codecast.sh" are not cut.
 */
const SENTENCE = /[^\n]*?(?:[\u3002\uFF01\uFF1F]+["')\]]*|[.!?]+["')\]]*(?=\s|$))\s*|[^\n]+$/g;

/** Said after the last chunk of a reply that was cut: the listener is told. */
export const READ_ALOUD_CUT_NOTE = "The rest of this reply was not read.";

/**
 * The text cut into pieces a voice takes one at a time: whole sentences packed
 * up to `max` characters, never more than `maxChunks` of them. `truncated` is
 * true when the text ran past that cap, and the last chunk then ends with
 * READ_ALOUD_CUT_NOTE.
 */
export function speakChunks(
  text: string,
  max: number = READ_ALOUD_CHUNK_CHARS,
  maxChunks: number = READ_ALOUD_MAX_CHUNKS,
): { chunks: string[]; truncated: boolean } {
  const pieces: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    for (const sentence of line.match(SENTENCE) ?? [line]) {
      const t = sentence.trim();
      if (!t) continue;
      if (t.length > max) pieces.push(...hardSplit(t, max));
      else pieces.push(t);
    }
  }
  const chunks: string[] = [];
  let current = "";
  for (const piece of pieces) {
    if (current && current.length + 1 + piece.length > max) {
      chunks.push(current);
      current = piece;
    } else {
      current = current ? `${current} ${piece}` : piece;
    }
  }
  if (current) chunks.push(current);
  const truncated = chunks.length > maxChunks;
  const kept = chunks.slice(0, maxChunks);
  if (truncated) {
    // The note fits inside the chunk size too: the last chunk gives up words for it.
    const room = max - READ_ALOUD_CUT_NOTE.length - 1;
    const last = kept[kept.length - 1]!;
    kept[kept.length - 1] = `${last.length > room ? (hardSplit(last, room)[0] ?? "") : last} ${READ_ALOUD_CUT_NOTE}`.trim();
  }
  return { chunks: kept, truncated };
}

/** What a voice reads for a stored message: its prose, in chunks. */
export function readAloudChunks(content: string | null | undefined): { chunks: string[]; truncated: boolean } {
  return speakChunks(speakableText(content));
}

/** Whether a message has anything a voice could say. */
export function hasSpeakableText(content: string | null | undefined): boolean {
  return speakableText(content).length > 0;
}

// ── The server's answer ───────────────────────────────────────────────────

/** Why the vendor voice gave no audio for a message. */
export type ReadAloudRefusal =
  /** Not signed in. */
  | "signed_out"
  /** The person's Read aloud switch is off. */
  | "off"
  /** The message is not there or the person may not read it. */
  | "denied"
  /** Nothing in it is prose. */
  | "empty"
  /** The message is end-to-end encrypted: only a device can read it. */
  | "encrypted"
  /** The team has no BAA with the vendor. */
  | "refused"
  /** The deployment has no key. */
  | "unconfigured"
  /** This person has used the day's Read aloud allowance. */
  | "limited"
  /** The vendor failed or the audio did not come. */
  | "failed";

export type SpeakChunkResult =
  | { ok: true; chunk: number; chunks: number; truncated: boolean; mime: string; audio: ArrayBuffer }
  | { ok: false; reason: ReadAloudRefusal; error: string };
