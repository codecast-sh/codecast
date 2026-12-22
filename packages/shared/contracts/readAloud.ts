// Read aloud: an agent's reply turned into words a voice can say.
//
// One function for the web and the phone (and the server, which builds the
// text it sends to the voice from the stored message, never from anything a
// client sends). It keeps prose and drops what a listener should not hear:
//
// - code: fenced blocks (also inside a quote or a list item, at any indent),
//   indented blocks and <pre>; blocks a machine wrote (tool calls, tool
//   results, thinking, reminders: readAloudBlocks.ts), terminal colour, box
//   drawing, and the CLI's own API error rows. Those blocks come out of the
//   WHOLE message before the length cut, so one whose end lies past the cut is
//   not read, and a block that never closes takes the rest of the message
//   (when unsure, less is said). A closing machine tag with no opener
//   drops what came before it. A tag only mentioned in inline code or a fence
//   is a tag too. Words dropped from the start or the end are said
//   (READ_ALOUD_START_NOTE, READ_ALOUD_CUT_NOTE). A fence with a
//   closer ahead stays open to it whatever its body's indent, and the closer
//   counts only at the opener's quote depth and at most three spaces deeper;
//   an unclosed fence runs to the end of its quote or list item, or of the
//   message, and says so when lines after a blank line inside it were skipped
//   (READ_ALOUD_CUT_NOTE). Where it is unclear whether a line is code, it is not
//   said;
// - an insight box ends at its closing rule when that rule is in its own
//   paragraph, else at the end of that paragraph;
// - a table is said as its columns ("Table with columns A, B and C.");
// - a link reads as its text, a bare URL as its host or "link", an image as
//   its alt text;
// - markdown marks (headings, emphasis, lists, quotes, rules) go, while a
//   heading or a list item keeps a full stop so the voice pauses;
// - ids and secrets go: uuids (also inside a longer word), commit hashes, the
//   known key prefixes, long mixed tokens (also dotted, slashed or inside
//   one-line JSON), any URL with user info. A path reads as its last segment,
//   inline code reads only when it is short. Dates, word lists
//   ("read/write/execute", "Postgres16/MySQL8/SQLite") and model names stay as
//   they are; a cross and a check mark read as "failed" and "passed";
// - a fence that opens after words on its line ("Here it is: ```ts") is a
//   fence: the words are said, the code is not.
//
// Time is linear in the message: the machine blocks are removed in one pass
// over all of it, then only the first INPUT_MAX characters of what is left are
// looked at (a cut is said, READ_ALOUD_CUT_NOTE), a line is handled in pieces
// of LINE_MAX, and no pattern pairs an opener with a closer by searching to
// the end of the message for each one.
//
// Only a message's own `content` is ever passed in: tool results and tool
// inputs live in other fields and never reach this function.

import { isApiErrorBanner } from "./apiErrorBanner";
import { ANSI_RE } from "./plainText";
import { CLOSER_MARK, lastRealCloser, scanMachineBlocks } from "./readAloudBlocks";

export { MACHINE_BLOCK_NAMES } from "./readAloudBlocks";

/** Characters per chunk handed to the voice (OpenAI's speech input cap is 4096). */
export const READ_ALOUD_CHUNK_CHARS = 1200;
/** Chunks per message. A longer reply is read up to here and no further. */
export const READ_ALOUD_MAX_CHUNKS = 6;
/** Inline code at most this long reads aloud, longer is dropped. */
const INLINE_CODE_MAX = 30;
/** The most of a message that is looked at. The voice reads far less than this (READ_ALOUD_MAX_CHUNKS of READ_ALOUD_CHUNK_CHARS). */
export const READ_ALOUD_INPUT_MAX = 48_000;
const INPUT_MAX = READ_ALOUD_INPUT_MAX;
/** The longest line handed on whole: a longer one is cut at a space, which reads the same. */
const LINE_MAX = 600;
/** The longest paragraph read as one unit: a longer run of lines is read in parts. */
const PARA_MAX = 1800;

