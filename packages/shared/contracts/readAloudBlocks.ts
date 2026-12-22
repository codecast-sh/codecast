// The blocks a machine writes inside an agent's reply, for Read aloud: the
// agent's thinking, its tool calls and their output, harness reminders, and
// preformatted output. None of it is said or sent to the voice. One function
// removes them from the WHOLE message (before it is cut to length, so a block
// that closes past the cut cannot leak its contents), in time linear in the
// message.
//
// The invariant: nothing between a machine tag's opening and its end is ever
// in the output, wherever the tag sits (prose, a code fence, a quote, a list, an
// inline code span). When unsure, more is dropped: losing words of a reply is
// fine, reading out tool output is not. So this step knows nothing of code
// fences. It never has to agree with the later steps about where one starts.
//
// - a block runs from its opening tag to its matching closing tag; a block of
//   the same name inside it counts, so the outer closer ends it (so a nested
//   <pre> does);
// - a tag ends at the first `>` outside quotes, so `<` and `>` in a quoted
//   attribute are fine. A tag cut off before its end (or with a `<` inside it
//   outside quotes), or an opening tag with no closer, takes everything after
//   it. So does a comment that never closes. `<name/>` closes itself, but a `/`
//   after an unquoted value (`<tool_result path=/etc/>`) is part of the value;
// - a closing tag right after a quote, a backtick or a backslash sits inside
//   the block's own JSON or text, and so does an escaped closer in a plain
//   block (or the reverse): then it is unclear where the block ends and the
//   rest of the message is the block's;
// - a CLOSING machine tag with no block open (a model that leaves out its
//   opening `<think>`, a block ended early by a closer inside it, a closer a
//   parser left behind) means what is before it was inside a block: everything
//   in the output so far is dropped and the message goes on after the closer.
//   A reply that mentions `</thinking>` loses the words before it;
// - a tag is a tag in capitals, split over lines, or HTML-escaped (`&lt;`,
//   `&#60;`). An escaped opener is closed only by an escaped closer and a
//   plain one only by a plain closer, so text inside a block cannot end it;
// - a tag is a tag only when its name is followed by a space, `/` or `>`:
//   <tool-support@example.com> is an address;
// - a name is matched by family (machineName) with its words joined, so
//   `toolResult`, `tool-result` and `TOOL_RESULT` are one name;
// - markers that are not XML are blocks too: Mistral's `[THINK]`, `[TOOL_CALLS]`
//   and `[TOOL_RESULTS]`, gpt-oss's analysis and commentary channels
//   (`<|channel|>analysis` up to `<|end|>`, `<|call|>`, `<|return|>` or
//   `<|start|>`) and DeepSeek's tool call and output markers (up to their own
//   end marker, the bars of either width). A marker with no end takes the rest
//   and an end marker alone is a leftover closer. Known limit: the other
//   framing tokens of those formats (`<|start|>assistant`, `<|message|>`) are
//   not taken out and are read as the text they are;
// - there is NO exception for a reply that only mentions a tag in inline code
//   or a fence ("wrap it in `<thinking>`"). One was tried: a tag that is
//   exactly the content of a backtick span. It leaks: a real block that
//   follows a stray backtick and starts with a backtick ("x`<think>`secret
//   </think>") is indistinguishable from it, as is a block in double
//   backticks. A reply that writes a machine tag anywhere, in code or not,
//   loses the words from it to its closer, or the rest of the reply when the
//   tag has none, and the words before a closer with no opener.
//
// Ordinary HTML or JSX names that match a family by accident, and why that is
// fine: <tool-bar>, <function-component>, <think-tank>, <parameter>,
// <analysis>, <redacted>, <pre> and a bare <Tool> or <Function> component. A
// reply that writes one loses the words from it to its closer (or the rest of
// the reply). `Array<Tool>` and `Vec<Parameter>` are the same: a real block can
// follow a word with no space ("Okay<think>"), so they cannot be told apart.
// Whenever words are dropped from the start or the end of a reply the voice
// says so (scanMachineBlocks tells readAloud.ts). Ordinary prose and tags like
// <div>, <br>, <span> or Array<string> are left as they are.

/** What `scanMachineBlocks` found: the text left, and whether it dropped words from before a closer (`head`) or from a tag to the end of the message (`tail`). */
export type MachineScan = { text: string; head: boolean; tail: boolean };

