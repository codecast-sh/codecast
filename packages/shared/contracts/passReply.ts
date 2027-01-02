// The reply an agent gives when a machine woke it (another session's message,
// a trigger, a worker's report) and it has nothing to tell the person. The
// guidance teaches it (snippets.ts MESSAGING_SNIPPET); the thread folds the
// whole turn into one gray line (web lib/passRuns), and the settle classifier
// reads past it. Both take the turn's bounds from passTurns.ts.

export const PASS_REPLY = "[pass]";

// A model sometimes sets the token as code or bold, or ends it with a period.
const PASS_REPLY_RE = /^[`*\s]*\[pass\][`*.\s]*$/i;

export function isPassReply(content: string | null | undefined): boolean {
  return !!content && content.length < 40 && PASS_REPLY_RE.test(content);
}

/** An assistant row that is a pass and nothing else. Beside a tool call or a picture the token is not the agent's last word: the row stays, without it. */
export function isPassRow(text: string | null | undefined, row: { tool_calls?: readonly unknown[] | null; images?: readonly unknown[] | null }): boolean {
  return isPassReply(text) && !row.tool_calls?.length && !row.images?.length;
}

/** A message that is the agent's own working note and nothing else: `[internal]` around the whole of it. Tags inside other words leave it a message to the person. */
export function isInternalNote(content: string | null | undefined): boolean {
  const body = (content ?? "").trim();
  if (!body.startsWith("[internal]") || !body.endsWith("[/internal]")) return false;
  const note = body.slice("[internal]".length, -"[/internal]".length).trim();
  return !!note && !/\[\/?internal\]/i.test(note);
}

/** A piece of an agent's message: its words, or a working note set among them. */
export type MessagePart = { note: boolean; text: string };

const OPEN_TAG = "[internal]";
// A fence's opening line, an inline code span within one paragraph, or a tag.
const NOTE_TOKEN_RE = /^[ \t>]*(`{3,}|~{3,})[^\n]*|(?<!`)(`+)(?!`)(?:(?!\n\s*\n)[\s\S])*?[^`]\2(?!`)|\[\/?internal\]/gm;
/** What may stand before a note that starts its line: a small indent, or list and quote marks. */
const LINE_START_RE = /^(?: {0,3}|[ \t]*(?:(?:>|[-*+]|\d+[.)])[ \t]+)+)$/;
const RUNS_IN_RE = /[\p{L}\p{N},;|(["'“‘[]\s*$/u;
const RUNS_ON_RE = /^\s*[\p{Ll},.;:!?|)\]"'”’–—]/u;

/** Where each pair of tags outside code stands, an outer pair in place of those inside it. */
function notePairs(text: string): { open: number; close: number }[] {
  const pairs: { open: number; close: number }[] = [];
  const opened: number[] = [];
  const re = new RegExp(NOTE_TOKEN_RE);
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[1]) {
      const closing = new RegExp(`^[ \\t>]*${m[1]}[\`~]*[ \\t]*$`, "gm");
      closing.lastIndex = re.lastIndex;
      // A fence left open runs to the end, or to the end of the note it is in.
      if (closing.exec(text)) re.lastIndex = closing.lastIndex;
      else if (!opened.length) break;
    } else if (m[0] === OPEN_TAG) opened.push(m.index);
    else if (!m[2] && opened.length) {
      const open = opened.pop()!;
      while (pairs.length && pairs[pairs.length - 1].open > open) pairs.pop();
      pairs.push({ open, close: m.index });
    }
  }
  return pairs;
}

/**
 * A message that holds a working note, in order: each note apart from the words
 * around it. Null when it holds none. A tag in code, named inside a sentence or
 * without its partner is the agent's own words and stays in them.
 */
export function notesAmongWords(content: string | null | undefined): MessagePart[] | null {
  const text = content ?? "";
  if (!text.includes(OPEN_TAG)) return null;
  const parts: MessagePart[] = [];
  const addWords = (words: string) => {
    if (words.trim()) parts.push({ note: false, text: words.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd() });
  };
  let from = 0;
  // The list or quote mark of a note's line, which the words after the note keep.
  let mark = "";
  for (const { open, close } of notePairs(text)) {
    const inside = text.slice(open + OPEN_TAG.length, close);
    const end = close + "[/internal]".length;
    const before = text.slice(Math.max(from, text.lastIndexOf("\n", open - 1) + 1), open);
    const after = /^[^\n]*/.exec(text.slice(end))![0];
    const startsLine = LINE_START_RE.test(before);
    const endsLine = !after.trim();
    // `[internal] and [/internal]` inside a sentence names the tags.
    const named = /^\s[\s\S]*\s$/.test(inside);
    const runsIn = !startsLine && RUNS_IN_RE.test(before);
    const runsOn = !endsLine && RUNS_ON_RE.test(after);
    const apart = named || !(startsLine || endsLine) ? !runsIn && !runsOn : !/\|\s*$/.test(before);
    if (!inside.trim() || !apart || (!endsLine && /^\s*[.,;:!?)]/.test(after))) continue;
    const ownMark = startsLine && before.trim() ? before : "";
    addWords(mark + text.slice(from, open - ownMark.length));
    parts.push({ note: true, text: inside.trim() });
    mark = endsLine ? "" : ownMark;
    from = end + (endsLine ? after.length : /^[ \t]*/.exec(after)![0].length);
  }
  if (!from) return null;
  addWords(mark + text.slice(from));
  return parts;
}

const NOTE_THEN_PASS_RE = /^([\s\S]*\[\/internal\])[`*\s]*\[pass\][`*.\s]*$/i;

/** The working note of a message that holds one and then passes: the turn is passed on, and the note is what the folded line opens to. */
export function noteBeforePass(content: string | null | undefined): string | null {
  const note = NOTE_THEN_PASS_RE.exec(content ?? "")?.[1].trim();
  return note && isInternalNote(note) ? note : null;
}

/** A message with no words for the person: a pass, a working note, or both. */
export function saysNothingToPerson(content: string | null | undefined): boolean {
  return isPassReply(content) || isInternalNote(content) || !!noteBeforePass(content);
}

/** Text still being written that can only be the start of a pass, so a live reply does not flash it. */
export function isPassReplyStart(content: string | null | undefined): boolean {
  const text = (content ?? "").trim().replace(/^[`*]+/, "").toLowerCase();
  return !!text && (PASS_REPLY.startsWith(text) || isPassReply(content));
}