// ── Block level ───────────────────────────────────────────────────────────

/** A fence opens on a line of its own or on a list item's line ("- ```"), at any indent: models nest them. */
const FENCE_OPEN = /^((\s*)(?:(?:[-*+]|\d{1,3}[.)])\s+)?)(`{3,}|~{3,})(.*)$/;
/** A line that ends in a run of backticks and an optional language word: a fence opening after words ("Here it is: ```ts", "- [ ] ```"). */
const FENCE_AFTER_WORDS = /^(.*?\S)\s*(`{3,})\s*([\w+#.-]*)\s*$/;
/** What a list marker, a task box or a bullet leaves of the words before a fence. */
const LEAD_MARK = /^(?:(?:[•◦▪‣·]|[A-Za-z][.)]|[-*+]|\d{1,3}[.)])(?:\s+|$))*(?:\[[ xX]\](?:\s+|$))?/;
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
const HTML_TAG = /<\/?[A-Za-z][\w:-]*(?:\s[^<>]*)?\/?>/g;
/** An insight box: its header (the rest of its line is found by `cutInsights`), and the closing rule after its body. */
const INSIGHT_MARK = /`?[★⭐]\s*Insight/g;
const INSIGHT_CLOSE = /\n`?─{5,}`?/g;
/** The end of a paragraph: the line break before a blank line. */
const INSIGHT_PARA_END = /\n[ \t]*\n/g;
const BOX_DRAWING = /[─-╿]/g;
/** Pictographs, dingbats, regional flags and the joiners that glue them. */
const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}\u{20E3}]/gu;

/**
 * Cut each insight box: from its header line to the closing rule after its
 * body, when that rule starts in the header's own paragraph. A box with no rule
 * of its own there (a rule further down belongs to something else) ends at its
 * paragraph, so the paragraphs after it are still said. The header's line end,
 * the paragraph's end and the closing rule are each looked for once past the
 * last place they were found, so a run of headers costs a pass over the text,
 * not one per header.
 */
function cutInsights(text: string): string {
  const parts: string[] = [];
  let copied = 0;
  let from = 0;
  let newline = -2;
  let blankAt = -2;
  let rule = { at: -2, end: -2 };
  for (;;) {
    INSIGHT_MARK.lastIndex = from;
    const m = INSIGHT_MARK.exec(text);
    if (!m) break;
    const at = m.index + m[0].length;
    if (newline !== -1 && newline < at) newline = text.indexOf("\n", at);
    // No line end ahead: no header is complete from here on.
    if (newline < 0) break;
    const end = newline + 1;
    if (blankAt !== -1 && blankAt < newline) {
      INSIGHT_PARA_END.lastIndex = newline;
      const bm = INSIGHT_PARA_END.exec(text);
      blankAt = bm ? bm.index : -1;
    }
    if (rule.at !== -1 && rule.at < newline) {
      INSIGHT_CLOSE.lastIndex = newline;
      const cm = INSIGHT_CLOSE.exec(text);
      rule = cm ? { at: cm.index, end: cm.index + cm[0].length } : { at: -1, end: -1 };
    }
    parts.push(text.slice(copied, m.index));
    copied = from = rule.at >= 0 && (blankAt < 0 || rule.at < blankAt) ? rule.end : blankAt < 0 ? text.length : blankAt;
  }
  parts.push(text.slice(copied));
  return parts.join("");
}

/**
 * The start of an inline code span that begins before `to` and is not closed
 * before it (a run of backticks, then the next run of the same length), or -1.
 * Only spans that have a closer anywhere in `line` count: a lone backtick is text.
 */
function openSpanAt(line: string, from: number, to: number): { at: number; len: number } | -1 {
  let open: { at: number; len: number } | null = null;
  const ticks = /`+/g;
  ticks.lastIndex = from;
  for (let m = ticks.exec(line); m && m.index < to; m = ticks.exec(line)) {
    if (open && m[0].length === open.len) open = null;
    else if (!open) open = { at: m.index, len: m[0].length };
  }
  if (!open) return -1;
  return spanCloser(line, open.at, open.len) >= 0 ? open : -1;
}