/** Joined names (lower case, no `-`, `_`, `:` or `.`) of tags a harness or a model writes around text that is not prose. */
const EXACT = new Set([
  "think", "thinks", "thinking", "thought", "thoughts", "reason", "reasons", "reasoning", "scratchpad", "redacted", "redactedthinking", "analysis",
  "antthinking", "antthought", "chainofthought", "innerthought", "innerthoughts", "innermonologue",
  "tool", "tools", "toolcall", "toolcalls", "tooluse", "toolresult", "toolresults", "toolresponse", "toolresponses", "tooloutput", "tooloutputs", "toolinput", "toolcode",
  "function", "functions", "functioncall", "functioncalls", "functionresult", "functionresults", "functionresponse", "functionoutput", "invoke", "invokes", "parameter", "parameters",
  "persistedoutput", "bashoutput", "bashinput", "bashstdout", "bashstderr", "commandoutput", "commandname", "commandmessage", "commandargs", "codeoutput", "stdout", "stderr",
  "systemreminder", "taskreminder", "tasknotification", "localcommandstdout", "localcommandstderr", "localcommandcaveat", "pastedcontent", "mentioncontext", "pre",
]);
/** A first word that makes `word-more`, `word_more` and `word:more` a machine name (`tool_use_id`, `antml:invoke`, `function-calls`). */
const FAMILY = new Set(["tool", "tools", "function", "functions", "think", "thinking", "thought", "thoughts", "reason", "reasoning", "invoke", "parameter", "scratchpad", "redacted", "antml", "analysis"]);
/** Plain words that stay ordinary when something comes in front of them (`code:analysis`, `my_pre`). */
const NO_PREFIX = new Set(["pre", "stdout", "stderr", "analysis", "reason", "reasons", "thought", "thoughts", "parameter", "parameters"]);

/**
 * Whether a tag name is one of a machine's. By family and with the words
 * joined: `toolResult`, `tool-result`, `TOOL_RESULT` and `function_calls` are
 * names, with an optional prefix before a `:` or `_` (`antml:thinking`,
 * `mm:think`), as are `tool-anything`, `command-*`, `local-command-*` and
 * `bash-*`. `toolbar`, `tooltip`, `thinker`, `commander`, `output`, `details`
 * and `summary` are not.
 */
export function machineName(name: string): boolean {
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
    if (EXACT.has(joined) && (i === 0 || words[0]!.w === "antml" || !NO_PREFIX.has(joined))) return true;
    if (i <= 1 && rest.length > 1 && FAMILY.has(rest[0]!)) return true;
    if (i === 0 && rest.length > 1 && (rest[0] === "command" || rest[0] === "bash" || (rest[0] === "local" && rest[1] === "command" && rest.length > 2))) return true;
  }
  return false;
}

/** The exact (joined) names, for a test that checks them against the tags the transcript hides. */
export const MACHINE_BLOCK_NAMES: readonly string[] = [...EXACT];

