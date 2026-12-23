/**
 * How a `cast browser do` step differs from its tokens. The tokenizer splits a
 * step the way a shell splits typed prose, stripping quotes; a script, a CSS
 * selector and a search phrase each need something it takes away.
 */

/** `--json` around a script, and the auto shot opt-outs, which mean nothing to one. */
const EVAL_FLAG = "--(?:json|no-shot|no-capture)";

/** The JavaScript of an `eval` step as written, quotes intact, or null when the
 *  step names its script by flag (--file, -b, --stdin). A script the agent put
 *  wholly in one pair of quotes loses that pair, as every other step does. */
export function inlineEvalScript(raw: string): string | null {
  const source = raw
    .trim()
    .replace(/^eval(?=\s|$)/, "")
    .replace(new RegExp(`^(?:\\s+${EVAL_FLAG}(?=\\s|$))+`), "")
    .replace(new RegExp(`(?:\\s+${EVAL_FLAG})+$`), "")
    .trim();
  if (!source || /^(?:--file|-f|--base64|-b|--stdin)(?=\s|$)/.test(source)) return null;
  const wrapped = /^(["'])((?:\\.|(?!\1)[^\\])*)\1$/s.exec(source);
  return wrapped ? wrapped[2]!.replaceAll(`\\${wrapped[1]}`, wrapped[1]!) : source;
}

/** Verbs whose only positional argument is the element they act on. */
const ONE_TARGET = new Set(["click", "dblclick", "hover", "focus"]);

/** A selector's combinators are spaces (`.menu a`, `[x], [y] >> nth=0`), so a
 *  one-target verb takes every word up to its first flag as that one target. */
export function joinTarget(verb: string, args: string[]): string[] {
  if (!ONE_TARGET.has(verb) || /^[#@]e\d+$/i.test(args[0] ?? "")) return args;
  const flagAt = args.findIndex((a) => a.startsWith("--"));
  const end = flagAt < 0 ? args.length : flagAt;
  return end > 1 ? [args.slice(0, end).join(" "), ...args.slice(end)] : args;
}

/** What a `find` step looks for. Its words are the query, so a flag among them
 *  is refused by name, as the standalone verb does. */
export function findQuery(args: string[]): string {
  const flag = args.find((a) => /^--[a-z][\w-]*(?:=|$)/.test(a));
  if (flag) throw new Error(`find takes no ${flag.split("=")[0]}: it matches the names a snapshot shows, and the words after it are the text to look for`);
  return args.join(" ");
}
