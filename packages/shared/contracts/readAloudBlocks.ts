// The blocks a machine writes inside an agent's reply, for Read aloud: the
// agent's thinking, its tool calls and their output, harness reminders, and
// preformatted output. None of it is said or sent to the voice. The one
// function removes them from the WHOLE message (before it is cut to length, so
// a block that closes past the cut cannot leak its contents), in time linear
// in the message.
//
// - a block runs from its opening tag to its matching closing tag; a block of
//   the same name inside it counts, so the outer closer ends it;
// - a closing tag that is quoted (right after a quote, a backtick or a
//   backslash: it sits inside the block's JSON or text) does not end it;
// - an opening tag that never closes, or a comment that never closes, takes
//   everything after it: where it is unclear what is code, less is said;
// - a tag is a tag in capitals, with attributes, split over lines, or with a
//   space before its end;
// - a reply that only MENTIONS a tag keeps its prose: a tag alone in an inline
//   code span ("wrap it in `<thinking>`") and anything inside a closed code
//   fence is left for the later steps (a fence is never said). Nothing else
//   is protected: a span that holds a whole block, a stray backtick, an
//   unclosed fence or a fence inside a block protect nothing.

/** Tags a harness or a model writes around text that is not prose. One list for the voice. */
export const MACHINE_BLOCK_NAMES: readonly string[] = [
  "system-reminder",
  "task-notification",
  "thinking",
  "think",
  "thought",
  "reasoning",
  "analysis",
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
];

/** Families of tags: the Anthropic tool-use markup and the CLI's own command echoes. */
const MACHINE_BLOCK_PREFIXES: readonly string[] = ["antml:", "local-command-", "command-", "bash-"];

const NAMES = [...MACHINE_BLOCK_NAMES].sort((a, b) => b.length - a.length).map((n) => n.replace(/[-:]/g, (c) => `\\${c}`));
const FAMILIES = MACHINE_BLOCK_PREFIXES.map((p) => `${p.replace(/[-:]/g, (c) => `\\${c}`)}[\\w-]+`);
/** `<name ...>` (group 1: the name) or the start of a comment. A name ends at a space, a slash or the bracket. */
const OPEN = new RegExp(`<(${[...FAMILIES, ...NAMES, "pre"].join("|")})(?=[\\s>/])(?:\\s[^<>]*)?>|<!--`, "gi");
/** A fence line: a run of three or more backticks or tildes, after quote marks and a list marker. */
const FENCE_LINE = /^[ \t>]*(?:(?:[-*+]|\d{1,3}[.)])[ \t]+)?(`{3,}|~{3,})/gm;
/** A tag alone in an inline code span: a mention of it. */
const BARE_TAG = /^\s*<\/?[\w:-]+(?:\s[^<>]*)?\/?>\s*$/;

/** The same tags, opening and closing, by name. One regular expression per name. */
const tagPatterns = new Map<string, RegExp>();
function tagsNamed(name: string): RegExp {
  let re = tagPatterns.get(name);
  if (!re) {
    re = new RegExp(`<(/?)${name.replace(/[.*+?^${}()|[\]\\:-]/g, (c) => `\\${c}`)}(?=[\\s>/])(?:\\s[^<>]*)?>`, "gi");
    tagPatterns.set(name, re);
  }
  return re;
}

type Span = { from: number; to: number; inner: string };

/** The backtick spans of one line: a run closes at the next run of the same length, as markdown does. Linear in the line. */
function codeSpans(line: string, base: number): Span[] {
  const runs: Array<{ at: number; len: number }> = [];
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== "`") continue;
    let j = i;
    while (line[j] === "`") j++;
    runs.push({ at: i, len: j - i });
    i = j - 1;
  }
  const next: number[] = new Array(runs.length).fill(-1);
  const last = new Map<number, number>();
  for (let k = runs.length - 1; k >= 0; k--) {
    next[k] = last.get(runs[k]!.len) ?? -1;
    last.set(runs[k]!.len, k);
  }
  const spans: Span[] = [];
  for (let k = 0; k < runs.length; ) {
    const n = next[k]!;
    if (n < 0) {
      k++;
      continue;
    }
    const a = runs[k]!;
    const b = runs[n]!;
    spans.push({ from: base + a.at, to: base + b.at + b.len, inner: line.slice(a.at + a.len, b.at) });
    k = n + 1;
  }
  return spans;
}

/** The span that holds `at`, if any. The spans are in order and do not overlap. */
function spanAt(spans: readonly Span[], at: number): Span | null {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const s = spans[mid]!;
    if (at < s.from) hi = mid - 1;
    else if (at >= s.to) lo = mid + 1;
    else return s;
  }
  return null;
}

