/**
 * What a `cast check` run ends with: an exit code that separates "the code
 * has errors" from "the tool failed", and at most one `cast: hint:` line
 * naming the next action, picked from evidence in severity order. Codes are
 * infraExit.ts's; the idea and the severity-ordered hint are from
 * pandora/client/hints.py (MIT).
 *
 *   0    every project checked clean
 *   1    type errors (some may come with a tool failure elsewhere; the hint names it)
 *   2    the projects asked for could not be resolved, or this machine cannot hold a program's
 *        typecheck (no-room: it would not fit, or memory killed it mid-pass): no verdict, and the
 *        machine's, not the change's. A flow's Check station reads 2 so (line-profile.md LP4), and
 *        Local CI as a step it could not judge, without asking again: a retry would only rebuild
 *        the same program on the same short machine
 *   70   a watcher or bun check run died, or did not start, or bun is missing or too old: no verdict
 *   75   no verdict yet, retry: the queue stayed full, or the watcher's answer was stale
 *   124  the pass outlived the wait; it keeps running and the next ask picks it up
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { EXIT_BUSY, EXIT_INFRA, EXIT_WAIT_ELAPSED } from "./infraExit.js";
import { NO_NODE_PREFIX, installNodeWords } from "./checkHeap.js";

export type FailureKind = "no-room" | "heap" | "no-tsc" | "no-node" | "no-bun" | "died" | "stuck" | "infra" | "stale" | "wait-elapsed" | "busy" | "locked";
/** The pass an ask stopped waiting on, as the watcher's state read then: what a later stop must find unchanged. */
export type GivenUp = { pid: number; startedAt: number; passStartedAt?: number; askedAt?: number; at: number };
export type ShortHere = { needBytes: number; roomBytes: number; wholeBytes: number };
export type FailureDetail = { /** no-room: what the program needs, what this machine could give it now with every watcher stopped, and the most it ever could (shortHere). */ short?: ShortHere; /** wait-elapsed on a tsc watcher. */ gaveUp?: GivenUp; /** wait-elapsed before it was asked: the ask's time here ran out on others. */ unasked?: true; log?: string; command?: string; pid?: number; pgid?: number; lock?: string; /** busy: who held the watchers its queue waited on (liveWords). */ live?: string; /** no-room: the program is bigger than this whole machine. */ never?: boolean; /** no-base. */ noBase?: MissingBase; /** no-bun: the bun the tree pins, not one the machine should have. */ pinned?: true };

export class CheckFailure extends Error {
  constructor(message: string, readonly kind: FailureKind, readonly detail: FailureDetail = {}) {
    super(message);
  }
}

/** LP4's "this machine could not judge the change". */
const EXIT_MACHINE = 2;

const EXIT: Record<FailureKind, number> = {
  "no-room": EXIT_MACHINE,
  heap: EXIT_INFRA, "no-tsc": EXIT_INFRA, "no-node": EXIT_INFRA, "no-bun": EXIT_INFRA, died: EXIT_INFRA, stuck: EXIT_INFRA, infra: EXIT_INFRA,
  stale: EXIT_BUSY, busy: EXIT_BUSY, locked: EXIT_BUSY, "wait-elapsed": EXIT_WAIT_ELAPSED,
};

/** The line memoryDeath (repoNeed.ts) writes for a process killed by memory. */
export const isMemoryDeath = (line: string): boolean => /out-of-memory killer|most likely for memory/.test(line);

/** Why a watcher stopped, read from the last line it logged (the watcher ends its log with the reason). Killed by memory is the machine's: no-room. */
export function deathKind(lastLine: string | null): FailureKind {
  if (!lastLine) return "died";
  if (isMemoryDeath(lastLine)) return "no-room";
  if (/tsc ran out of memory on .* heap cap/.test(lastLine)) return "heap";
  if (/^tsc did not start: this tree has no TypeScript installed/.test(lastLine)) return "no-tsc";
  if (lastLine.startsWith(NO_NODE_PREFIX)) return "no-node";
  if (lastLine.startsWith("stopped to make room for another watcher")) return "busy";
  return "died";
}

