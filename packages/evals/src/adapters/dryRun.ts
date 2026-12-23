import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { stripAnsi } from '@platform/cli-kit/render';

import type { WorldSeed } from '../fakes/cast/world';
import { FAKE_MODULE } from '../fakes/seed';
import { DRY_RUN_SCRIPT, homePaths } from '../paths';
import { evalsApiKey, postCall } from './apiCall';
import type { AgentOptions, AgentResult, CallResult, SurfaceRequest } from '../surface';

// Every model call an eval makes goes through packages/cli/scripts/
// prompt-dry-run.ts (pl-810): a private config dir, no hooks, a guard `cast`,
// and nothing reaching the founder's inbox. A call surface uses its --call
// mode; an agent surface runs a full turn against a served world. --dry
// returns canned output without spawning, so tests and wiring checks spend
// nothing.

const readJson = (path: string): any => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null);
const readText = (path: string): string => (existsSync(path) ? readFileSync(path, 'utf8') : '');

// CODECAST_EVALS_ACCOUNT names a saved profile whose setup token every run
// spends (prompt-dry-run.ts --account). The machine login's access token is
// copied at spawn and dies when another session refreshes it, so a long agent
// run on it can end mid-turn with "OAuth token revoked"; a setup token cannot.
async function harness(args: string[], cwd: string): Promise<number> {
  const account = process.env.CODECAST_EVALS_ACCOUNT;
  const proc = Bun.spawn(['bun', DRY_RUN_SCRIPT, ...args, ...(account ? ['--account', account] : [])], { cwd, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  writeFileSync(join(cwd, 'harness.log'), `${out}${err}`);
  return code;
}

let scratchGap: Promise<string | null> | undefined;
/**
 * Null when the harness gives each agent run private scratch on this machine
 * (prompt-dry-run.ts --isolation-check, ct-56832), else why not. Without it
 * two agent reps in flight share /tmp. Asked once per process.
 */
export function agentScratchGap(): Promise<string | null> {
  return (scratchGap ??= (async () => {
    const proc = Bun.spawn(['bun', DRY_RUN_SCRIPT, '--isolation-check'], { stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return code === 0 ? null : (out.trim().replace(/^not isolated: /, '') || err.trim() || `the isolation check exited ${code}`);
  })());
}

const usageOf = (out: any): CallResult['modelUsage'] => (out?.modelUsage ?? {}) as CallResult['modelUsage'];

/** Each turn's usage summed per model, so a run of several turns reports what all of them spent. */
function mergeUsage(all: CallResult['modelUsage'][]): CallResult['modelUsage'] {
  const merged: CallResult['modelUsage'] = {};
  for (const usage of all) {
    for (const [model, u] of Object.entries(usage)) {
      const m = (merged[model] ??= {});
      for (const k of ['outputTokens', 'inputTokens', 'costUSD'] as const) if (u?.[k] !== undefined) m[k] = (m[k] ?? 0) + Number(u[k]);
    }
  }
  return merged;
}

/** The API's words for an account with no credit left. Every later call on that account gets them too, so a check that meets them stops (replay.ts). */
export const OUT_OF_CREDIT = /credit balance is too low/i;

/**
 * Why a harness run never got the model's answer for a reason the prompt did
 * not cause, or undefined: no out.json at all, or an API error such as a
 * revoked login, a rate limit, an overloaded server or an account out of
 * credit. Any other 400, and a 413, is the request's own fault, so it stays a
 * graded failure. The API answers an empty credit balance with a 400 whose
 * only mark is its message.
 */
export function harnessFailure(out: any, exitCode: number): string | undefined {
  if (!out) return `the harness wrote no out.json (exit ${exitCode})`;
  if (out.terminal_reason !== 'api_error') return undefined;
  const outOfCredit = out.api_error_status === 400 && OUT_OF_CREDIT.test(String(out.result ?? ''));
  if (!outOfCredit && (out.api_error_status === 400 || out.api_error_status === 413)) return undefined;
  return `API error ${out.api_error_status ?? 'with no status'}: ${String(out.result ?? '').slice(0, 200)}`;
}

/** A run the model never answered, or one that left its world, says nothing about the prompt: the rep is a crash, not a 0 on every gate. */
export function assertAnswered(r: CallResult | AgentResult, label: string): void {
  if (r.harnessFailure) throw new Error(`${label} cannot grade the prompt: ${r.harnessFailure}; see ${'runSubdir' in r ? r.runSubdir : r.dir}`);
}

/** One single-call run: the request's prompt (and system) as files, the harness's --call mode, out.json read back. */
export async function runCall(req: SurfaceRequest, dir: string, opts: { dry: boolean }): Promise<CallResult> {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'prompt.md'), req.prompt);
  if (req.system) writeFileSync(join(dir, 'system.md'), req.system);
  if (req.output_schema) writeFileSync(join(dir, 'schema.json'), JSON.stringify(req.output_schema));
  writeFileSync(join(dir, 'request.json'), JSON.stringify(req, null, 1));
  const started = Date.now();
  if (opts.dry) {
    const outputTokens = Math.min(req.max_tokens, Math.ceil(req.prompt.length / 4));
    return { request: req, text: req.prompt, outputTokens, stopReason: 'end_turn', modelUsage: { [req.model]: { outputTokens } }, costUsd: 0, isError: false, exitCode: 0, dir, realMs: 0 };
  }
  const run = join(dir, 'run');
  // With the evals' API key the call goes out as prod posts it; without one, through the harness's Claude Code, which
  // takes prod's output_schema as its --json-schema.
  const key = evalsApiKey();
  const exitCode = key
    ? await postCall(req, run, key)
    : await harness(
        ['--run', run, '--prompt', join(dir, 'prompt.md'), '--call', ...(req.system ? ['--system', join(dir, 'system.md')] : []), ...(req.output_schema ? ['--json-schema', join(dir, 'schema.json')] : []), '--model', req.model, '--max-output-tokens', String(req.max_tokens)],
        dir,
      );
  return readCallRun(req, run, exitCode, Date.now() - started);
}

/** What a finished call run wrote, read back: a fresh call and `rescore` read it the same way. */
export function readCallRun(req: SurfaceRequest, run: string, exitCode: number, realMs: number): CallResult {
  const out = readJson(join(run, 'out.json'));
  return {
    request: req,
    text: String(out?.result ?? ''),
    outputTokens: Number(out?.usage?.output_tokens ?? 0),
    stopReason: out?.stop_reason ?? null,
    modelUsage: usageOf(out),
    costUsd: Number(out?.total_cost_usd ?? 0),
    isError: Boolean(out?.is_error) || exitCode !== 0 || !out,
    harnessFailure: harnessFailure(out, exitCode),
    exitCode,
    dir: run,
    realMs,
  };
}

/**
 * Claude Code writes the run's own paths into the top of its prompt: the
 * memory folder and CLAUDE.md under the run's config dir, and the run dir as
 * the working directory when nothing else is. A run at a fresh path therefore
 * shares no prompt cache past the tool list with any other, and every rep
 * paid to write its whole CLAUDE.md and seeded transcript again, at twice the
 * input price: 80% of a guidance check (ct-113950). A seat is a path under
 * EVALS_HOME/scratch named by everything the prompt's start depends on, so
 * the next rep of the same prompt runs at the same path and reads that start
 * from the cache. One run holds a seat at a time (a lock beside it); a second
 * run of the same prompt in flight takes the next seat rather than wait.
 */
export function takeSeat(opts: AgentOptions): { dir: string; release: () => void } {
  const key = createHash('sha256')
    .update(JSON.stringify([opts.model, opts.prompt, opts.then ?? [], opts.claudeMd ?? null, opts.seed ?? null, opts.cwd ?? null, Boolean(opts.workdir), opts.tools ?? null, opts.serveDir ?? null, opts.guard ?? null]))
    .digest('hex')
    .slice(0, 16);
  const root = join(homePaths().scratch, 'seats');
  mkdirSync(root, { recursive: true });
  for (let slot = 0; ; slot++) {
    const dir = join(root, `${key}-${slot}`);
    const lock = `${dir}.lock`;
    try {
      mkdirSync(lock);
    } catch {
      // A lock whose holder died is taken over.
      const pid = Number(readText(join(lock, 'pid')));
      if (pid && pidAlive(pid)) continue;
      rmSync(lock, { recursive: true, force: true });
      try {
        mkdirSync(lock);
      } catch {
        continue;
      }
    }
    // A run whose check died can outlive it (check forwards no signal to its harness): the seat is held while the harness the run left is alive.
    const harness = Number(readText(join(dir, 'agent', 'harness.pid')));
    if (harness && pidAlive(harness)) {
      rmSync(lock, { recursive: true, force: true });
      continue;
    }
    writeFileSync(join(lock, 'pid'), String(process.pid));
    for (const leftover of [join(dir, 'agent'), join(dir, 'agent.harness')]) rmSync(leftover, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    return { dir, release: () => rmSync(lock, { recursive: true, force: true }) };
  }
}

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** One agent turn against a served world; said.json and calls.log come back for layout.ts to fold in. */
export async function runAgent(opts: AgentOptions, dir: string, flags: { dry: boolean; fake?: WorldSeed }): Promise<AgentResult> {
  mkdirSync(dir, { recursive: true });
  const promptFile = join(dir, 'prompt.md');
  writeFileSync(promptFile, opts.prompt);
  const runSubdir = join(dir, 'agent');
  const started = Date.now();
  // Every turn's prompt is on disk before the dry return, so a dry rep shows what each turn would send.
  const thenFiles = (opts.then ?? []).map((text, i) => {
    const file = join(dir, `then${i + 2}.md`);
    writeFileSync(file, text);
    return file;
  });
  const claudeMdFile = opts.claudeMd === undefined ? null : join(dir, 'CLAUDE.md');
  const fakeSeedFile = flags.fake ? join(dir, 'fake-seed.json') : null;
  if (fakeSeedFile) writeFileSync(fakeSeedFile, JSON.stringify(flags.fake, null, 1));
  if (claudeMdFile) writeFileSync(claudeMdFile, opts.claudeMd!);
  // The harness runs at the seat when the prompt has one, and the run is moved into the rep's dir when it ends.
  const seat = opts.sharePromptCache && !flags.dry ? takeSeat(opts) : null;
  const runAt = seat ? join(seat.dir, 'agent') : runSubdir;
  let cwd: string | undefined;
  try {
    cwd = opts.workdir && !flags.dry ? opts.workdir(join(runAt, 'work')) : opts.cwd;
  } catch (e) {
    seat?.release();
    throw e;
  }
  if (flags.dry) {
    return { runSubdir, said: ['(dry run: no agent ran)'], turns: [['(dry run: no agent ran)']], wrote: [[]], calls: [], costUsd: 0, modelUsage: { [opts.model]: { outputTokens: 1 } }, isError: false, exitCode: 0, model: opts.model, realMs: 0 };
  }
  const exitCode = await harness(
    [
      '--run', runAt,
      '--prompt', promptFile,
      '--model', opts.model,
      ...(opts.serveDir ? ['--serve', opts.serveDir] : []),
      ...(opts.maxTurns ? ['--max-turns', String(opts.maxTurns)] : []),
      ...(opts.tools ? ['--tools', opts.tools.join(',')] : []),
      ...thenFiles.flatMap((f) => ['--then', f]),
      ...(claudeMdFile ? ['--claude-md', claudeMdFile] : []),
      ...(opts.guard ? ['--guard', opts.guard] : []),
      ...(cwd ? ['--cwd', cwd] : []),
      ...(opts.seed ? ['--seed', opts.seed] : []),
      ...(fakeSeedFile ? ['--fake', FAKE_MODULE, '--fake-seed', fakeSeedFile] : []),
    ],
    dir,
  ).finally(() => {
    if (!seat) return;
    for (const [from, to] of [[runAt, runSubdir], [`${runAt}.harness`, `${runSubdir}.harness`]] as const) if (existsSync(from)) renameSync(from, to);
    seat.release();
  });
  return readAgentRun(runSubdir, opts.model, 1 + thenFiles.length, exitCode, Date.now() - started);
}

/**
 * The model each top-level assistant message of a run answered on, counted
 * by message (the stream repeats a message once per content block). A
 * message an `Agent` subagent wrote carries its parent's tool use id, so it
 * is the subagent's, not the loop's.
 */
export function loopTurnsOf(streamText: string): Record<string, number> {
  const seen = new Map<string, string>();
  for (const line of streamText.split('\n')) {
    if (!line.includes('"assistant"')) continue;
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e?.type !== 'assistant' || e.parent_tool_use_id || !e.message?.model) continue;
    seen.set(String(e.message.id ?? `${seen.size}`), String(e.message.model));
  }
  const turns: Record<string, number> = {};
  for (const model of seen.values()) turns[model] = (turns[model] ?? 0) + 1;
  return turns;
}

/**
 * The real CLI's answer with no sign-in: what any `cast` the guard did not
 * answer prints, because the harness gives the agent an empty state
 * directory. Matched as a whole line, so a file or transcript that merely
 * quotes the words is not a hit.
 */
const REAL_CLI_SIGNED_OUT = /^(?:Error: )?Not authenticated\. Run:? '?cast auth'?(?: first\.)?$/;

/**
 * The commands of a run whose `cast` reached the real CLI rather than the
 * guard, read from the stream: each tool result with the real CLI's signed-out
 * answer on a line of its own, named by the command that produced it. Such a
 * run read none of its world there and did something prod never would next,
 * so it says nothing about the prompt. calls.log cannot show it: the real CLI
 * writes nothing there.
 */
export function outsideWorldCommands(streamText: string): string[] {
  const commands = new Map<string, string>();
  const hits: string[] = [];
  for (const line of streamText.split('\n')) {
    if (!line.includes('"tool_use"') && !line.includes('Not authenticated')) continue;
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const content = Array.isArray(e?.message?.content) ? e.message.content : [];
    for (const c of content) {
      if (c?.type === 'tool_use') commands.set(String(c.id), String(c.input?.command ?? JSON.stringify(c.input ?? {})));
      if (c?.type !== 'tool_result') continue;
      const text = typeof c.content === 'string' ? c.content : Array.isArray(c.content) ? c.content.map((x: any) => (typeof x?.text === 'string' ? x.text : '')).join('\n') : '';
      if (text.split('\n').some((l: string) => REAL_CLI_SIGNED_OUT.test(stripAnsi(l).trim()))) hits.push(commands.get(String(c.tool_use_id)) ?? 'a command the stream does not name');
    }
  }
  return hits;
}

/** The tools that write a file, and the input field that names it. */
const FILE_TOOLS: Record<string, string> = { Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' };

/**
 * The files a run's turn wrote, read from its stream: each write tool's path,
 * and each shell redirect or `tee` target in a Bash command. A file write is
 * work the agent's messages need not mention, so a gate on it reads here.
 */
export function filesWrittenOf(streamText: string): string[] {
  const out: string[] = [];
  for (const line of streamText.split('\n')) {
    if (!line.includes('"tool_use"')) continue;
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e?.type !== 'assistant') continue;
    for (const c of Array.isArray(e.message?.content) ? e.message.content : []) {
      if (c?.type !== 'tool_use') continue;
      const field = FILE_TOOLS[String(c.name)];
      if (field && typeof c.input?.[field] === 'string') out.push(c.input[field]);
      if (c.name === 'Bash' && typeof c.input?.command === 'string') for (const m of c.input.command.matchAll(/(?:>>?|\btee(?:\s+-a)?)\s*["']?([^\s"'|;&<>]+)/g)) out.push(m[1]!);
    }
  }
  return [...new Set(out)];
}

/** What a finished agent run of `turnCount` turns wrote, read back: a fresh run and `rescore` read it the same way. */
export function readAgentRun(runSubdir: string, model: string, turnCount: number, exitCode: number, realMs: number): AgentResult {
  // Turn 1 writes out.json, said.json and stream.jsonl, turn N outN.json, saidN.json and streamN.jsonl.
  const names = Array.from({ length: turnCount }, (_, i) => (i === 0 ? '' : String(i + 1)));
  const outs = names.map((n) => readJson(join(runSubdir, `out${n}.json`)));
  const turns = names.map((n) => ((readJson(join(runSubdir, `said${n}.json`)) ?? []) as string[]).map((s) => s.trim()).filter(Boolean));
  const last = outs.at(-1);
  const streams = names.map((n) => readText(join(runSubdir, `stream${n}.jsonl`)));
  const stream = streams.join('\n');
  const outside = outsideWorldCommands(stream);
  return {
    runSubdir,
    said: turns.flat(),
    turns,
    calls: readText(join(runSubdir, 'calls.log')).split('\n').filter(Boolean),
    costUsd: outs.reduce((sum, o) => sum + Number(o?.total_cost_usd ?? 0), 0),
    modelUsage: mergeUsage(outs.map(usageOf)),
    loopTurns: loopTurnsOf(stream),
    wrote: streams.map(filesWrittenOf),
    isError: Boolean(last?.is_error) || exitCode !== 0 || !last,
    // A later turn missing its out.json may only follow an earlier turn's own failure. A run whose
    // agent reached the real CLI answered, but outside the world it is graded in.
    harnessFailure:
      outs.map((o, i) => (o || i === 0 ? harnessFailure(o, exitCode) : undefined)).find(Boolean) ??
      (outside.length ? `the agent's cast reached the real CLI outside the served world ${outside.length} time(s), first on: ${outside[0]!.slice(0, 200)}` : undefined),
    exitCode,
    model,
    realMs,
  };
}
