// What a `cast flow` command in a transcript names (docs/architecture/flows.md
// FL6): the flow it ran or showed, and the run it started. Read from the
// command's own words and the CLI's output (`run <id> · cast workflow runs`,
// or `--json`'s `"run_id"`). Pure.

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

/**
 * A dry run in one line: what it would have run on, where, and that nothing started ("branch fix-sum · Worker 2 ·
 * nothing started"). Read from the first dry run in the output (cli's flowDryRun.ts), since one shell command can hold
 * several and the card draws the first. Null when the output says none of it.
 */
export function dryRunLine(output: string): string | null {
  const text = stripAnsi(output);
  const end = text.match(/^Nothing started \(--dry-run\)\.?$/m);
  const first = end ? text.slice(0, end.index) : text;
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
