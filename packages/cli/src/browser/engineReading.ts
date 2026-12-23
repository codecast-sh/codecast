// What an engine verb prints, without what the page's payment and password
// fields hold: the text of an answer, and the pixels of a screenshot.

import { hideChoice } from "./dropdownChoice.js";
import { runEngine } from "./engine.js";
import { openFieldReader, sessionFieldValues, warnUnmasked, withoutSecrets, withSessionFieldsMasked } from "./fieldValues.js";
import { captureFullPage, evalInPage, type PageCtx } from "./pageEval.js";
import { fieldValueHider, HIDDEN_VALUE, hideFieldValuesInOutput, hideInTitle, mapJsonStrings, redactNetworkOutput, sweepFieldValues, type FieldValues } from "./redaction.js";

/** Run a script in the page, as the agent reads the answer: a sensitive field's value in it is hidden. */
export async function evalForReading(script: string, c: PageCtx, timeoutMs?: number): ReturnType<typeof evalInPage> {
  const out = await evalInPage(script, c, timeoutMs);
  // A number, a boolean or nothing at all is an answer, not a field's text.
  if (!/["\w]{3}/.test(out.output) || /^(-?[\d.]+|true|false|null|undefined|\{\}|\[\])$/.test(out.output)) return out;
  const fields = await sessionFieldValues(c);
  return { ...out, output: withoutSecrets(out.output, fields), ...(out.display === undefined ? {} : { display: withoutSecrets(out.display, fields) }) };
}

/** Verbs whose output never carries page text. Every other one is swept, whether cast names it or `raw` passes it on, the ones no table here has met included. */
const PRINTS_NO_PAGE = new Set(["close", "click", "press", "scroll", "hover", "focus", "set", "screenshot", "pdf", "profiler", "trace", "record", "session", "install", "skills"]);
export const printsPage = (args: string[]) => !PRINTS_NO_PAGE.has(args[0] ?? "") &&
  !(args[0] === "wait" && !args.includes("--fn")) && !(args[0] === "network" && !/^requests?$/.test(args[1] ?? ""));

/** A `batch` prints several answers in one; the snapshots among them are read as snapshots. */
export function withoutBatchValues(stdout: string, fields: FieldValues): string {
  // Strict: a step may have read a page a later one left, whose values nothing here knows.
  const tree = (t: string) => (/^[+-]?\s*- [a-z]+\b.*\[(?:.*, )?ref=e\d+/im.test(t) ? hideFieldValuesInOutput(t, fields, { strict: true }) : t);
  const json = mapJsonStrings(stdout, tree);
  if (json !== null) return withoutSecrets(`${json}\n`, fields);
  // Each answer is its own, so one that is only a dropdown's choice is known for it.
  return sweepFieldValues(tree(stdout), fields).split(/(\n\s*\n|\n$)/).map((answer) => hideChoice(answer, fields)).join("");
}

/** Whether a `raw` command may write a picture of the page: an image, or a PDF, whose text can be read back. A batch may take its steps from stdin, so any batch may. */
export const takesPicture = (args: string[]) => args.some((a) => /^(screenshot|pdf|batch)$/.test(a));

/** Run a `raw` command: its output without the page's sensitive field values, its picture with them as dots. */
export async function runRaw(call: string[], args: string[], c: PageCtx): Promise<ReturnType<typeof runEngine>> {
  const [verb = ""] = call;
  // After a leading option the first plain word may be that option's value, so it proves nothing about what prints.
  const sure = args[0] === verb;
  const run = async () => runEngine(args, c);
  const go = () => (takesPicture(args) ? maskedRun(c, run) : run());
  if (call.includes("--help") || call.includes("-h") || (sure && !printsPage(call))) return go();
  // Read on both sides: a command may leave the page whose values it printed.
  const reader = await openFieldReader(c);
  try {
    await reader.read();
    const res = await go();
    const fields = await reader.read();
    return !sure || verb === "batch"
      ? { ...res, stdout: withoutBatchValues(ECHOES_INPUT.has(verb) ? withoutTypedText(res.stdout) : res.stdout, fields), stderr: sweepFieldValues(res.stderr, fields) }
      : runForReading(call, res, fields);
  } finally {
    reader.close();
  }
}

/** One verb's run as the agent reads it: what it printed and what it complained of, without the page's sensitive field values. */
function runForReading<R extends { stdout: string; stderr: string }>(args: string[], res: R, fields: FieldValues, all = false): R {
  return { ...res, stdout: withoutFieldValues(args, res.stdout, fields, all), stderr: sweepFieldValues(res.stderr, fields) };
}

/** The same for a verb cast names, whose fields are read once it printed something the page may be in. A snapshot was read with its own (settledSnapshot). */
export async function verbForReading<R extends { stdout: string; stderr: string }>(args: string[], res: R, c: PageCtx, all: boolean): Promise<R> {
  const said = (res.stdout + res.stderr).trim();
  if (args[0] === "snapshot" || !printsPage(args) || !said || said === "✓ Done") return res;
  return runForReading(args, res, await sessionFieldValues(c), all);
}

/** Cleans the lines of a list of tabs: this session's own tab knows its fields, and a card number in any title is known by its shape. */
export async function titlesForReading(c: PageCtx, hasTab: boolean): Promise<(line: string) => string> {
  if (!hasTab) return hideInTitle;
  const fields = await sessionFieldValues(c);
  return (line) => hideInTitle(sweepFieldValues(line, fields));
}

/**
 * An engine answer without the page's sensitive field values (redaction.ts).
 * A diff may show the page as it was, so only values the page openly holds
 * now stay in it. `get value` is one field's value and nothing else: hidden,
 * it still says the field is filled.
 */
export function withoutFieldValues(args: string[], stdout: string, fields: FieldValues, all = false): string {
  if (args[0] === "snapshot") return hideFieldValuesInOutput(stdout, fields, { all });
  if (args[0] === "diff") return hideFieldValuesInOutput(stdout, fields, { all, strict: true });
  if (args[0] === "get" && args[1] === "value") {
    const hide = fieldValueHider(fields, { all });
    const json = args.includes("--json") ? mapJsonStrings(stdout, (v, key) => (key === "value" && hide(v) ? HIDDEN_VALUE : v)) : null;
    if (json !== null) return `${json}\n`;
    return hide(stdout) ? `${HIDDEN_VALUE}\n` : stdout;
  }
  if (ECHOES_INPUT.has(args[0] ?? "")) return sweepFieldValues(withoutTypedText(stdout), fields);
  if (args[0] === "tab" || args[0] === "open") return hideInTitle(sweepFieldValues(stdout, fields));
  if (args[0] === "network") return redactNetworkOutput(stdout, fields);
  if (args[0] === "eval" || args[0] === "get" || args[0] === "wait") return withoutSecrets(stdout, fields);
  return sweepFieldValues(stdout, fields);
}

/** Verbs that put in what the agent gave them, and repeat it under --json. */
export const ECHOES_INPUT = new Set(["type", "fill", "select"]);

/** `type --json` repeats the text it typed, `select --json` the option it chose; the target and the outcome are the answer. */
export function withoutTypedText(stdout: string): string {
  if (!stdout.trim().startsWith("{")) return stdout;
  const json = mapJsonStrings(stdout, (v, key) => (key === "typed" || key === "text" || key === "value" || key === "selected" ? HIDDEN_VALUE : v));
  return json === null ? stdout : `${json}\n`;
}

const maskedRun = <T>(c: PageCtx, shoot: () => T | Promise<T>): Promise<T> => withSessionFieldsMasked(c, async (ok) => {
  if (!ok) warnUnmasked();
  return shoot();
});

/** The engine's and CDP's captures with sensitive fields drawn as dots. Masked at each picture, after anything that may lay the page out again. */
export function maskedShots(c: PageCtx) {
  const masked = <T>(shoot: () => T | Promise<T>) => maskedRun(c, shoot);
  return {
    runEngine: async (args: string[], o: Parameters<typeof runEngine>[1]) =>
      (args[0] === "screenshot" || args[0] === "pdf" || (args[0] === "diff" && args[1] === "screenshot") ? masked(() => runEngine(args, o)) : runEngine(args, o)),
    captureFullPage: (o: PageCtx) => masked(() => captureFullPage(o)),
  };
}