/** Stand-ins for an HTML-escaped `<` and `>`: they take part in tags like the real ones and are put back as entities. */
const LT = "\u0001";
const GT = "\u0002";
const ESCAPE_ON = /&(?:amp;)?(?:lt|#0*60|#x0*3c)(?:;|(?!\w))/i;
const ESCAPES = /&(?:amp;)?(?:(lt|#0*60|#x0*3c)|(gt|#0*62|#x0*3e)|(quot|#0*34|#x0*22)|(apos|#0*39|#x0*27))(?:;|(?!\w))/gi;

/**
 * Where something starts that may be a block. `<` or an escaped one, then a
 * comment (`!--`), a tag (`/` and a name), or a bar of the special tokens
 * (`<|channel|>`, `<｜tool▁calls▁begin｜>`); or a bracket marker (`[THINK]`).
 */
const OPEN = /[<\u0001](?:(!--)|(\/?)([A-Za-z][\w:.-]*)|([|｜]))|\[(\/?)([A-Z][A-Z_]{1,20})\]/g;
/** What may follow a tag's name. */
const NAME_ENDS = /[\s>/\u0002]/;

/** The bracket markers, by name. */
const BRACKETS = new Set(["THINK", "THINKING", "REASONING", "SCRATCHPAD", "TOOL_CALLS", "TOOL_CALL", "TOOL_RESULTS", "TOOL_RESULT", "ARGS", "AVAILABLE_TOOLS"]);
/** A special token, from its first bar: its words. */
const SPECIAL = /([|｜])([^<>|｜\n]{1,60})[|｜]>/y;
const SPECIAL_ANY = /<[|｜]([^<>|｜\n]{1,60})[|｜]>/g;
const HARMONY_ENDS = /<[|｜]\s*(end|call|return|start)\s*[|｜]>/gi;
const HARMONY_CHANNEL = /^\s*(?:analysis|commentary)(?![A-Za-z])/i;
/** DeepSeek's `tool calls begin`, `tool outputs end`, with the words joined. */
const DEEPSEEK = /^(tool(?:calls?|outputs?|results?))(begin|end)$/;
const specialKey = (s: string): string => s.toLowerCase().replace(/[▁\s_-]+/g, "");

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

/** The same tags, opening and closing, by name. One regular expression per name. */
const tagPatterns = new Map<string, RegExp>();
function tagsNamed(name: string): RegExp {
  let re = tagPatterns.get(name);
  if (!re) {
    re = new RegExp(`[<\\u0001](/?)${name.replace(/[.*+?^${}()|[\]\\:-]/g, (c) => `\\${c}`)}(?=[\\s>/\\u0002]|$)`, "gi");
    tagPatterns.set(name, re);
  }
  return re;
}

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

/** Where the bracket block `[NAME]` that ends at `end` ends: after `[/NAME]`, or -1. A nested one of the same name counts. */
function bracketEnd(text: string, name: string, end: number): number {
  const re = new RegExp(`\\[(/?)${name}\\]`, "g");
  re.lastIndex = end;
  let depth = 1;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[1] !== "/") depth++;
    else if (/["'`\\]/.test(text[m.index - 1] ?? "")) return -1;
    else if (--depth === 0) return m.index + m[0].length;
  }
  return -1;
}

/** The index after the special token whose joined words are `want`, searching from `from`; -1 when none. */
function specialEnd(text: string, want: string, from: number): number {
  SPECIAL_ANY.lastIndex = from;
  for (let m = SPECIAL_ANY.exec(text); m; m = SPECIAL_ANY.exec(text)) if (specialKey(m[1]!) === want) return m.index + m[0].length;
  return -1;
}

/** Remove every machine-written block from `text`, and say whether words were dropped from before a closer or to the end. */
export function scanMachineBlocks(text: string): MachineScan {
  if (!/[<\u0001&[]/.test(text)) return { text, head: false, tail: false };
  const decoded = ESCAPE_ON.test(text);
  if (decoded) {
    // A control character in the message is no tag. Escaped brackets become stand-ins, put back as entities below.
    text = text.replace(/[\u0001\u0002]/g, "").replace(ESCAPES, (_, lt, gt, dq) => (lt ? LT : gt ? GT : dq ? '"' : "'"));
  }
  let out: string[] = [];
  let copied = 0;
  let head = false;
  let tail = false;
  const finish = (s: string): MachineScan => ({ text: decoded ? s.replaceAll(LT, "&lt;").replaceAll(GT, "&gt;") : s, head, tail });
  /** Everything from `at` on is gone: the rest of the message is the block's. */
  const takeRest = (at: number): MachineScan => {
    out.push(text.slice(copied, at), "\n");
    tail = true;
    return finish(out.join(""));
  };
  /** A closer with no block open: everything so far is gone, and the message goes on at `end`. */
  const dropBefore = (end: number) => {
    out = [];
    head = true;
    copied = OPEN.lastIndex = end;
  };
  /** The block from `at` to `resume` is gone; with no end (-1) the rest of the message is its, and the scan is over. */
  const cut = (at: number, resume: number): MachineScan | null => {
    if (resume < 0) return takeRest(at);
    out.push(text.slice(copied, at), "\n");
    copied = OPEN.lastIndex = resume;
    return null;
  };
  OPEN.lastIndex = 0;
  for (let o = OPEN.exec(text); o; o = OPEN.exec(text)) {
    const afterName = o.index + o[0].length;
    if (o[6]) {
      // A bracket marker: [THINK] ... [/THINK].
      if (!BRACKETS.has(o[6])) continue;
      if (o[5]) dropBefore(afterName);
      else {
        const done = cut(o.index, bracketEnd(text, o[6], afterName));
        if (done) return done;
      }
      continue;
    }
    if (o[4]) {
      // A special token: gpt-oss's channels, DeepSeek's tool markers.
      SPECIAL.lastIndex = o.index + 1;
      const sm = SPECIAL.exec(text);
      if (!sm) continue;
      const tokenEnd = SPECIAL.lastIndex;
      const key = specialKey(sm[2]!);
      const ds = DEEPSEEK.exec(key);
      if (key === "channel" && HARMONY_CHANNEL.test(text.slice(tokenEnd, tokenEnd + 40))) {
        HARMONY_ENDS.lastIndex = tokenEnd;
        const e = HARMONY_ENDS.exec(text);
        const done = cut(o.index, e ? (e[1]!.toLowerCase() === "start" ? e.index : e.index + e[0].length) : -1);
        if (done) return done;
      } else if (ds && ds[2] === "begin") {
        const done = cut(o.index, specialEnd(text, `${ds[1]}end`, tokenEnd));
        if (done) return done;
      } else if (ds) dropBefore(tokenEnd);
      else OPEN.lastIndex = tokenEnd;
      continue;
    }
    if (o[1]) {
      // A comment: to its end, or to the end of the message.
      const c = text.indexOf("-->", afterName);
      if (c < 0) return takeRest(o.index);
      out.push(text.slice(copied, o.index), "\n");
      copied = OPEN.lastIndex = c + 3;
      continue;
    }
    const name = o[3]!.toLowerCase();
    if (!machineName(name) || (afterName < text.length && !NAME_ENDS.test(text[afterName]!))) continue;
    const end = tagEnd(text, afterName);
    if (o[2]) {
      // A closing tag with no block open.
      if (end < 0) return { text: "", head: true, tail: true };
      dropBefore(end);
      continue;
    }
    const done = cut(o.index, end < 0 ? -1 : selfClosing(text, end, afterName) ? end : blockEnd(text, name, o.index, end));
    if (done) return done;
  }
  out.push(text.slice(copied));
  return finish(out.join(""));
}

/** Remove every machine-written block from `text`. */
export const stripMachineBlocks = (text: string): string => scanMachineBlocks(text).text;
