// What an engine verb prints, without what the page's payment and password
// fields hold: the text of an answer, and the pixels of a screenshot.

import * as fs from "node:fs";
import * as path from "node:path";
import { fmt } from "../colors.js";
import { hideChoice } from "./dropdownChoice.js";
import { runEngine } from "./engine.js";
import { openFieldReader, sessionFieldValues, warnUnmasked, withoutSecrets, withSessionFieldsMasked } from "./fieldValues.js";
import { captureFullPage, evalInPage, type PageCtx } from "./pageEval.js";
import { fieldValueHider, HIDDEN_VALUE, hideCookies, hideFieldValuesInOutput, hideInTitle, isJson, mapJsonStrings, NO_FIELDS, redactHarFile, redactNetworkOutput, sweepFieldValues, type FieldValues } from "./redaction.js";

/** Run a script in the page, as the agent reads the answer: a sensitive field's value in it is hidden. */
export async function evalForReading(script: string, c: PageCtx, timeoutMs?: number): ReturnType<typeof evalInPage> {
  const out = await evalInPage(script, c, timeoutMs);
  // A number, a boolean or nothing at all is an answer, not a field's text.
  if (!/["\w]{3}/.test(out.output) || /^(-?[\d.]+|true|false|null|undefined|\{\}|\[\])$/.test(out.output)) return out;
  const fields = await sessionFieldValues(c);
  return { ...out, output: withoutSecrets(out.output, fields), ...(out.display === undefined ? {} : { display: withoutSecrets(out.display, fields) }) };
}

/** Where a command's arguments go on after these words, or -1 when it does not say them. The engine takes options anywhere, so options may stand before and between them, each with a value of its own. */
function after(args: string[], words: string[], at = 0): number {
  if (!words.length) return at;
  if (at >= args.length) return -1;
  const said = args[at] === words[0] ? after(args, words.slice(1), at + 1) : -1;
  return said >= 0 || !(args[at].startsWith("-") || args[at - 1]?.startsWith("-")) ? said : after(args, words, at + 1);
}

/** Verbs whose output never carries page text. Every other one is swept, whether cast names it or `raw` passes it on, the ones no table here has met included. */
const PRINTS_NO_PAGE = new Set(["close", "click", "press", "scroll", "hover", "focus", "set", "screenshot", "pdf", "profiler", "trace", "record", "session", "install", "skills"]);
export const printsPage = (args: string[]) => !PRINTS_NO_PAGE.has(args[0] ?? "") &&
  !(args[0] === "wait" && !args.includes("--fn")) &&
  !(["har", "route", "unroute"].some((w) => after(args, ["network", w]) > 0) && !args.some((a) => /^requests?$/.test(a)));

/** A `batch` prints several answers in one; the snapshots among them are read as snapshots. */
export function withoutBatchValues(stdout: string, fields: FieldValues): string {
  // Strict: a step may have read a page a later one left, whose values nothing here knows.
  const tree = (t: string) => (/^[+-]?\s*- [a-z]+\b.*\[(?:.*, )?ref=e\d+/im.test(t) ? hideFieldValuesInOutput(t, fields, { strict: true }) : t);
  const json = mapJsonStrings(stdout, tree);
  if (json !== null) return withoutSecrets(`${json}\n`, fields);
  // Each answer is its own, so one that is only a dropdown's choice is known for it.
  return sweepFieldValues(tree(stdout), fields).split(/(\n\s*\n|\n$)/).map((answer) => hideChoice(answer, fields)).join("");
}

/** The cookies and request headers among the answers of a batch, or of a command whose verb is not certain. A batch whose steps are not in its arguments may have asked for either. */
export function withoutListedSecrets(args: string[], stdout: string): string {
  // Requests first: what stands in for a cookie would read as the value of a token in an address.
  const said = args.some((a) => /\bnetwork\b/.test(a)) || /"\w*headers"/i.test(stdout) ? redactNetworkOutput(stdout, NO_FIELDS) : stdout;
  return isJson(said) || args.some((a) => /\bcookies\b/.test(a)) || !args.slice(1).some((a) => !a.startsWith("-")) ? hideCookies(said, true) : said;
}

/** A batch step as its words: a JSON array of them, or a line quoted as in a shell. */
function wordsOf(step: string): string[] {
  try {
    const words: unknown = JSON.parse(step);
    if (Array.isArray(words)) return words.map(String);
  } catch {}
  return [...step.matchAll(/"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
}

/** The HAR recordings a command ends, each with the path it asks for, if any: named, through `raw`, or as steps of a batch. Only the command's own words count, not a text or an address that has them. */
export function harStops(args: string[]): Array<string | undefined> {
  const batch = after(args, ["batch"]);
  if (batch > 0) return args.slice(batch).flatMap((step) => harStops(wordsOf(step)));
  const at = after(args, ["network", "har", "stop"]);
  if (at < 0) return [];
  // A word right after an option may be that option's value, so it is the path only when no other word is.
  const plain = (a: string, i: number) => i >= at && !a.startsWith("-");
  return [args.find((a, i) => plain(a, i) && !args[i - 1].startsWith("-")) ?? args.find(plain)];
}

/** Every `path` in the engine's JSON, or the one each "HAR saved to" line names. */
function reportedPaths(stdout: string): string[] {
  const paths: string[] = [];
  if (mapJsonStrings(stdout, (v, key) => (key === "path" && paths.push(v), v)) !== null) return paths;
  return [...stdout.matchAll(/HAR saved to (.+?)(?: \(\d+ requests?\))?[ \t]*$/gm)].map((m) => m[1]);
}

/**
 * The HARs the engine just wrote, rewritten with every credential replaced by
 * a placeholder before anyone reads them (redaction.ts). A path is the one
 * asked for or the one the engine reports. A recording whose file was not
 * found, or could not be read as a HAR, is said plainly each time, never
 * passed off as redacted.
 */
export function redactHarNote(args: string[], stdout: string): string {
  const stops = harStops(args);
  const asked = stops.filter((f): f is string => !!f).map((f) => path.resolve(f));
  const files = [...new Set([...asked, ...reportedPaths(stdout).map((f) => path.resolve(f))])];
  const read = files.map((file) => ({ file, n: fs.statSync(file, { throwIfNoEntry: false })?.isFile() ? redactHarFile(file, fs) : null }));
  const done = read.filter((d) => d.n !== null);
  const failed = read.filter((d) => d.n === null && (asked.includes(d.file) || /\.har$/i.test(d.file))).map((d) => d.file);
  const missing = new Set(asked).size + stops.filter((f) => !f).length - done.length - failed.length;
  const warn = (what: string) => `${fmt.warning("!")} could not redact ${what}; treat it as holding secrets\n`;
  return done.map(({ file, n }) => fmt.muted(`  redacted ${n} secret value${n === 1 ? "" : "s"} (auth, cookies, tokens, passwords, codes, card details) in ${file}`) + "\n").join("") +
    failed.map((file) => warn(`the HAR ${file}`)).join("") + (missing > 0 ? warn("a HAR whose file was not found") : "");
}

/** Whether a `raw` command may write a picture of the page: an image, or a PDF, whose text can be read back. A batch may take its steps from stdin, so any batch may. */
export const takesPicture = (args: string[]) => args.some((a) => /^(screenshot|pdf|batch)$/.test(a));

/** Run a `raw` command: its output without the page's sensitive field values, its picture with them as dots. */
export async function runRaw(call: string[], args: string[], c: PageCtx): Promise<ReturnType<typeof runEngine>> {
  const [verb = ""] = call;
  // After a leading option the first plain word may be that option's value, so it proves nothing about what prints.
  const sure = args[0] === verb;
  const run = async () => runEngine(args, c);
  const go = async () => {
    const res = await (takesPicture(args) ? maskedRun(c, run) : run());
    // On stderr, so --json stays JSON.
    // A batch may fail at one step after another wrote its file.
    return harStops(args).length && (res.status === 0 || args.includes("batch")) ? { ...res, stderr: res.stderr + redactHarNote(args, res.stdout) } : res;
  };
  if (call.includes("--help") || call.includes("-h") || (sure && !printsPage(call))) return go();
  // Read on both sides: a command may leave the page whose values it printed.
  const reader = await openFieldReader(c);
  try {
    await reader.read();
    const res = await go();
    const fields = await reader.read();
    return !sure || verb === "batch"
      ? { ...res, stdout: withoutBatchValues(withoutListedSecrets(args, ECHOES_INPUT.has(verb) ? withoutTypedText(res.stdout) : res.stdout), fields), stderr: sweepFieldValues(res.stderr, fields) }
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
  if (after(args, ["get", "value"]) > 0) {
    const hide = fieldValueHider(fields, { all });
    const json = args.includes("--json") ? mapJsonStrings(stdout, (v, key) => (key === "value" && hide(v) ? HIDDEN_VALUE : v)) : null;
    if (json !== null) return `${json}\n`;
    return hide(stdout) ? `${HIDDEN_VALUE}\n` : stdout;
  }
  if (ECHOES_INPUT.has(args[0] ?? "")) return sweepFieldValues(withoutTypedText(stdout), fields);
  if (args[0] === "tab" || args[0] === "open") return hideInTitle(sweepFieldValues(stdout, fields));
  if (args[0] === "cookies") return sweepFieldValues(hideCookies(stdout), fields);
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
      (args[0] === "screenshot" || args[0] === "pdf" || (args[0] === "diff" && args.includes("screenshot")) ? masked(() => runEngine(args, o)) : runEngine(args, o)),
    captureFullPage: (o: PageCtx) => masked(() => captureFullPage(o)),
  };
}