/** The index after the run of exactly `len` backticks that closes the span opened at `at`, or -1. */
function spanCloser(line: string, at: number, len: number): number {
  const ticks = /`+/g;
  ticks.lastIndex = at + len;
  for (let m = ticks.exec(line); m; m = ticks.exec(line)) if (m[0].length === len) return m.index + len;
  return -1;
}

/**
 * A line cut into pieces of at most `max`, at a space when there is one, and
 * never inside an inline code span: each piece is read on its own, and half a
 * span has no pair for its backtick, so its words would be read as prose. A cut
 * that would fall in one moves before the span. A span longer than a piece is
 * code and is dropped whole.
 */
function cutLong(line: string, max: number): string[] {
  if (line.length <= max) return [line];
  const pieces: string[] = [];
  let at = 0;
  while (line.length - at > max) {
    let cut = line.lastIndexOf(" ", at + max);
    if (cut <= at + max / 2) {
      cut = at + max;
      // Never between the halves of a surrogate pair.
      const c = line.charCodeAt(cut - 1);
      if (c >= 0xd800 && c <= 0xdbff) cut -= 1;
    }
    const span = openSpanAt(line, at, cut);
    if (span !== -1) {
      if (span.at > at) cut = span.at;
      else {
        // The span starts the piece and runs past it: it is code, and none of it is read.
        at = spanCloser(line, span.at, span.len);
        while (line[at] === " ") at++;
        continue;
      }
    }
    pieces.push(line.slice(at, cut));
    at = cut;
    while (line[at] === " ") at++;
  }
  if (at < line.length) pieces.push(line.slice(at));
  return pieces;
}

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
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
/** What a service's keys start with. The rest of the word decides: a short or plain tail ("sk-learn", "npm_config") is language. */
const KEY_PREFIX = /^(?:sk-|[sp]k_(?:live|test)_|rk_(?:live|test)_|gh[pousr]_|github_pat_|glpat-|gldt-|xox[abprs]-|xapp-|hf_|AIza|ya29\.|shpat_|shpss_|whsec_|npm_|dop_v1_|SG\.)/;
const AWS_KEY_ID = /^(?:AKIA|ASIA)[A-Z0-9]{16}$/;
/** A word of a list of names: "Postgres16", "MySQL8", "OpenIDConnect", "SQLite". A secret's pieces do not read this way. */
const NAME_WORD = /^(?:[A-Z][a-z]+|[A-Z](?=[A-Z][a-z])|[a-z]+(?=[A-Z])|[A-Z]{2,}(?=[A-Z][a-z]|\d|$)|\d+)+$/;
const TOKENISH = /^[A-Za-z0-9+/_=-]+$/;
const RUN_BREAKS = /[-_./:+=]+/;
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
  if (UUID.test(core) || HEX_SHA.test(core) || AWS_KEY_ID.test(core)) return true;
  const key = KEY_PREFIX.exec(core);
  if (key) {
    const rest = core.slice(key[0].length);
    if (rest.length >= 8 && (/\d/.test(rest) || rest.length >= 20)) return true;
  }
  const runs = core.split(RUN_BREAKS);
  if (runs.some(randomRun)) return true;
  if (TOKENISH.test(core) && !core.includes("/")) {
    // A long run is data whatever it holds.
    if (core.length >= 48) return true;
    // Several pieces that are neither plain words nor plain numbers: a key cut by hyphens into short parts.
    if (core.length >= 32 && /\d/.test(core) && runs.filter((r) => r.length >= 6 && (/\d/.test(r) || /[A-Z]/.test(r))).length >= 3) return true;
  }
  // The tail of a cloud secret: mixed case with a digit or a plus, cut by slashes, not a path from the root and not a list of names.
  return core.includes("/") && !PATH_ANCHOR.test(core) && core.length >= 24 && /[a-z]/.test(core) && /[A-Z]/.test(core) && /[\d+]/.test(core) && !core.split("/").every((w) => NAME_WORD.test(w));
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

const WORD_OPEN = "(\"'[“‘";
const WORD_CLOSE = ")\"'],.;:!?”’";

/** The marks before and after a word, and the word. */
function splitWord(tok: string): [string, string, string] {
  let a = 0;
  while (a < tok.length && WORD_OPEN.includes(tok[a]!)) a++;
  let b = tok.length;
  while (b > a && WORD_CLOSE.includes(tok[b - 1]!)) b--;
  return [tok.slice(0, a), tok.slice(a, b), tok.slice(b)];
}

/** The words of one run of text with single spaces: ids and secrets taken out, paths as their last part. */
function speakWords(text: string): string {
  return text
    .split(" ")
    .map((tok) => {
      if (!tok) return tok;
      const [before, word, after] = splitWord(tok);
      const core = speakWord(word);
      // An id that goes keeps the sentence's punctuation behind it.
      return core ? `${before}${core}${after}` : after.replace(/[)"'\]”’]/g, "");
    })
    .join(" ")
    .replace(/ +([,.;:!?])(?= |$)/g, "$1");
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
  let s = raw.replace(/\s+/g, " ");
  // Each bracket pattern looks a bounded way ahead, so a run of "[" costs a bounded amount each.
  s = s.replace(/!\[([^\]]{0,300})\]\([^)]{0,500}\)/g, "$1");
  s = s.replace(/\[([^\]]{1,300})\]\((?:[^()]|\([^)]{0,200}\)){0,500}\)/g, "$1");
  s = s.replace(/\[([^\]]{1,300})\]\[[^\]]{0,100}\]/g, "$1");
  s = s.replace(/\[\^[^\]]{1,100}\]/g, "");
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
  // The marks that carry a result keep it; every other pictograph goes.
  s = s.replace(/[\u274C\u2717\u2718]/g, " failed ").replace(/[\u2705\u2713\u2714]/g, " passed ");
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

/** What the closer searches have found out, so a message full of unclosed fences is looked through once. */
type CloserSearch = { budget: number; missing: Map<string, number> };

/** A line that is nothing but a run of `ch` at least `len` long. */
function closesFence(line: string, ch: string, len: number): boolean {
  let i = 0;
  while (line[i] === ch) i++;
  return i >= len && !line.slice(i).trim();
}

/**
 * Where a fence's closer is: the next line at the opener's quote depth, of the
 * same mark, indented at most three spaces past the opener. A search that found
 * none from some line finds none from any later line for the same kind of
 * opener, and the searches together look at a bounded number of lines: past
 * that a fence is taken as having no closer.
 */
function findCloser(search: CloserSearch, lines: readonly string[], depth: readonly number[], from: number, ch: string, len: number, column: number, at: number): number {
  const key = `${ch}${len}:${column}:${at}`;
  const missingFrom = search.missing.get(key);
  if (missingFrom !== undefined && from >= missingFrom) return -1;
  for (let j = from; j < lines.length; j++) {
    if (--search.budget < 0) return -1;
    if (depth[j] !== at) continue;
    const line = lines[j]!.replace(/\t/g, "    ");
    if (leading(line) <= column + 3 && closesFence(line.trimStart(), ch, len)) return j;
  }
  search.missing.set(key, from);
  return -1;
}

/** What is left to say of the words before a fence: the list mark and the task box are not. */
function wordsBeforeFence(prefix: string): string {
  const p = prefix.trim();
  return p.slice(LEAD_MARK.exec(p)![0].length).trim();
}

/** The kind of line above, for what may start an indented code block under it. */
type Above = "blank" | "code" | "heading" | "item" | "text" | "other";

/**
 * The words of an agent message, one paragraph, heading or list item per line.
 * Empty when nothing in it is prose (only code, only a table of ids).
 */
export function speakableText(content: string | null | undefined): string {
  const raw = content;
  if (!raw) return "";
  // The CLI's own failure rows ("API Error: 529 ...") are state, not a reply.
  if (isApiErrorBanner(raw.length > INPUT_MAX ? raw.slice(0, INPUT_MAX) : raw)) return "";
  let text = raw.replace(/\r\n?/g, "\n").replace(ANSI_RE, "");
  // Blocks a machine wrote come out of the whole message first, so none of one that closes past the cut is read.
  const scan = scanMachineBlocks(text);
  text = cutInsights(scan.text);
  // Only the start of what is left is looked at; the rest is said to be left out.
  const cut = text.length > INPUT_MAX;
  /** A closer with no opener past the cut that is not in an inline code span: it cannot be told from a real one there, so what was before it is not read. */
  let lateCloser = false;
  if (cut) {
    const at = text.lastIndexOf("\n", INPUT_MAX);
    const beyond = text.slice(at > INPUT_MAX / 2 ? at : INPUT_MAX);
    if (beyond.includes(CLOSER_MARK)) lateCloser = beyond.split("\n").some((l) => lastRealCloser(l) >= 0);
    text = text.slice(0, at > INPUT_MAX / 2 ? at : INPUT_MAX);
  }
  // Each line without its quote markers, and how deep the quote is: a fence
  // inside a quote is still a fence, and it ends where the quote does.
  const depth: number[] = [];
  const lines: string[] = [];
  for (const l of text.split("\n")) {
    const q = QUOTE_PREFIX.exec(l);
    const d = q ? (q[0].match(/>/g) ?? []).length : 0;
    for (const piece of cutLong(q ? l.slice(q[0].length) : l, LINE_MAX)) {
      depth.push(d);
      lines.push(piece);
    }
  }
  const search: CloserSearch = { budget: 200_000, missing: new Map() };
  const out: string[] = [];
  let para: string[] = [];
  let paraChars = 0;
  /** Runs of backticks in the paragraph: an odd number is a code span still open, which a flush would cut in two. */
  let paraTicks = 0;
  let fence: Fence | null = null;
  /** Lines skipped inside a fence with no closer after a blank line: what follows looks like words, and the fence ran to the end of the message, so the voice says so. */
  let blankInFence = false;
  let lostInFence = false;
  let above: Above = "blank";
  /** Inside a list item: the column its text starts at, else -1. */
  let listColumn = -1;

  /** Words were dropped from before a closer with no opener. */
  let lostBefore = scan.head;
  const words = (s: string) => /\S/.test(s);
  /** A closer with no opener stands in the line, after `before`: everything said so far, and the words before it, were inside a block that was never opened. */
  const dropEverything = (before: string) => {
    if (!lostBefore && (words(before) || para.some(words) || out.some(words))) lostBefore = true;
    out.length = 0;
    para = [];
    paraChars = 0;
    paraTicks = 0;
    above = "blank";
    listColumn = -1;
  };
  /** A line with closer marks in it: what is before the last one outside an inline code span goes, the marks in code are mentions and go alone. */
  const settle = (l: string): string => {
    const at = lastRealCloser(l);
    // A mark in code becomes a space, so the backticks around it still pair as they did.
    if (at < 0) return l.replaceAll(CLOSER_MARK, " ");
    dropEverything(l.slice(0, at));
    return l.slice(at + 1).replaceAll(CLOSER_MARK, " ").trimStart();
  };
  const flush = () => {
    if (!para.length) return;
    const t = inlineText(para.join(" "));
    if (t) out.push(t);
    para = [];
    paraChars = 0;
    paraTicks = 0;
  };
  const unit = (s: string, sentence = true) => {
    flush();
    const t = inlineText(s);
    if (t) out.push(sentence ? endSentence(t) : t);
  };

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    let blank = !line.trim();
    if (fence) {
      if (fence.closer >= 0) {
        // A closer is ahead: the fence holds whatever its body's indent or quote.
        if (i >= fence.closer) fence = null;
        continue;
      }
      // No closer: the quote or the list item holding the fence ended, and so did the fence.
      const left = !blank && (depth[i]! < fence.depth || (fence.listIndent > 0 && leading(line) < fence.listIndent));
      if (!left) {
        // A closer in a fence that never closes cannot be told from a real one: it counts, and less is read.
        if (line.includes(CLOSER_MARK)) dropEverything(line.slice(0, line.lastIndexOf(CLOSER_MARK)));
        if (blank) blankInFence = true;
        else if (blankInFence) lostInFence = true;
        continue;
      }
      fence = null;
      blankInFence = lostInFence = false;
    }
    if (line.includes(CLOSER_MARK)) {
      line = settle(line);
      blank = !line.trim();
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
      fence = { ch, len: open[3]!.length, depth: depth[i]!, listIndent: marked ? column : 0, column, closer: findCloser(search, lines, depth, i + 1, ch, open[3]!.length, column, depth[i]!) };
      above = "other";
      continue;
    }
    // A fence that opens after words on its line, with its closer ahead: the words are said, the code is not.
    const after = FENCE_AFTER_WORDS.exec(line);
    if (after && !after[1]!.includes("```")) {
      const column = leading(line.replace(/\t/g, "    "));
      const closer = findCloser(search, lines, depth, i + 1, "`", after[2]!.length, column, depth[i]!);
      if (closer >= 0) {
        const words = wordsBeforeFence(after[1]!);
        if (words) {
          para.push(words);
          flush();
        } else flush();
        fence = { ch: "`", len: after[2]!.length, depth: depth[i]!, listIndent: 0, column, closer };
        above = "other";
        continue;
      }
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
    paraChars += line.length;
    paraTicks += line.match(/`+/g)?.length ?? 0;
    if (paraChars > PARA_MAX && (paraTicks % 2 === 0 || paraChars > 2 * PARA_MAX)) flush();
    above = "text";
  }
  flush();
  // Words dropped from the start (a closer with no opener) or the end (a tag with no end) are said to be left out.
  if (lateCloser) dropEverything("");
  if (lostBefore && out.length) out.unshift(READ_ALOUD_START_NOTE);
  if ((cut || scan.tail || (fence && lostInFence)) && out.length) out.push(READ_ALOUD_CUT_NOTE);
  const said = out.join("\n");
  // No mark ever reaches the voice.
  return said.includes(CLOSER_MARK) ? said.replaceAll(CLOSER_MARK, "") : said;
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

const CJK_END = "\u3002\uFF01\uFF1F";
const SENTENCE_CLOSERS = "\"')]";

/**
 * The sentences of one line. A sentence ends at a CJK mark, or at . ! ? that is
 * followed by a space or the end of the line: "3.5", "foo.ts" and "codecast.sh"
 * are not cut.
 */
function sentencesOf(line: string): string[] {
  const sentences: string[] = [];
  const n = line.length;
  let start = 0;
  let i = 0;
  while (i < n) {
    const c = line[i]!;
    const cjk = CJK_END.includes(c);
    if (!cjk && !(c === "." || c === "!" || c === "?")) {
      i++;
      continue;
    }
    let j = i;
    while (j < n && (cjk ? CJK_END.includes(line[j]!) : ".!?".includes(line[j]!))) j++;
    let k = j;
    while (k < n && SENTENCE_CLOSERS.includes(line[k]!)) k++;
    if (!cjk && k < n && !/\s/.test(line[k]!)) {
      i = j;
      continue;
    }
    sentences.push(line.slice(start, k));
    while (k < n && /\s/.test(line[k]!)) k++;
    start = i = k;
  }
  if (start < n) sentences.push(line.slice(start));
  return sentences;
}

/** Said after the last chunk of a reply that was cut: the listener is told. */
export const READ_ALOUD_CUT_NOTE = "The rest of this reply was not read.";
/** Said first when words before a closing machine tag were dropped. */
export const READ_ALOUD_START_NOTE = "The start of this reply was not read.";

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
    for (const sentence of sentencesOf(line)) {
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
  const text = speakableText(content);
  const { chunks, truncated } = speakChunks(text);
  return { chunks, truncated: truncated || text.endsWith(READ_ALOUD_CUT_NOTE) || text.startsWith(READ_ALOUD_START_NOTE) };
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