// ---------------------------------------------------------------------------
// Phantom errors: a missing export or module that is there on disk
// ---------------------------------------------------------------------------

const MISSING_EXPORT = /^(.+?)\(\d+,\d+\): error TS(?:2305|2614|2724): (?:Module )?'"([^"]+)"' has no exported member (?:named )?'([^']+)'/;
const TS_EXT = [".ts", ".tsx", ".mts", ".cts", ".d.ts"];

/** The file a relative import names, as tsc would find it; null for a package import or nothing on disk. */
function resolveRelative(spec: string, fromFile: string): string | null {
  if (!spec.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  const stem = base.replace(/\.(m|c)?jsx?$/, "");
  const candidates = [base, ...TS_EXT.map((e) => stem + e), ...TS_EXT.map((e) => path.join(base, `index${e}`))];
  return candidates.find((f) => /\.(m|c)?tsx?$/.test(f) && fs.existsSync(f) && fs.statSync(f).isFile()) ?? null;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Comments blanked and string or template contents emptied, in one pass so neither is mistaken for the other. */
const LEXEMES = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g;
const code = (source: string): string => source.replace(LEXEMES, (m) => (m.startsWith("/") ? " " : '""'));

/**
 * The file declares `name` as a top-level export, read from its code with
 * comments and strings removed. A declaration inside braces (a namespace,
 * `declare module`) does not count, nor do re-exports (`export *`,
 * `export { x } from`), whose answer lives in another file.
 */
export function exportsName(source: string, name: string): boolean {
  const n = esc(name);
  const text = code(source).replace(/\bexport\s+(?:type\s+)?\{[^}]*\}\s*from\b/g, (m) => " ".repeat(m.length));
  const patterns = [
    new RegExp(`\\bexport\\s+(?:declare\\s+)?(?:async\\s+)?(?:abstract\\s+)?(?:function\\*?|const|let|var|class|interface|type|enum|namespace)\\s+${n}\\b`, "g"),
    new RegExp(`\\bexport\\s+(?:type\\s+)?\\{[^}]*?(?:^|[\\s,{]|\\bas\\s+)${n}\\s*(?:,|\\}|$)`, "gm"),
  ];
  const depthAt = (i: number) => {
    let d = 0;
    for (let k = 0; k < i; k++) d += text[k] === "{" ? 1 : text[k] === "}" ? -1 : 0;
    return d;
  };
  return patterns.some((re) => [...text.matchAll(re)].some((m) => depthAt(m.index!) === 0));
}

export type ModuleResolver = (spec: string, fromFile: string) => string | null;

export function phantomErrors(diagnostics: string, cwd: string, resolve: ModuleResolver = resolveRelative): { phantom: number; examples: string[] } {
  let phantom = 0;
  const examples: string[] = [];
  for (const line of diagnostics.split("\n")) {
    const exp = MISSING_EXPORT.exec(line);
    if (!exp) continue;
    const target = resolve(exp[2], path.resolve(cwd, exp[1]));
    if (!target) continue;
    let text: string;
    try {
      text = fs.readFileSync(target, "utf-8");
    } catch {
      continue;
    }
    if (!exportsName(text, exp[3])) continue;
    phantom++;
    if (examples.length < 2) examples.push(`${exp[3]} in ${path.relative(cwd, target)}`);
  }
  return { phantom, examples };
}

// ---------------------------------------------------------------------------
// The run's verdict
// ---------------------------------------------------------------------------

export type MissingBase = { base: string; dir: string };

/**
 * The package a project's tsconfig extends, when the pass could not find it.
 * TypeScript then checks with its default options, so every JSX tag and import
 * is an error: a worktree without desk-phone's packages printed 7,025 of them,
 * with the one line that names the cause near the end (Dec 25).
 */
export function missingBase(diagnostics: string, tsconfig: string): MissingBase | undefined {
  const base = /^[^\n]*\.json\(\d+,\d+\): error TS6053: File '([^'./][^']*)' not found/m.exec(diagnostics)?.[1];
  return base ? { base, dir: path.dirname(tsconfig) } : undefined;
}

export type ProjectOutcome =
  | { project: string; errors: number; phantom?: number; globalTsc?: boolean; /** missingBase: the package its tsconfig extends, not installed here, and where to install it. */ noBase?: MissingBase; /** The host that judged it; none when this machine did. */ machine?: string }
  | { project: string; failure: CheckFailure };

type HintKind = FailureKind | "phantom" | "no-base" | "global-tsc";

// no-room first: with no verdict anywhere, a machine that could not hold a program decides the exit, so a flow reads the run as the machine's.
const ORDER: Array<HintKind> = ["no-room", "heap", "no-tsc", "no-node", "no-bun", "died", "stuck", "infra", "stale", "phantom", "wait-elapsed", "busy", "locked", "no-base", "global-tsc"];

function hintFor(kind: HintKind, projects: string[], details: FailureDetail[], examples: string[]): string {
  const names = projects.join(" ");
  const detail = details[0] ?? {};
  // A log path or a heap command belongs to one project; with several named, the hint stays general.
  const one = projects.length === 1;
  switch (kind) {
    case "no-room":
      if (details.every((d) => d.never)) return `this machine can never check ${names}, so the change has no verdict here: check on a bigger machine with \`cast spawn --subagent\``;
      return `this machine could not check ${names}, so the change has no verdict here: free memory (\`cast check-status\` lists what each watcher holds) and run it again, or check on a bigger machine with \`cast spawn --subagent\``;
    case "heap":
      if (one && detail.command) return `raise tsc's heap and restart the watcher: \`${detail.command}\``;
      // Several at once: the largest cap any of them already asks for, so none is restarted with less than it had.
      return `raise tsc's heap and restart the watchers: \`NODE_OPTIONS=--max-old-space-size=${Math.max(12288, ...details.map((d) => Number(/max-old-space-size=(\d+)/.exec(d.command ?? "")?.[1]) || 0))} cast check --fresh ${names}\``;
    case "no-tsc":
      return `install this tree's dependencies (\`bun install\`, or the setup install in .codecast/workspace.toml), then run \`cast check ${names}\``;
    case "no-node":
      return `${installNodeWords()}, or put the folder holding node on the PATH codecast's daemon runs with, then run \`cast check ${names}\`: tsc runs on node, and this machine has none where a watcher looks`;
    case "no-bun":
      if (detail.pinned) return `check that this machine reaches registry.npmjs.org and that .codecast/check.toml's [bun] table is right, then run \`cast check ${names}\` again: cast fetches the bun this tree pins, whatever bun the machine has`;
      return `install bun 1.4.4 or newer (\`bun upgrade\`), or point CAST_CHECK_BUN at one, then run \`cast check ${names}\`: this tree sets checker = "bun" in .codecast/check.toml`;
    case "died":
      return `run \`cast check ${names}\` again to start a new watcher${one && detail.log ? `; if it dies again, read ${detail.log}` : ""}`;
    case "stuck":
    {
      // A process group (the watcher with its tsc) when ps named one, else the pid.
      const targets = details.map((d) => (d.pgid ? `-${d.pgid}` : d.pid)).filter(Boolean);
      return `stop the old watcher${targets.length === 1 ? "" : "s"} (\`kill -9 -- ${targets.join(" ")}\`), then run \`cast check --fresh ${names}\``;
    }
    case "locked":
      return `wait, then run \`cast check ${names}\` again${one && detail.lock ? `; if no other \`cast check\` is running, remove ${detail.lock}` : ""}`;
    case "infra":
      return `run \`cast check ${names}\` again; this was a tool failure, not a type error`;
    case "stale":
      return `the watcher was restarted from the files alone and its tsc still did not hear them change, so it cannot watch this tree (on Linux, compare the inotify watches in use with fs.inotify.max_user_watches); run \`cast check --fresh ${names}\` to try again`;
    case "phantom":
      return `run \`cast check --fresh ${names}\`: errors name what exists on disk (${examples.join(", ")}), left from a pass over a half-written tree`;
    case "wait-elapsed":
      return `run \`cast check ${names}\` again: the pass keeps running and the next ask picks it up`;
    case "busy":
      return `wait, then run \`cast check ${names}\` again; \`cast queue\` shows which watchers hold the room (do not use --fresh)`;
    case "no-base":
      return `install the packages first (\`cd ${detail.noBase!.dir} && bun install\`), then run \`cast check ${projects[0]}\`: its tsconfig extends ${detail.noBase!.base}, which is not installed here, so most of its errors are not the code's`;
    case "global-tsc":
      return `install this tree's dependencies, then run \`cast check --fresh ${names}\`: the tsc on PATH checked it`;
  }
}