/** Remove every machine-written block from `text`. */
export function stripMachineBlocks(text: string): string {
  if (!text.includes("<")) return text;
  const out: string[] = [];
  let copied = 0;
  let from = 0;
  // Where each kind of fence is known to have no closer ahead, so an unclosed one is searched for once.
  const noCloser = new Map<string, number>();
  /** The line the spans below belong to. A long line is looked at once, not once per tag on it. */
  let lineFrom = 0;
  let lineTo = 0;
  let spans: Span[] = [];
  OPEN.lastIndex = 0;
  FENCE_LINE.lastIndex = 0;

  /** The end of the fence that opens at `f`, or -1 when no closer follows. */
  const fenceEnd = (f: RegExpExecArray): number => {
    const ch = f[1]![0]!;
    const n = f[1]!.length;
    const failed = noCloser.get(ch);
    if (failed !== undefined && n >= failed) return -1;
    const eol = text.indexOf("\n", f.index + f[0].length);
    if (eol < 0) {
      noCloser.set(ch, Math.min(n, failed ?? n));
      return -1;
    }
    const closer = new RegExp(`^[ \\t>]*${ch === "`" ? "`" : "~"}{${n},}[ \\t]*$`, "gm");
    closer.lastIndex = eol + 1;
    const c = closer.exec(text);
    if (!c) {
      noCloser.set(ch, Math.min(n, failed ?? n));
      return -1;
    }
    return c.index + c[0].length;
  };

  /** The next fence line at or after `at`. The last answer is kept: a tag does not search the rest of the text again for a fence that is not there. */
  let found: { from: number; m: RegExpExecArray | null } | null = null;
  const fenceAfter = (at: number): RegExpExecArray | null => {
    if (found && at >= found.from && (found.m ? found.m.index >= at : true)) return found.m;
    FENCE_LINE.lastIndex = at;
    found = { from: at, m: FENCE_LINE.exec(text) };
    return found.m;
  };
  /** Fences are looked for from here on: never inside a block that was removed. */
  let fenceFrom = 0;
  for (;;) {
    OPEN.lastIndex = from;
    const o = OPEN.exec(text);
    if (!o) break;
    const end = o.index + o[0].length;
    // A closed code fence that holds this tag: it is code, left for the later steps.
    let heldBy = -1;
    for (;;) {
      const f = fenceAfter(fenceFrom);
      if (!f || f.index > o.index) break;
      const e = fenceEnd(f);
      if (e < 0) {
        fenceFrom = f.index + f[0].length;
        continue;
      }
      fenceFrom = e;
      if (e > o.index) heldBy = e;
    }
    if (heldBy >= 0) {
      from = heldBy;
      continue;
    }
    // A tag alone in an inline code span is a mention.
    if (o.index < lineFrom || o.index >= lineTo) {
      lineFrom = text.lastIndexOf("\n", o.index - 1) + 1;
      const eol = text.indexOf("\n", o.index);
      lineTo = eol < 0 ? text.length : eol;
      spans = codeSpans(text.slice(lineFrom, lineTo), lineFrom);
    }
    const span = spanAt(spans, o.index);
    if (span && span.inner.length <= 200 && BARE_TAG.test(span.inner)) {
      from = end;
      continue;
    }
    const name = (o[1] ?? "<!--").toLowerCase();
    let stop = -1;
    let resume = -1;
    if (name === "<!--") {
      const c = text.indexOf("-->", end);
      if (c >= 0) (stop = o.index), (resume = c + 3);
    } else if (name === "pre") {
      const re = tagsNamed("pre");
      re.lastIndex = end;
      for (let m = re.exec(text); m; m = re.exec(text)) {
        if (m[1] === "/") {
          (stop = o.index), (resume = m.index + m[0].length);
          break;
        }
      }
    } else if (/\/>$/.test(o[0])) {
      (stop = o.index), (resume = end);
    } else {
      const re = tagsNamed(name);
      re.lastIndex = end;
      let depth = 1;
      for (let m = re.exec(text); m; m = re.exec(text)) {
        if (m[1] === "/") {
          // Quoted: it sits inside the block's own JSON or text.
          if (/["'`\\]/.test(text[m.index - 1] ?? "")) continue;
          if (--depth === 0) {
            (stop = o.index), (resume = m.index + m[0].length);
            break;
          }
        } else if (!/\/>$/.test(m[0])) depth++;
      }
    }
    if (resume < 0) {
      // Never closes: it takes everything after it.
      out.push(text.slice(copied, o.index), "\n");
      return out.join("");
    }
    out.push(text.slice(copied, stop), "\n");
    copied = from = fenceFrom = resume;
  }
  out.push(text.slice(copied));
  return out.join("");
}
