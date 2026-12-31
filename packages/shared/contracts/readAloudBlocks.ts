// The blocks a machine writes inside an agent's reply, for Read aloud: its
// thinking, tool calls and their output, harness reminders, comments and
// preformatted output. None of it is said or sent to the voice. One pass
// removes them from the WHOLE message (before it is cut to length, so a block
// that closes past the cut cannot leak), in time linear in the message.
//
// The invariant: nothing between a machine tag's opening and its end is ever in
// the output, wherever the tag sits (prose, a fence, a quote, a list, inline
// code). When unsure, more is dropped. This pass knows nothing of fences or
// lines, so it never has to agree with the walk of readAloud.ts about where
// code starts.
//
// A CLOSING tag with no block open (a model that leaves out its `<think>`, a
// closer a parser left behind) means what is before it was inside a block. It
// leaves a CLOSER_MARK and drops nothing: the walk decides whether the mark is
// real or a mention in code (readAloud.ts), and only a real one drops what came
// before it.
//
// FORMATS COVERED. Any other marker is read as the text it is: the accepted limit.
//
// - XML-style tags whose name is a machine's (machineName): think, thinking,
//   thought, reasoning, scratchpad, tool_call, tool_result, function_calls,
//   invoke, parameter, antml:*, tool-*, command-*, bash-*, local-command-*,
//   system-reminder, persisted-output, user-prompt-submit-hook, new-diagnostics,
//   environment_context, oai-mem-citation, arg_key, arg_value, task_result, pre
//   and the like, in any case, with `-`, `_`, `:` or `.` between the words or
//   none, with a vendor prefix, and with `=` after the name (`<function=bash>`).
//   DeepSeek's `<｜DSML｜invoke>` (bars of either width) is a tag of the name
//   after the bars;
// - bar tokens (readAloudTokens.ts): `<|x|>`, `<|x>`, `<x|>`, either bar width,
//   plain or escaped, whose words include think, thought, reasoning, tool,
//   function, python or action, or that open an analysis or commentary channel
//   (gpt-oss, Gemma, DeepSeek, Kimi, Cohere, Phi, Granite, Llama). Each ends at
//   its own end marker, else takes the rest. An end marker with nothing open is
//   a leftover closer;
// - Kimi's `◁think▷`, Mistral's `[THINK]`, `[TOOL_CALLS]`, `[TOOL_RESULTS]` and
//   `[AVAILABLE_TOOLS]`, `[REASONING]` and `[SCRATCHPAD]` (only with both ends),
//   gpt-oss text with its markers stripped (`analysis...assistantfinal`),
//   Gemini's `<ctrl94>...<ctrl95>`, and Cursor's lines `[Thinking]`, `[Tool call]
//   Name` (with the indented lines after it) and `[Tool result]`;
// - HTML comments.
//
// Not covered: any other bar token or bracket marker (`<|im_start|>`, `[INST]`,
// a bare `[ARGS]`), a tag with a space after its `<` (`< think >`), and generic
// names such as <error>, <result>, <output>, <file> or <code>. `<tool-bar>`,
// `<parameter>`, `<analysis>` and `Array<Tool>` do match a family: a reply that
// writes one loses the words from it to its closer, or to the end, and says so.
//
// How a block is read:
//
// - it runs from its opening tag to its matching closing tag; a block of the
//   same name inside it counts;
// - a tag ends at the first `>` outside quotes. A tag cut off, or an opening
//   tag with no closer, takes everything after it. So does a comment that never
//   closes. `<name/>` closes itself;
// - a closing tag right after a quote, a backtick or a backslash sits inside the
//   block's own text, and so does an escaped closer in a plain block (or the
//   reverse): it is then unclear where the block ends, and the rest is the block's;
// - a tag is a tag in capitals, split over lines, HTML-escaped (`&lt;`, `&#60;`,
//   twice, a JSON escape) or with a zero-width character in it. `</ think>` is a
//   closer. A name is a tag only when followed by a space, `/`, `=`, `\` or `>`:
//   <tool-support@example.com> is an address;
// - a name is matched by family with its words joined (`toolResult`,
//   `tool-result`, `TOOL_RESULT`); one over 64 characters is taken for a
//   machine's: its opener takes the rest, its closer is a closer;
// - a tag mentioned in inline code or a fence is a tag too: an exception for
//   mentions was tried, and a real block that starts with a backtick cannot be
//   told from it.