/** Type errors that are a verdict: some do not name what exists on disk. The one test of it, for the exit and for what is done early on its account. */
export const hasRealErrors = (o: ProjectOutcome): boolean => "errors" in o && o.errors > (o.phantom ?? 0);

/**
 * Every project the run gave no verdict: a failure of any kind (no room, a dead watcher, a wait that ran out), or
 * errors that are all phantom. The one hint names only the worst kind, so this is what a caller asking again for
 * the rest reads (flow-check.sh, as the `cast: unjudged:` line).
 */
export function unjudgedOf(outcomes: ProjectOutcome[]): string[] {
  return outcomes.filter((o) => "failure" in o || (o.errors > 0 && !hasRealErrors(o))).map((o) => o.project);
}

/**
 * The exit code and the one hint for a run. Real type errors make it 1, since
 * that verdict holds whatever else failed. Otherwise the most severe failure
 * names the code. A project whose every error is phantom has no verdict, so it
 * exits as stale does.
 */
export function summarize(outcomes: ProjectOutcome[], phantomExamples: string[] = []): { exit: number; hint: string | null } {
  type Entry = { projects: string[]; details: FailureDetail[] };
  const byKind = new Map<(typeof ORDER)[number], Entry>();
  const add = (kind: (typeof ORDER)[number], project: string, detail: FailureDetail = {}) => {
    const e: Entry = byKind.get(kind) ?? { projects: [], details: [] };
    e.projects.push(project);
    e.details.push(detail);
    byKind.set(kind, e);
  };
  let realErrors = false;
  let noVerdictPhantom = false;
  for (const o of outcomes) {
    if ("failure" in o) {
      add(o.failure.kind, o.project, o.failure.detail);
      continue;
    }
    if (o.errors > 0 && o.phantom) add("phantom", o.project);
    if (hasRealErrors(o)) realErrors = true;
    else if (o.errors > 0) noVerdictPhantom = true;
    if (o.noBase) add("no-base", o.project, { noBase: o.noBase });
    if (o.globalTsc && o.errors > 0) add("global-tsc", o.project);
  }
  const top = ORDER.find((k) => byKind.has(k));
  const hint = top ? hintFor(top, byKind.get(top)!.projects, byKind.get(top)!.details, phantomExamples.slice(0, 2)) : null;
  if (realErrors) return { exit: 1, hint };
  const worst = ORDER.find((k) => (k === "phantom" ? noVerdictPhantom : k !== "global-tsc" && k !== "no-base" && byKind.has(k)));
  return { exit: !worst ? 0 : worst === "phantom" ? EXIT.stale : EXIT[worst as FailureKind], hint };
}
