// Read aloud: an agent's reply turned into words a voice can say.
//
// One function for the web and the phone (and the server, which builds the
// text it sends to the voice from the stored message, never from anything a
// client sends). It keeps prose and drops what a listener should not hear:
//
// - code fences (and an unterminated one to the end), tool-call blocks and
//   reminder tags, terminal colour, box drawing;
// - a table is said as its columns ("Table with columns A, B and C.");
// - a link reads as its text, a bare URL as its host or "link", an image as
//   its alt text;
// - markdown marks (headings, emphasis, lists, quotes, rules) go, while a
//   heading or a list item keeps a full stop so the voice pauses;
// - ids go: uuids, commit hashes, long mixed tokens. A path reads as its last
//   segment, inline code reads only when it is short.
//
// Only a message's own `content` is ever passed in: tool results and tool
// inputs live in other fields and never reach this function.

import { ANSI_RE } from "./plainText";

/** Characters per chunk handed to the voice (OpenAI's speech input cap is 4096). */
export const READ_ALOUD_CHUNK_CHARS = 1200;
/** Chunks per message. A longer reply is read up to here and no further. */
export const READ_ALOUD_MAX_CHUNKS = 6;
/** Inline code at most this long reads aloud, longer is dropped. */
const INLINE_CODE_MAX = 30;

// ── Block level ───────────────────────────────────────────────────────────

const FENCE_OPEN = /^\s{0,3}(`{3,}|~{3,})/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/;
const HORIZONTAL_RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const SETEXT_UNDERLINE = /^\s{0,3}=+\s*$/;
const LINK_DEFINITION = /^\s{0,3}\[[^\]]+\]:\s+\S+.*$/;
const LIST_ITEM = /^\s*(?:([-*+])|(\d{1,3})[.)])\s+(.*)$/;
const TASK_MARK = /^\[[ xX]\]\s+/;
/** Whole blocks a machine wrote around the prose: reminders, thinking, tool calls. */
const MACHINE_BLOCKS =
  /<(system-reminder|thinking|antml:[\w-]+|function_calls|function_results|tool_use|tool_result|command-[\w-]+|local-command-[\w-]+)(?:\s[^<>]*)?>[\s\S]*?<\/\1>/gi;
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

/** What one whitespace-separated word reads as: itself, its last path segment, or nothing for an id. */
function speakWord(core: string): string {
  if (!core) return core;
  if (UUID.test(core) || HEX_SHA.test(core)) return "";
  // A long run with a digit and a letter is an id, a token or a hash; a very long one is data whatever it holds.
  if (TOKENISH.test(core) && !core.includes("/") && core.length >= 20 && /\d/.test(core) && /[A-Za-z]/.test(core)) return "";
  if (TOKENISH.test(core) && core.length >= 48) return "";
  if (core.includes("/") && PATHISH.test(core)) {
    const parts = core.split("/").filter(Boolean);
    const slashes = core.split("/").length - 1;
    const last = parts[parts.length - 1] ?? "";
    // "and/or" and "client/server" stay words; a path has two slashes or a file name.
    if (parts.length >= 2 && (slashes >= 2 || /\.\w{1,8}$/.test(last))) return last;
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
    .replace(/\s+([,.;:!?])/g, "$1");
}

function urlSpoken(url: string): string {
  const trailing = /[.,;:!?)\]]+$/.exec(url)?.[0] ?? "";
  const bare = trailing ? url.slice(0, -trailing.length) : url;
  const m = /^(?:https?:\/\/)?(?:www\.)?([^/?#\s]+)([/?#].*)?$/i.exec(bare);
  const rest = m?.[2] ?? "";
  const host = m?.[1] ?? "";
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
  s = s.replace(/\b(?:https?:\/\/|www\.)[^\s<>"']+/gi, (u) => urlSpoken(u));
  s = s.replace(/(\*\*|__|~~)(\S|\S.*?\S)\1/g, "$2");
  s = s.replace(/\*(\S|\S[^*\n]*?\S)\*/g, "$1");
  s = s.replace(/(^|[^\w])_(\S|\S[^_\n]*?\S)_(?=[^\w]|$)/g, "$1$2");
  s = s.replace(/`+/g, "");
  s = s.replace(HTML_TAG, "");
  s = s.replace(/&(?:amp|lt|gt|quot|apos|nbsp|#39);/g, (e) => ENTITIES[e] ?? e);
  s = s.replace(EMOJI, "").replace(BOX_DRAWING, "");
  return speakWords(s).replace(/\s+/g, " ").trim();
}

// ── The function ──────────────────────────────────────────────────────────

/**
 * The words of an agent message, one paragraph, heading or list item per line.
 * Empty when nothing in it is prose (only code, only a table of ids).
 */
export function speakableText(raw: string | null | undefined): string {
  if (!raw) return "";
  const text = raw
    .replace(/\r\n?/g, "\n")
    .replace(ANSI_RE, "")
    .replace(MACHINE_BLOCKS, "\n")
    .replace(HTML_COMMENT, "")
    .replace(INSIGHT_BLOCK, "");
  const lines = text.split("\n");
  const out: string[] = [];
  let para: string[] = [];
  let fence: { ch: string; len: number } | null = null;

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
    if (fence) {
      const close = new RegExp(`^\\s{0,3}${fence.ch === "`" ? "`" : "~"}{${fence.len},}\\s*$`);
      if (close.test(line)) fence = null;
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open) {
      flush();
      fence = { ch: open[1]![0]!, len: open[1]!.length };
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    // A table: a row of cells and a rule of dashes under it. Said as its columns.
    if (line.includes("|") && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1]!) && lines[i + 1]!.includes("-")) {
      flush();
      const cols = tableCells(line).map(inlineText).filter(Boolean);
      out.push(cols.length ? `Table with columns ${joinWords(cols)}.` : "A table.");
      i += 1;
      while (i + 1 < lines.length && lines[i + 1]!.trim() && lines[i + 1]!.includes("|")) i += 1;
      continue;
    }
    if (HORIZONTAL_RULE.test(line) || SETEXT_UNDERLINE.test(line) || LINK_DEFINITION.test(line)) {
      flush();
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      unit(heading[1]!);
      continue;
    }
    const quoted = line.replace(/^(\s{0,3}>\s?)+/, "");
    const item = LIST_ITEM.exec(quoted);
    if (item) {
      const body = item[3]!.replace(TASK_MARK, "");
      unit(item[2] ? `${item[2]}. ${body}` : body);
      continue;
    }
    para.push(quoted.trim());
  }
  flush();
  return out.join("\n");
}

// ── Chunks ────────────────────────────────────────────────────────────────

/** A piece of text no longer than `max`, cut at a space when there is one. */
function hardSplit(piece: string, max: number): string[] {
  const parts: string[] = [];
  let rest = piece.trim();
  while (rest.length > max) {
    let cut = rest.lastIndexOf(" ", max);
    if (cut < max * 0.5) cut = max;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

const SENTENCE = /[^.!?。！？\n]+[.!?。！？]+["')\]]*\s*|[^.!?。！？\n]+$/g;

/**
 * The text cut into pieces a voice takes one at a time: whole sentences packed
 * up to `max` characters, never more than `maxChunks` of them. `truncated` is
 * true when the text ran past that cap.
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
  return { chunks: chunks.slice(0, maxChunks), truncated: chunks.length > maxChunks };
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
  /** The vendor failed or the audio did not come. */
  | "failed";

export type SpeakChunkResult =
  | { ok: true; chunk: number; chunks: number; truncated: boolean; mime: string; audio: ArrayBuffer }
  | { ok: false; reason: ReadAloudRefusal; error: string };