import { GT, LT, readToken, tokenBlockEnd } from "./readAloudTokens";

/**
 * What a closing tag with no block open leaves in the text. It stands where the
 * closer was and nothing before it is dropped here: whether the closer is a
 * real one or sits in code (a fence, an inline span) is for the line walk of
 * readAloud.ts to say, because it knows where code is. A character a reply
 * cannot hold: it is removed from the input first, and never reaches the
 * spoken text.
 */
export const CLOSER_MARK = "\u0004";

/**
 * What `scanMachineBlocks` found: the text left (with a CLOSER_MARK where a
 * closer with no opener was), whether it dropped words from the start (`head`:
 * only the gpt-oss text with its markers stripped) and from a tag to the end of
 * the message (`tail`). `closed` is how many openers of a paired bracket block
 * went with the blocks that were cut: each was read as words until its closer came.
 */
export type MachineScan = { text: string; head: boolean; tail: boolean; closed: number };

/**
 * The index of the last CLOSER_MARK in `line` that is a real closer, or -1.
 * A mark is a mention only when it stands alone in its own inline code span of one
 * or two backticks (a run of three or more is a fence's, and the reasoning before
 * it cannot be told from code), and every check of that must agree: a run of
 * backticks that opens a span (an even number of runs before it in the paragraph:
 * `ticksBefore` is how many the lines above it hold, and the runs of the line pair
 * up from its start, each with the next of its length), then only marks and
 * spaces, then a run of the same length, and no word character glued to the
 * outside of either run (`x`</think>`y` is a closer between two spans, and a
 * stray backtick in "don`t" moves every pairing after it). Any other mark is
 * real. One linear pass over the line.
 */
/** A plural "s" right after a span (`</think>`s) is no word glued on. */
const PLURAL = /^s(?!\w)/;
export function lastRealMark(line: string, ticksBefore = 0): number {
  let last = -1;
  const n = line.length;
  const marks: number[] = [];
  for (let i = line.indexOf(CLOSER_MARK); i >= 0; i = line.indexOf(CLOSER_MARK, i + 1)) marks.push(i);
  if (!marks.length) return -1;
  // The runs of the line, and which of them open a span: a run pairs with the next one of its length, and the runs between are text.
  const runs: Array<[start: number, end: number]> = [];
  for (let k = 0; k < n; k++) {
    if (line[k] !== "`") continue;
    let e = k;
    while (e < n && line[e] === "`") e++;
    runs.push([k, e]);
    k = e;
  }
  const next: number[] = new Array(runs.length).fill(-1);
  const lastOfLength = new Map<number, number>();
  for (let k = runs.length - 1; k >= 0; k--) {
    const len = runs[k]![1] - runs[k]![0];
    next[k] = lastOfLength.get(len) ?? -1;
    lastOfLength.set(len, k);
  }
  const opens: boolean[] = new Array(runs.length).fill(false);
  for (let k = 0; k < runs.length; ) {
    if (next[k]! >= 0) {
      opens[k] = true;
      k = next[k]! + 1;
    } else k++;
  }
  let at = 0;
  let r = 0;
  for (const m of marks) {
    if (m < at) continue;
    // The group of marks and spaces around this mark, and the runs of backticks on both sides.
    let a = m;
    while (a > 0 && (line[a - 1] === " " || line[a - 1] === CLOSER_MARK)) a--;
    let b = m;
    while (b < n && (line[b] === " " || line[b] === CLOSER_MARK)) b++;
    // The run that ends at a, and the run that starts at b.
    while (r < runs.length && runs[r]![1] < a) r++;
    const left = r < runs.length && runs[r]![1] === a ? r : -1;
    const right = left >= 0 && runs[left + 1]?.[0] === b ? left + 1 : -1;
    const alone = left >= 0 && right >= 0 && runs[left]![1] - runs[left]![0] === runs[right]![1] - runs[right]![0];
    const glued = alone && (/\w/.test(line[runs[left]![0] - 1] ?? "") || /\w/.test(line[runs[right]![1]] ?? "") && !PLURAL.test(line.slice(runs[right]![1], runs[right]![1] + 2)));
    // The runs of the paragraph before the left one are even, and it opens a span: the runs of a line pair up from its start.
    if (!alone || runs[left]![1] - runs[left]![0] >= 3 || glued || (ticksBefore + left) % 2 !== 0 || !opens[left]) last = line.lastIndexOf(CLOSER_MARK, b - 1);
    at = b;
  }
  return last;
}

