// What a `cast flow` command in a transcript names (docs/architecture/flows.md
// FL6): the flow it ran or showed, and the run it started. Read from the
// command's own words and the CLI's output (`run <id> · cast workflow runs`,
// or `--json`'s `"run_id"`). Pure.

import { castCommandsIn } from "@codecast/shared/contracts/castCommandLine";

export const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

export type FlowCommandTarget = { flow: string | null; runId: string | null; dryRun: boolean };

/** The commands that name one flow: the one they ran, showed or read. */
const NAMES_A_FLOW = new Set(["run", "show", "validate"]);

export function flowCommandTarget(subcommand: string, args: string, output: string, isError: boolean): FlowCommandTarget {
  // Words as the shell reads them: a quoted label ("Union fix flow") is one.
  const words = [...args.trim().matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
  const text = stripAnsi(output);
  // `show <live flow>` may name it by label or id: its block's first line names the flow's slug (`● on   Union fix flow  agentwatch`).
  const liveSlug = subcommand === "show" && !isError ? (text.match(/^[●○] (?:on |off) {2}.* {2}(\S+)$/m)?.[1] ?? null) : null;
  // The flag a value follows is skipped with it; `show @handle`, from an older CLI, named a role's flow: no graph to draw.
  const named = NAMES_A_FLOW.has(subcommand) ? (words.find((w, i) => w === "-" || (!w.startsWith("-") && !/^--(title|task|branch|pr|only|team|session|change|summary|hold|device)$/.test(words[i - 1] ?? "") && !/^ct-\d+$/.test(w))) ?? null) : null;
  // A graph on stdin (`-`) is a flow this session defined: the CLI prints where it keeps it, by name. A file reads as its name.
  const written = named === "-" ? text.match(/session-flows\/([a-z0-9-]+)\//)?.[1] ?? null : null;
  const flow = liveSlug ?? written ?? (named && named !== "-" && !/^(@|or-\d)/.test(named) ? named.replace(/^.*\//, "").replace(/\.cast$/, "") : null);
  const dryRun = words.includes("--dry-run");
  const runId = subcommand === "run" && !isError && !dryRun ? (text.match(/"run_id"\s*:\s*"([a-z0-9]+)"/)?.[1] ?? text.match(/\brun ([a-z0-9]{20,})\b/)?.[1] ?? null) : null;
  return { flow, runId, dryRun };
}

/** What a dry run may print above its plan (cli's flowCommand.ts), and the exit code an agent's shell puts first. Any other line there is another command's. */
const ABOVE_A_PLAN = /^(?:\s|Exit code \d+$|Running .+, the workspace's default flow$|No team shares this directory: )/;

/**
 * Whether the first plan in the output is the first command's. A refused dry run prints why and no plan, so when a call
 * held more dry runs than plans, the first plan is the first command's only if nothing but its own notices and the
 * call's echoed labels stand above it.
 */
function firstPlanIsFirst(text: string, rawCommand: string): boolean {
  const commands = castCommandsIn(rawCommand);
  const dry = commands.filter((c) => /^cast\s+flow\s+run\s/.test(c) && /\s--dry-run(?:\s|$)/.test(c));
  if (commands[0] !== dry[0]) return false;
  const plans = [...text.matchAll(/^on .+, bound to /gm)];
  if (!plans.length || plans.length >= dry.length) return true;
  // With its errors thrown away, a refusal leaves no trace to read.
  if (/(?:2|&)>\s*[^&\s]/.test(rawCommand)) return false;
  // The line just above `on …` is the plan's own first line.
  return text.slice(0, plans[0].index).split("\n").slice(0, -2).every((l) => !l.trim() || ABOVE_A_PLAN.test(l) || rawCommand.includes(l.trim()));
}

/**
 * The first dry run of a call in one line: what it would have run on, where, and that nothing started ("branch fix-sum ·
 * Worker 2 · nothing started"), read from what cli's flowDryRun.ts prints. One shell command can hold several and the
 * card draws the first, so a plan that may be a later one's gives only "nothing started", true of them all. Null when
 * the output says none of it.
 */
export function dryRunLine(output: string, rawCommand: string): string | null {
  const text = stripAnsi(output);
  const end = text.match(/^Nothing started \(--dry-run\)\.?$/m);
  const first = !firstPlanIsFirst(text, rawCommand) ? "" : end ? text.slice(0, end.index) : text;
  const on = first.match(/^on (.+), bound to /m)?.[1];
  const where = first.match(/^runs on (?:(this machine)$|(.+) \([^()]*\), in its checkout)/m);
  return [on, where?.[1] ?? where?.[2], end ? "nothing started" : null].filter(Boolean).join(" · ") || null;
}

/** The repository a `cast flow pipeline` printed: `"repository": "owner/repo"` with --json, else its first line, "Pipeline of owner/repo". */
export function pipelineCommandRepo(output: string, isError: boolean): string | null {
  if (isError) return null;
  const text = stripAnsi(output);
  const repo = text.match(/"repository"\s*:\s*"([\w.-]+\/[\w.-]+)"/)?.[1] ?? text.match(/^Pipeline of ([\w.-]+\/[\w.-]+)/m)?.[1] ?? null;
  return repo?.toLowerCase() ?? null;
}
