// Read aloud: an agent's reply turned into words a voice can say.
//
// One function for the web and the phone (and the server, which builds the
// text it sends to the voice from the stored message, never from anything a
// client sends). It keeps prose and drops what a listener should not hear:
//
// - code: fenced blocks (also in a quote or a list item, at any indent),
//   indented blocks and <pre>; blocks a machine wrote (readAloudBlocks.ts),
//   terminal colour, box drawing and the CLI's own API error rows;
// - an insight box: a header line with a run of the rule character, to its
//   closing rule or its first blank line, and neither counts inside a fence;
// - a table, said as its columns; a link as its text, a bare URL as its host
//   or "link", an image as its alt text; markdown marks go, a heading or a
//   list item keeps a full stop so the voice pauses;
// - ids and secrets: uuids, hashes, key prefixes, long mixed tokens, any URL
//   with user info. A path reads as its last segment, inline code only when it
//   is short.
//
// ONE WALK over the lines decides where code is. The scanner of
// readAloudBlocks.ts leaves a CLOSER_MARK where a closing machine tag had no
// opener, and drops nothing before it. Every line of the walk, whatever it is
// (prose, a table row, a list item, a box line, a fence's closing line), passes
// the same mark check, and no step before the walk removes text by looking at
// lines. A mark is real or a mention:
//
// - in inline code it is a mention only when it stands alone in its own span
//   (a run of backticks, marks and spaces, a run of the same length). Any other
//   mark is real: what is before it is not read, and neither is the rest of its
//   paragraph when that holds an odd number of backtick runs;
// - in a fence it is a mention only when the pairing is certain: the fence
//   closes, no line between the mark and the fence's end starts a fence run,
//   the mark is not shallower than the fence, and the message has no fence left
//   open. Otherwise nothing before it or after it is read. A closing line with
//   marks after it closes the fence, and the marks are outside it;
// - a real mark drops everything said so far.
//
// Whenever words were dropped the voice says so (READ_ALOUD_START_NOTE for the
// start, READ_ALOUD_CUT_NOTE for the rest), also when nothing else is left. Where
// it is unclear whether a line is code, it is not said.
//
// Time is linear in the message: the machine blocks come out in one pass over
// all of it, only the first INPUT_MAX characters of what is left are looked at,
// a line is handled in pieces of LINE_MAX, and no step searches to the end of
// the message for each opener or mark.
//
// Only a message's own `content` is ever passed in: tool results and tool
// inputs live in other fields and never reach this function.

import { isApiErrorBanner } from "./apiErrorBanner";
import { ANSI_RE } from "./plainText";
import { inlineText } from "./readAloudInline";
import { CLOSER_MARK, lastRealMark, scanMachineBlocks } from "./readAloudBlocks";

export { MACHINE_BLOCK_NAMES } from "./readAloudBlocks";