/** Joined names (lower case, no `-`, `_`, `:` or `.`) of tags a harness or a model writes around text that is not prose. */
const EXACT = new Set([
  "think", "thinks", "thinking", "thought", "thoughts", "reason", "reasons", "reasoning", "scratchpad", "redacted", "redactedthinking", "analysis", "reflection", "reflections",
  "antthinking", "antthought", "chainofthought", "innerthought", "innerthoughts", "innermonologue",
  "tool", "tools", "toolcall", "toolcalls", "tooluse", "toolresult", "toolresults", "toolresponse", "toolresponses", "tooloutput", "tooloutputs", "toolinput", "toolcode",
  "function", "functions", "functioncall", "functioncalls", "functionresult", "functionresults", "functionresponse", "functionoutput", "invoke", "invokes", "parameter", "parameters",
  "persistedoutput", "bashoutput", "bashinput", "bashstdout", "bashstderr", "commandoutput", "commandname", "commandmessage", "commandargs", "codeoutput", "stdout", "stderr",
  "systemreminder", "taskreminder", "tasknotification", "localcommandstdout", "localcommandstderr", "localcommandcaveat", "pastedcontent", "mentioncontext", "pre",
  "userpromptsubmithook", "newdiagnostics", "environmentcontext", "oaimemcitation", "citationentries", "argkey", "argvalue", "taskresult", "subagentnotification",
]);
/** A first word that makes `word-more`, `word_more` and `word:more` a machine name (`tool_use_id`, `antml:invoke`, `function-calls`). */
const FAMILY = new Set(["tool", "tools", "function", "functions", "think", "thinking", "thought", "thoughts", "reason", "reasoning", "invoke", "parameter", "scratchpad", "redacted", "antml", "analysis"]);
/** Plain words that stay ordinary when something comes in front of them (`code:analysis`, `my_pre`). */
const NO_PREFIX = new Set(["reflection", "reflections", "pre", "stdout", "stderr", "analysis", "reason", "reasons", "thought", "thoughts", "parameter", "parameters", "argkey", "argvalue", "taskresult", "citationentries", "newdiagnostics"]);
/** The longest tag name that can be a machine's. A longer one is some other name, and is not split into its words. */
const NAME_MAX = 64;

/**
 * Whether a tag name is one of a machine's. By family and with the words
 * joined: `toolResult`, `tool-result`, `TOOL_RESULT` and `function_calls` are
 * names, with an optional prefix before a `:` or `_` (`antml:thinking`,
 * `mm_thought`), as are `tool-anything`, `command-*`, `local-command-*` and
 * `bash-*`. `toolbar`, `tooltip`, `thinker`, `commander`, `output`, `details`
 * and `summary` are not.
 */
export function machineName(name: string): boolean {
  if (name.length > NAME_MAX) return false;
  const lower = name.toLowerCase();
  const words: Array<{ w: string; sep: string }> = [];
  let prev = 0;
  for (const m of lower.matchAll(/[^-_:.]+/g)) {
    words.push({ w: m[0], sep: lower.slice(prev, m.index) });
    prev = m.index + m[0].length;
  }
  for (let i = 0; i < words.length; i++) {
    // Something in front of a name counts only after a `:` or `_`.
    if (i > 0 && !/[:_]/.test(words[i]!.sep)) continue;
    const rest = words.slice(i).map((x) => x.w);
    const joined = rest.join("");
    if (EXACT.has(joined) && (i === 0 || words[0]!.w === "antml" || words[0]!.w === "mm" || !NO_PREFIX.has(joined))) return true;
    if (i <= 1 && rest.length > 1 && FAMILY.has(rest[0]!)) return true;
    if (i === 0 && rest.length > 1 && (rest[0] === "command" || rest[0] === "bash" || (rest[0] === "local" && rest[1] === "command" && rest.length > 2))) return true;
  }
  return false;
}

/** The exact (joined) names, for a test that checks them against the tags the transcript hides. */
export const MACHINE_BLOCK_NAMES: readonly string[] = [...EXACT];

