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
//   outside quotes), or an opening tag with no closer, takes everything after it. So does a comment that never closes;
// - a closing tag right after a quote, a backtick or a backslash sits inside
//   the block's own JSON or text, and so does an escaped closer in a plain
//   block (or the reverse): then it is unclear where the block ends and the
//   rest of the message is the block's;
// - a tag is a tag in capitals, split over lines, or HTML-escaped (`&lt;`,
//   `&#60;`). An escaped opener is closed only by an escaped closer and a
//   plain one only by a plain closer, so text inside a block cannot end it;
// - a name is matched by family (machineName), not from a list;
// - there is NO exception for a reply that only mentions a tag in inline code
//   or a fence ("wrap it in `<thinking>`"). One was tried: a tag that is
//   exactly the content of a backtick span. It leaks: a real block that
//   follows a stray backtick and starts with a backtick ("x`<think>`secret
//   </think>") is indistinguishable from it, as is a block in double
//   backticks. A reply that writes a machine tag anywhere, in code or not,
//   loses the words from it to its closer, or the rest of the reply when the
//   tag has none.
//
// Ordinary HTML or JSX names that match a family by accident, and why that is
// fine: <tool-bar>, <function-component>, <think-tank>, <parameter>,
// <analysis>, <redacted>, <pre> and a bare <Tool> or <Function> component. A
// reply that writes one loses the words from it to its closer (or the rest of
// the reply). Ordinary prose and tags like <div>, <br>, <span> or
// Array<string> are left as they are.

/** Tags a harness or a model writes around text that is not prose, by exact name. Families (machineName) cover more. */
export const MACHINE_BLOCK_NAMES: readonly string[] = [
  "system-reminder",
  "task-notification",
  "thinking",
  "think",
  "thought",
  "reasoning",
  "analysis",
  "scratchpad",
  "redacted_thinking",
  "tool_call",
  "tool_calls",
  "tool_use",
  "tool-use",
  "tool_result",
  "tool_results",
  "tool_response",
  "tool_output",
  "function_call",
  "function_calls",
  "function_results",
  "invoke",
  "parameter",
  "pre",
];

/** The words a machine name starts with, with a plural or "ing". */
const BASES = "(?:(?:tool|function|think|thought|reason|invoke|parameter)(?:s|ing)?|scratchpad|redacted|analysis|antml)";
/**
 * A tag name (lower case) of a machine block, by family: a base word, then
 * nothing or a `-`, `_` or `:` and more parts, with an optional `prefix:` or
 * `prefix_` in front (`antml:thinking`, `mm:think`, `redacted_thinking`,
 * `tool-result`, `function_response`). Plus the harness's own `system-reminder`,
 * `task-notification`, `command-*`, `local-command-*` and `bash-*`, and `pre`.
 */
const MACHINE = new RegExp(`^(?:[a-z][\\w-]*[:_])?${BASES}(?:[-_:][\\w:.-]*)?$|^(?:system[-_]reminder|task[-_]notification|(?:local-)?command-[\\w-]+|bash-[\\w-]+|pre)$`);
export const machineName = (name: string): boolean => MACHINE.test(name.toLowerCase());

/** Stand-ins for an HTML-escaped `<` and `>`: they take part in tags like the real ones and are put back as entities. */
const LT = "\u0001";
const GT = "\u0002";
const ESCAPE_ON = /&(?:amp;)?(?:lt|#0*60|#x0*3c)(?:;|(?!\w))/i;
const ESCAPES = /&(?:amp;)?(?:(lt|#0*60|#x0*3c)|(gt|#0*62|#x0*3e)|(quot|#0*34|#x0*22)|(apos|#0*39|#x0*27))(?:;|(?!\w))/gi;

/** An opening tag or a comment at a `<` (or an escaped one). Group 1: `!--`. Group 2: the name. */
const OPEN = /[<\u0001](?:(!--)|([A-Za-z][\w:.-]*))/g;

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
/** Whether a tag that ends at `end` closes itself: `<tag/>`. */
const selfClosing = (text: string, end: number): boolean => text[end - 2] === "/";

/** The same tags, opening and closing, by name. One regular expression per name. */
const tagPatterns = new Map<string, RegExp>();
function tagsNamed(name: string): RegExp {
  let re = tagPatterns.get(name);
  if (!re) {
    re = new RegExp(`[<\\u0001](/?)${name.replace(/[.*+?^${}()|[\]\\:-]/g, (c) => `\\${c}`)}(?![\\w:.-])`, "gi");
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
    const e = tagEnd(text, m.index + m[0].length);
    if (e < 0) return -1;
    re.lastIndex = e;
    if (m[1] !== "/") {
      if ((text[m.index] === LT) === escaped && !selfClosing(text, e)) depth++;
      continue;
    }
    // A closer inside the block's own JSON or text (right after a quote, a backtick or a backslash), or an escaped one in a plain block.
    if ((text[m.index] === LT) !== escaped || /["'`\\]/.test(text[m.index - 1] ?? "")) return -1;
    if (--depth === 0) return e;
  }
  return -1;
}

/** Remove every machine-written block from `text`. */
export function stripMachineBlocks(text: string): string {
  if (!/[<\u0001]|&/.test(text)) return text;
  const decoded = ESCAPE_ON.test(text);
  if (decoded) {
    // A control character in the message is no tag. Escaped brackets become stand-ins, put back as entities below.
    text = text.replace(/[\u0001\u0002]/g, "").replace(ESCAPES, (_, lt, gt, dq) => (lt ? LT : gt ? GT : dq ? '"' : "'"));
  }
  const out: string[] = [];
  let copied = 0;
  const finish = (s: string) => (decoded ? s.replaceAll(LT, "&lt;").replaceAll(GT, "&gt;") : s);
  /** Everything from `at` on is gone: the rest of the message is the block's. */
  const takeRest = (at: number) => {
    out.push(text.slice(copied, at), "\n");
    return finish(out.join(""));
  };
  OPEN.lastIndex = 0;
  for (let o = OPEN.exec(text); o; o = OPEN.exec(text)) {
    const afterName = o.index + o[0].length;
    if (o[1]) {
      // A comment: to its end, or to the end of the message.
      const c = text.indexOf("-->", afterName);
      if (c < 0) return takeRest(o.index);
      out.push(text.slice(copied, o.index), "\n");
      copied = OPEN.lastIndex = c + 3;
      continue;
    }
    const name = o[2]!.toLowerCase();
    if (!machineName(name)) continue;
    const end = tagEnd(text, afterName);
    if (end < 0) return takeRest(o.index);
    let resume = end;
    if (!selfClosing(text, end)) {
      resume = blockEnd(text, name, o.index, end);
      if (resume < 0) return takeRest(o.index);
    }
    out.push(text.slice(copied, o.index), "\n");
    copied = OPEN.lastIndex = resume;
  }
  out.push(text.slice(copied));
  return finish(out.join(""));
}
