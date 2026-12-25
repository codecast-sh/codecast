/**
 * How a `cast browser do` step differs from its tokens. The tokenizer splits a
 * step the way a shell splits typed prose, stripping quotes; a script, a CSS
 * selector and a search phrase each need something it takes away.
 */

/** The options `eval` takes beside its script, on either side of it. */
const EVAL_FLAG = "--(?:json|no-shot|no-capture|timeout\\s+\\d+)";

export interface EvalStep {
  /** The JavaScript as written, quotes intact, or null when the step names its
   *  script by flag (--file, -b, --stdin) or has none. */
  script: string | null;
  json: boolean;
  timeoutMs?: number;
}

/** An `eval` step read from its raw text, since a script is full of quotes. One
 *  the agent put wholly in one pair of quotes loses that pair, as every other
 *  step does. */
export function parseEvalStep(raw: string): EvalStep {
  let source = ` ${raw.trim().replace(/^eval(?=\s|$)/, "").trim()}`;
  let flags = "";
  const take = (at: RegExp) => {
    source = source.replace(at, (found) => {
      flags += ` ${found}`;
      return "";
    });
  };
  take(new RegExp(`^(?:\\s+${EVAL_FLAG}(?=\\s|$))+`));
  take(new RegExp(`(?:\\s+${EVAL_FLAG})+$`));
  source = source.trim();
  const timeout = /--timeout\s+(\d+)/.exec(flags)?.[1];
  const options = { json: flags.includes("--json"), ...(timeout ? { timeoutMs: Number(timeout) } : {}) };
  if (!source || /^(?:--file|-f|--base64|-b|--stdin)(?=\s|$)/.test(source)) return { script: null, ...options };
  const wrapped = /^(["'])((?:\\.|(?!\1)[^\\])*)\1$/s.exec(source);
  return { script: wrapped ? wrapped[2]!.replaceAll(`\\${wrapped[1]}`, wrapped[1]!) : source, ...options };
}

/** Verbs whose first positional argument is the element to act on. */
export const TARGETED = new Set(["click", "dblclick", "hover", "focus", "check", "uncheck", "select", "upload", "scrollintoview", "type", "fill", "drag", "download", "inspect", "highlight"]);
/** Verbs that take an element AND a value, so one positional means "the value". */
export const TARGET_PLUS_VALUE = new Set(["type", "fill", "select", "upload", "download"]);

/** `get` forms whose only argument is a selector; `get attr` also takes a name. */
const GET_BY_SELECTOR = new Set(["text", "html", "value", "count", "box", "styles"]);
/** Flags whose value is several words when written bare, by the verbs that take them. */
const PHRASE_FLAGS: Record<string, string[]> = {
  wait: ["--text", "--fn"],
  snapshot: ["-s", "--selector"],
  diff: ["-s", "--selector"],
  read: ["-s", "--selector"],
  text: ["-s", "--selector"],
};

/** Where a step's one selector (or phrase) starts, or -1 when it has none, or
 *  has something after it that no mark sets apart: `drag` takes two elements,
 *  `fill` a value, `get attr` a name. */
function targetStart(verb: string, args: string[]): number {
  const flagAt = args.findIndex((a) => PHRASE_FLAGS[verb]?.includes(a));
  if (flagAt >= 0) return flagAt + 1;
  if (verb === "is") return 1;
  if (verb === "get") return GET_BY_SELECTOR.has(args[0] ?? "") ? 1 : -1;
  const first = args[0] ?? "";
  if (verb === "wait" || verb === "text") return first.startsWith("-") || /^[a-z]+:\/\//i.test(first) ? -1 : 0;
  return TARGETED.has(verb) && !TARGET_PLUS_VALUE.has(verb) && verb !== "drag" ? 0 : -1;
}

/** A selector's combinators are spaces (`.menu a`, `[x], [y]`), and the engine
 *  reads one word and drops the rest without saying so. A step that takes one
 *  selector gets every word of it, up to the next flag. */
export function joinTarget(verb: string, args: string[]): string[] {
  const start = targetStart(verb, args);
  if (start < 0 || /^([#@]e\d+|--?[a-z].*)$/i.test(args[start] ?? "")) return args;
  const flagAt = args.findIndex((a, i) => i > start && /^--?[a-z]/i.test(a));
  const end = flagAt < 0 ? args.length : flagAt;
  return end > start + 1 ? [...args.slice(0, start), args.slice(start, end).join(" "), ...args.slice(end)] : args;
}

/** What a `find` step looks for. Its words are the query, so a flag among them
 *  is refused by name, as the standalone verb does. */
export function findQuery(args: string[]): string {
  const flag = args.find((a) => /^--[a-z][\w-]*(?:=|$)/.test(a));
  if (flag) throw new Error(`find takes no ${flag.split("=")[0]}: it matches the names a snapshot shows, and the words after it are the text to look for`);
  return args.join(" ");
}