/** Characters that take no room in a tag and are removed first. */
const INVISIBLE = /[\u200B-\u200F\u2060\uFEFF]/;
const INVISIBLE_ALL = /[\u200B-\u200F\u2060\uFEFF]/g;
const ESCAPE_ON = /&(?:amp;)*(?:lt|#0*60|#x0*3c)(?:;|(?!\w))|\\u003c|\\x3c/i;
const ESCAPES = /&(?:amp;)*(?:(lt|#0*60|#x0*3c)|(gt|#0*62|#x0*3e)|(quot|#0*34|#x0*22)|(apos|#0*39|#x0*27))(?:;|(?!\w))|\\(?:u003|x3)([ce])/gi;
/** Whether anything in the message could start a block (the rest is returned as it is). */
const QUICK = /[<\u0001\u0004&[◁\\\u200B-\u200F\u2060\uFEFF]|^\s*analysis[A-Za-z]/;
/** gpt-oss with its markers stripped: the analysis text, then `assistantfinal` and the answer. */
const STRIPPED_HARMONY = /^\s*analysis(?=[A-Za-z])/;

/**
 * Where something starts that may be a block: a Cursor transcript line
 * (`[Tool call] Shell`), `<` or an escaped one and then a comment (`!--`), a tag
 * (`/`, then a name, after the bars of DeepSeek's DSML if there are any) or a
 * bar of the special tokens (`<|channel|>`); a bracket marker (`[THINK]`); a
 * Kimi marker (`◁think▷`).
 */
const OPEN = /(?<![^\n])[ \t]*\[(Thinking|Tool result|Tool call)\](?:(?<!\[Tool call\])|(?=[ \t]*(?:[\w:-](?:[\w.:-]*[\w:-])?[ \t]+){0,3}(?:[\w:-](?:[\w.:-]*[\w:-])?)?[ \t]*(?:\n|$)))|[<\u0001](?:(!--)|(\/\s*)?(?:[|｜]{1,2}[A-Za-z_]{1,12}[|｜]{1,2})?([A-Za-z][\w:.-]*)|([|｜]))|\[(\/?)([A-Z][A-Z_]{1,20})\]|◁(\/?)([a-z_]{2,20})▷/g;
/** What may follow a tag's name. */
const NAME_ENDS = /[\s>/=\\\u0002]/;

/** The bracket markers, by name. */
const BRACKETS = new Set(["THINK", "THINKING", "TOOL_CALLS", "TOOL_CALL", "TOOL_RESULTS", "TOOL_RESULT", "AVAILABLE_TOOLS"]);
/** Brackets that are a block only with both ends: `[REASONING]` alone is prose. */
const PAIRED = new Set(["REASONING", "SCRATCHPAD"]);
const PAIRED_OPENERS = new RegExp(`\\[(?:${[...PAIRED].join("|")})\\]`, "g");

/**
 * The end (the index after `>`) of the tag whose name ends at `at`: the first
 * `>` outside quotes. -1 when there is none, and when a `<` comes first outside
 * quotes: that is a tag cut off, with another one starting inside it.
 */
function tagEnd(text: string, at: number): number {
  let quote = "";
  for (let i = at; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === ">" || c === GT) return i + 1;
    else if (c === "<" || c === LT) return -1;
  }
  return -1;
}
/** Whether a tag that ends at `end` closes itself: `<tag/>`, `<tag a="b"/>`, `<tag a />`. A `/` after an unquoted value belongs to the value. */
const selfClosing = (text: string, end: number, nameEnd: number): boolean => text[end - 2] === "/" && (end - 2 === nameEnd || /[\s"']/.test(text[end - 3] ?? ""));

/** Patterns kept by name, so a long message with many names makes one regular expression per name. Cleared when it grows past this. */
const PATTERNS_MAX = 200;
const patterns = new Map<string, RegExp>();
function pattern(key: string, make: () => RegExp): RegExp {
  let re = patterns.get(key);
  if (!re) {
    if (patterns.size >= PATTERNS_MAX) patterns.clear();
    re = make();
    patterns.set(key, re);
  }
  return re;
}
/** How many patterns are held now, for the test that holds the cap. */
export const machinePatternCount = (): number => patterns.size;
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\:-]/g, (c) => `\\${c}`);

/** The same tags, opening and closing, by name (after DSML bars, if there are any). */
const tagsNamed = (name: string): RegExp =>
  pattern(`t:${name}`, () => new RegExp(`[<\\u0001](/?)\\s*(?:[|｜]{1,2}[A-Za-z_]{1,12}[|｜]{1,2})?${escapeRe(name)}(?=[\\s>/=\\\\\\u0002]|$)`, "gi"));

/**
 * Where the block that opened at `open` (a tag of `name`, ending at `end`)
 * ends: the index after its closing tag, or -1 when none closes it. A closing
 * tag that is skipped (quoted, or of the other kind: escaped against plain)
 * makes it unclear where the block ends, and then it is -1 too: the rest of the
 * message is the block's. Taking the first clean closer after a skipped one
 * could end the block inside another block that crosses it.
 */
function blockEnd(text: string, name: string, open: number, end: number): number {
  const escaped = text[open] === LT;
  const re = tagsNamed(name);
  re.lastIndex = end;
  let depth = 1;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const nameEnd = m.index + m[0].length;
    const e = tagEnd(text, nameEnd);
    if (e < 0) return -1;
    re.lastIndex = e;
    if (m[1] !== "/") {
      if ((text[m.index] === LT) === escaped && !selfClosing(text, e, nameEnd)) depth++;
      continue;
    }
    // A closer inside the block's own JSON or text (right after a quote, a backtick or a backslash), or an escaped one in a plain block.
    if ((text[m.index] === LT) !== escaped || /["'`\\]/.test(text[m.index - 1] ?? "")) return -1;
    if (--depth === 0) return e;
  }
  return -1;
}

/** Where the marker block `left name right` that ends at `end` ends: after its closer (`[/NAME]`, `◁/name▷`), or -1. A nested one of the same name counts. */
function markEnd(text: string, left: string, name: string, right: string, end: number): number {
  const re = pattern(`m:${left}${name}${right}`, () => new RegExp(`${escapeRe(left)}(/?)${escapeRe(name)}${escapeRe(right)}`, "g"));
  re.lastIndex = end;
  let depth = 1;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[1] !== "/") depth++;
    else if (/["'`\\]/.test(text[m.index - 1] ?? "")) return -1;
    else if (--depth === 0) return m.index + m[0].length;
  }
  return -1;
}

/**
 * Where each `[NAME]` that has its `[/NAME]` ends, by the index after the
 * opener: what markEnd says for every opener at once, in one pass. An opener
 * that never closes is prose and the scan goes on, so asking markEnd for each
 * would read the rest of the message again every time. -1 means it is unclear
 * where the block ends (the rest of the message is its): a closer right after a
 * quote, a backtick or a backslash, for every opener still open, and an opener
 * that holds another one and is not closed itself.
 */
function pairedEnds(text: string, name: string): Map<number, number> {
  const ends = new Map<number, number>();
  const open: Array<{ after: number; seq: number }> = [];
  let seq = 0;
  let lastPop = -1;
  for (const m of text.matchAll(new RegExp(`\\[(/?)${name}\\]`, "g"))) {
    const after = m.index + m[0].length;
    seq++;
    if (m[1] !== "/") open.push({ after, seq });
    else if (/["'`\\]/.test(text[m.index - 1] ?? "")) {
      for (const o of open) ends.set(o.after, -1);
      open.length = 0;
    } else if (open.length) {
      ends.set(open.pop()!.after, after);
      lastPop = seq;
    }
  }
  // An opener still open that was there when another block closed holds it: unless its own closer came, it takes the rest.
  for (const o of open) if (o.seq < lastPop) ends.set(o.after, -1);
  return ends;
}

/** Remove every machine-written block from `text`, and say whether words were dropped from before a closer or to the end. */
export function scanMachineBlocks(text: string): MachineScan {
  if (!QUICK.test(text)) return { text, head: false, tail: false, closed: 0 };
  if (text.includes(CLOSER_MARK)) text = text.replaceAll(CLOSER_MARK, "");
  if (INVISIBLE.test(text)) text = text.replace(INVISIBLE_ALL, "");
  const decoded = ESCAPE_ON.test(text);
  if (decoded) {
    // A control character in the message is no tag. Escaped brackets become stand-ins, put back as entities below.
    text = text.replace(/[\u0001\u0002]/g, "").replace(ESCAPES, (_, lt, gt, dq, sq, jc) => (lt ? LT : gt ? GT : dq ? '"' : sq ? "'" : jc.toLowerCase() === "c" ? LT : GT));
  }
  const out: string[] = [];
  let copied = 0;
  let head = false;
  let tail = false;
  let closed = 0;
  /** A gpt-oss final message is open: the end token after it closes that, not a block. */
  let finalOpen = false;
  /** A block of the gpt-oss format, or its final message, has been seen. */
  let harmony = false;
  /** pairedEnds of each paired bracket the message holds. */
  const paired = new Map<string, Map<number, number>>();
  const finish = (s: string): MachineScan => ({ text: decoded ? s.replaceAll(LT, "&lt;").replaceAll(GT, "&gt;") : s, head, tail, closed });
  /** Everything from `at` on is gone: the rest of the message is the block's (`from`: where its own words start). */
  const takeRest = (at: number, from: number): MachineScan => {
    out.push(text.slice(copied, at), "\n");
    if (/\S/.test(text.slice(from))) tail = true;
    return finish(out.join(""));
  };
  /** A closer with no block open (it starts at `at`): a mark stands for it, the line walk drops what is before it, and the message goes on at `end`. */
  const dropBefore = (at: number, end: number) => {
    out.push(text.slice(copied, at), CLOSER_MARK);
    copied = OPEN.lastIndex = end;
  };
  /** The block from `at` to `resume` is gone; with no end (-1) the rest of the message is its (from `from` on), and the scan is over. */
  const cut = (at: number, resume: number, from: number): MachineScan | null => {
    if (resume < 0) return takeRest(at, from);
    out.push(text.slice(copied, at), "\n");
    copied = OPEN.lastIndex = resume;
    return null;
  };
  /** A bar token that starts at `at`. `none` is where the scan goes on when it is not one. */
  const token = (at: number, none: number): MachineScan | null => {
    const t = readToken(text, at);
    if (!t) {
      OPEN.lastIndex = none;
      return null;
    }
    OPEN.lastIndex = t.end;
    if (t.kind === "final") {
      // Words before the first final message, with no block of the format before them, were its analysis with the opener left out.
      if (!harmony && /\S/.test(text.slice(copied, at))) {
        out.push(text.slice(copied, at), CLOSER_MARK);
        copied = at;
      }
      harmony = true;
      finalOpen = true;
    } else if (t.kind === "open") {
      if (t.harmony) harmony = true;
      // A block that opens ends the final message that was open, or the end token inside the block is the one that closes it.
      finalOpen = false;
      return cut(at, tokenBlockEnd(text, t), t.end);
    } else if (t.kind === "close") {
      harmony = true;
      if (t.generic && finalOpen) finalOpen = false;
      else if (t.generic && !t.bare && !/\S/.test(text.slice(t.end))) {
        // An end of turn (`<|im_end|>`) that is the last thing in the message closes nothing: it is taken out alone. The bare ends of gpt-oss close a block that was left open.
        out.push(text.slice(copied, at));
        copied = t.end;
      } else dropBefore(at, t.end);
    }
    return null;
  };
  OPEN.lastIndex = 0;
  if (STRIPPED_HARMONY.test(text)) {
    // gpt-oss with its markers taken out: the analysis runs to `assistantfinal`, or to the end.
    const i = text.lastIndexOf("assistantfinal");
    if (i < 0) return { text: "", head: false, tail: true, closed: 0 };
    head = true;
    copied = OPEN.lastIndex = i + "assistantfinal".length;
  }
  for (let o = OPEN.exec(text); o; o = OPEN.exec(text)) {
    const afterName = o.index + o[0].length;
    if (o[1]) {
      // A Cursor transcript line. A tool call takes the indented and blank lines after it, the others the rest.
      if (o[1] !== "Tool call") return takeRest(o.index, afterName);
      let p = text.indexOf("\n", afterName);
      let resume = p < 0 ? text.length : p;
      while (p >= 0) {
        const s = p + 1;
        const nl = text.indexOf("\n", s);
        const e = nl < 0 ? text.length : nl;
        if (s < text.length && !/^[ \t]/.test(text[s]!) && /\S/.test(text.slice(s, e))) break;
        resume = e;
        p = nl;
      }
      // A marker inside the lines would open a block this cut skips over: unclear where it ends, so the rest is gone.
      if (/[<\u0001◁]|\[[A-Z]/.test(text.slice(afterName, resume))) return takeRest(o.index, afterName);
      const done = cut(o.index, resume, afterName);
      if (done) return done;
      continue;
    }
    if (o[7]) {
      // A bracket marker: [THINK] ... [/THINK].
      if (PAIRED.has(o[7])) {
        // A closer that no opener paired with is a leftover, as `</think>` is: what is before it was inside a block that was never opened.
        if (o[6]) {
          dropBefore(o.index, afterName);
          continue;
        }
        if (!paired.has(o[7])) paired.set(o[7], pairedEnds(text, o[7]));
        const e = paired.get(o[7])!.get(afterName);
        if (e !== undefined) {
          // Every opener the block holds goes with it, a nested one that was cut alone until now included.
          closed += (text.slice(o.index, e < 0 ? text.length : e).match(PAIRED_OPENERS) ?? []).length;
          const done = cut(o.index, e, afterName);
          if (done) return done;
        }
        continue;
      }
      if (!BRACKETS.has(o[7])) continue;
      if (o[6]) dropBefore(o.index, afterName);
      else {
        const done = cut(o.index, markEnd(text, "[", o[7], "]", afterName), afterName);
        if (done) return done;
      }
      continue;
    }
    if (o[9]) {
      // A Kimi marker: ◁think▷ ... ◁/think▷.
      if (!machineName(o[9])) continue;
      if (o[8]) dropBefore(o.index, afterName);
      else {
        const done = cut(o.index, markEnd(text, "◁", o[9], "▷", afterName), afterName);
        if (done) return done;
      }
      continue;
    }
    if (o[5]) {
      const done = token(o.index, afterName);
      if (done) return done;
      continue;
    }
    if (o[2]) {
      // A comment: to its end, or to the end of the message.
      const c = text.indexOf("-->", afterName);
      if (c < 0) return takeRest(o.index, afterName);
      out.push(text.slice(copied, o.index), "\n");
      copied = OPEN.lastIndex = c + 3;
      continue;
    }
    const name = o[4]!.toLowerCase();
    // A name too long to be a machine's is taken for one: it is dropped, never read. Its closer is a closer, its opener takes the rest.
    if (name.length > NAME_MAX && afterName < text.length && NAME_ENDS.test(text[afterName]!)) {
      if (o[3]) dropBefore(o.index, tagEnd(text, afterName) < 0 ? text.length : tagEnd(text, afterName));
      else return takeRest(o.index, afterName);
      continue;
    }
    if (name === "ctrl94" || name === "ctrl95") {
      // Gemini's thought markers: <ctrl94>thought ... <ctrl95>.
      if (name === "ctrl95") dropBefore(o.index, afterName + (text[afterName] === ">" ? 1 : 0));
      else {
        const e = text.indexOf("<ctrl95>", afterName);
        const done = cut(o.index, e < 0 ? -1 : e + 8, afterName);
        if (done) return done;
      }
      continue;
    }
    if (afterName < text.length && /[|｜]/.test(text[afterName]!)) {
      // `<tool_call|>`, `<channel|>`: a token with its bar after the name.
      const done = token(o.index, afterName);
      if (done) return done;
      continue;
    }
    if (!machineName(name) || (afterName < text.length && !NAME_ENDS.test(text[afterName]!))) continue;
    const end = tagEnd(text, afterName);
    if (o[3]) {
      // A closing tag with no block open.
      if (end < 0) {
        // A closer cut off by the end of the message: what is after it is gone with it, and with no fence or span left to close, the mark counts.
        out.push(text.slice(copied, o.index), CLOSER_MARK);
        if (/\S/.test(text.slice(afterName))) tail = true;
        return finish(out.join(""));
      }
      dropBefore(o.index, end);
      continue;
    }
    const done = cut(o.index, end < 0 ? -1 : selfClosing(text, end, afterName) ? end : blockEnd(text, name, o.index, end), end < 0 ? o.index : end);
    if (done) return done;
  }
  out.push(text.slice(copied));
  return finish(out.join(""));
}

/** Remove every machine-written block from `text`. */
export const stripMachineBlocks = (text: string): string => scanMachineBlocks(text).text;