/** Characters per chunk handed to the voice (OpenAI's speech input cap is 4096). */
export const READ_ALOUD_CHUNK_CHARS = 1200;
/** Chunks per message. A longer reply is read up to here and no further. */
export const READ_ALOUD_MAX_CHUNKS = 6;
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
/** An insight box: its header line carries a run of the rule character, and its closing rule starts a line. */
const INSIGHT_HEADER = /^\s*`?[★⭐]\s*Insight\b.*─{3,}/;
const INSIGHT_RULE = /^\s*`?─{5,}/;
/** A line that starts a fence of any length with any word after it: where code may begin or end. */
const FENCE_START = /^\s*(?:(?:[-*+]|\d{1,3}[.)])\s+)?(?:`{3,}|~{3,})/;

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

// ── The function ──────────────────────────────────────────────────────────

const leading = (s: string) => s.length - s.trimStart().length;

/**
 * A code fence being skipped: what closes it, and the containers it sits in.
 * `column` is where the fence itself starts (after a list marker), `closer`
 * the line that closes it, or -1 when none does ahead: such a fence runs to the
 * end of its quote or list item.
 */
type Fence = { ch: string; len: number; depth: number; listIndent: number; column: number; closer: number; from: number };

/** What the closer searches have found out, so a message full of unclosed fences is looked through once. */
type CloserSearch = { budget: number; missing: Map<string, number> };

/** A line that is nothing but a run of `ch` at least `len` long. */
function closesFence(line: string, ch: string, len: number): boolean {
  let i = 0;
  while (line[i] === ch) i++;
  // Marks after the run belong to the closing line, and are outside the fence.
  return i >= len && !line.slice(i).replaceAll(CLOSER_MARK, "").trim();
}

/** A line of a fence that never closed that reads as a sentence: if it is said to be code, the listener is told it was not read. */
function looksProse(line: string): boolean {
  const t = line.trim();
  return /^[A-Z]/.test(t) && /[.!?]$/.test(t) && !/[{}();=<>$#\\|`]/.test(t) && t.split(/\s+/).length >= 3;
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
  text = scan.text;
  // Only the start of what is left is looked at; the rest is said to be left out.
  const cut = text.length > INPUT_MAX;
  /** A closer past the cut that is not alone in a code span: it cannot be told from a real one there, so what was before it is not read. */
  let lateCloser = false;
  if (cut) {
    const at = text.lastIndexOf("\n", INPUT_MAX);
    const beyond = text.slice(at > INPUT_MAX / 2 ? at : INPUT_MAX);
    if (beyond.includes(CLOSER_MARK)) lateCloser = beyond.split("\n").some((l) => lastRealMark(l) >= 0);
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
  // What the marks need to know of the lines around them: where the next fence run starts, where the next paragraph break is, and the backtick runs up to each line.
  const n = lines.length;
  const fenceAt: number[] = [];
  const breakAt: number[] = [];
  const paraAt: number[] = [0];
  const runsTo: number[] = [0];
  if (text.includes(CLOSER_MARK)) {
    fenceAt[n] = breakAt[n] = n;
    for (let j = n - 1; j >= 0; j--) {
      const start = FENCE_START.test(lines[j]!);
      fenceAt[j] = start ? j : fenceAt[j + 1]!;
      breakAt[j] = start || !lines[j]!.trim() ? j : breakAt[j + 1]!;
    }
    for (let j = 0; j < n; j++) {
      runsTo[j + 1] = runsTo[j]! + (lines[j]!.match(/`+/g)?.length ?? 0);
      paraAt[j + 1] = breakAt[j] === j ? j + 1 : paraAt[j]!;
    }
  }
  const search: CloserSearch = { budget: 200_000, missing: new Map() };
  const out: string[] = [];
  let para: string[] = [];
  let paraChars = 0;
  /** Runs of backticks in the paragraph: an odd number is a code span still open, which a flush would cut in two. */
  let paraTicks = 0;
  let fence: Fence | null = null;
  /** Lines skipped inside a fence with no closer that follow a blank line (`lostInFence`: said when something else is read) or read as a sentence (`proseInFence`: always said). */
  let blankInFence = false;
  let lostInFence = false;
  let proseInFence = false;
  let above: Above = "blank";
  /** Inside a list item: the column its text starts at, else -1. */
  let listColumn = -1;
  let box = false;
  let inTable = false;
  /** Words were dropped from before a closer, or from after one that leaves the pairing of code in doubt. */
  let lostBefore = scan.head;
  let lostAfter = scan.tail;
  /** Lines up to here are the rest of a paragraph after a closer with an open backtick in it. */
  let skipUntil = 0;
  let unclosedSeen = false;
  let fenceMention = false;
  const words = (s: string) => /\S/.test(s);
  /** A closer stands in the line, after `before`: everything said so far, and the words before it, were inside a block that was never opened. */
  const dropEverything = (before: string) => {
    if (!lostBefore && (words(before) || para.some(words) || out.some(words))) lostBefore = true;
    out.length = 0;
    para = [];
    paraChars = 0;
    paraTicks = 0;
    above = "blank";
    listColumn = -1;
  };
  /** Nothing before or after a mark that may be real in a place where code cannot be told from words is read. */
  const giveUp = () => {
    dropEverything("");
    lostAfter = true;
  };
  /** A line with marks in it: what is before the last real one goes, the others are mentions and go alone. */
  const settle = (l: string, i: number): string => {
    const at = lastRealMark(l);
    // A mark becomes a space, so the backticks around it still pair as they did.
    if (at < 0) return l.replaceAll(CLOSER_MARK, " ");
    dropEverything(l.slice(0, at));
    const rest = l.slice(at + 1).replaceAll(CLOSER_MARK, " ").trimStart();
    // An odd number of backtick runs in the paragraph: which side is code is unknown, and the rest of it is not read.
    const end = breakAt[i + 1]!;
    const whole = runsTo[end]! - runsTo[paraAt[i]!]!;
    const after = (rest.match(/`+/g)?.length ?? 0) + runsTo[end]! - runsTo[i + 1]!;
    if (whole % 2 === 0 && after % 2 === 0) return rest;
    skipUntil = end;
    if (words(rest) || end > i + 1) lostAfter = true;
    return "";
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

  for (let i = 0; i < n; i++) {
    const rawLine = lines[i]!;
    let line = rawLine;
    const marked = line.includes(CLOSER_MARK);
    if (fence) {
      if (fence.closer >= 0) {
        if (i < fence.closer) {
          // A mark in a fence is a mention only when the pairing is certain: the fence closes, no fence run starts between the mark and its end, and the mark is not shallower than the fence. Whether the message has an unclosed fence anywhere is known at the end.
          if (marked) {
            if (depth[i]! < fence.depth || fenceAt[fence.from + 1] !== fence.closer) {
              giveUp();
              break;
            }
            fenceMention = true;
          }
          continue;
        }
        // A closing line with marks after it closes the fence, and the marks are outside it.
        fence = null;
        if (marked) dropEverything("");
        continue;
      }
      // No closer: the quote or the list item holding the fence ended, and so did the fence.
      const blank = !rawLine.trim();
      if (blank || (depth[i]! >= fence.depth && (fence.listIndent <= 0 || leading(rawLine) >= fence.listIndent))) {
        if (marked) {
          giveUp();
          break;
        }
        if (blank) blankInFence = true;
        else {
          if (blankInFence) lostInFence = true;
          if (looksProse(rawLine)) proseInFence = true;
        }
        continue;
      }
      fence = null;
      blankInFence = lostInFence = proseInFence = false;
    }
    if (marked) {
      // A mark on a line that opens a fence: the pairing of what follows is not known.
      const o = FENCE_OPEN.exec(line);
      if (o && !(o[3]![0] === "`" && o[4]!.includes("`"))) {
        giveUp();
        break;
      }
      line = settle(line, i);
    }
    if (i < skipUntil && line.trim()) continue;
    if (inTable) {
      if (rawLine.trim() && rawLine.includes("|")) continue;
      inTable = false;
    }
    if (box) {
      // An insight box ends at its closing rule or at a blank line, and neither counts inside a fence in it.
      if (!rawLine.trim()) box = false;
      else if (INSIGHT_RULE.test(rawLine)) {
        box = false;
        continue;
      }
    }
    if (!line.trim()) {
      flush();
      above = "blank";
      continue;
    }
    if (!box && INSIGHT_HEADER.test(line)) {
      flush();
      box = true;
      above = "other";
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open && !(open[3]![0] === "`" && open[4]!.includes("`"))) {
      flush();
      const listed = open[1]!.trim() !== "";
      const ch = open[3]![0]!;
      const column = open[1]!.replace(/\t/g, "    ").length;
      const closer = findCloser(search, lines, depth, i + 1, ch, open[3]!.length, column, depth[i]!);
      if (closer < 0) unclosedSeen = true;
      fence = { ch, len: open[3]!.length, depth: depth[i]!, listIndent: listed ? column : 0, column, closer, from: i };
      above = "other";
      continue;
    }
    // A fence that opens after words on its line, with its closer ahead: the words are said, the code is not.
    const after = FENCE_AFTER_WORDS.exec(line);
    if (after && !after[1]!.includes("```")) {
      const column = leading(line.replace(/\t/g, "    "));
      const closer = findCloser(search, lines, depth, i + 1, "`", after[2]!.length, column, depth[i]!);
      if (closer >= 0) {
        const before = box ? "" : wordsBeforeFence(after[1]!);
        if (before) para.push(before);
        flush();
        fence = { ch: "`", len: after[2]!.length, depth: depth[i]!, listIndent: 0, column, closer, from: i };
        above = "other";
        continue;
      }
    }
    if (box) continue;
    // An indented code block: four spaces after a blank line (or another code line),
    // unless a list item's own continuation is what is indented.
    const indent = INDENTED.test(line) ? leading(line.replace(/\t/g, "    ")) : 0;
    // Under a heading or a list item it is code too: whether it continues the item's text is unclear, and unclear is not said.
    if (indent && !para.length && above !== "text" && (listColumn < 0 || indent >= listColumn + 4)) {
      above = "code";
      continue;
    }
    // A table: a row of cells and a rule of dashes under it, said as its columns. Its other rows go one by one, each with its marks looked at.
    if (line.includes("|") && i + 1 < n && TABLE_RULE.test(lines[i + 1]!) && lines[i + 1]!.includes("-")) {
      flush();
      const cols = tableCells(line).map(inlineText).filter(Boolean);
      out.push(cols.length ? `Table with columns ${joinWords(cols)}.` : "A table.");
      above = "other";
      inTable = true;
      i += 1;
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
  if (fenceMention && unclosedSeen) giveUp();
  if (lateCloser) dropEverything("");
  if (fence && proseInFence) lostAfter = true;
  // Whenever words were dropped, the voice says so, also when nothing else is left to read.
  if (out.length) {
    if (lostBefore) out.unshift(READ_ALOUD_START_NOTE);
    if (lostAfter || cut || (fence && lostInFence)) out.push(READ_ALOUD_CUT_NOTE);
  } else if (lostBefore) out.push(READ_ALOUD_START_NOTE);
  else if (lostAfter) out.push(READ_ALOUD_CUT_NOTE);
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
