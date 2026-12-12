#!/usr/bin/env bun
// Study 2 (ct-102390): plays the priorities pass forward through a window the
// way live runs it, and compares what it holds at each snapshot time with an
// authoritative set read from the whole history up to then
// (priorities-snapshots.ts).
//
//   bun packages/evals/scripts/priorities-forward.ts replay --user <email|user id> --out <dir>
//       [--from 2026-11-10 --to 2026-11-24] [--every 90] [--snapshots 2026-11-14,2026-11-18,2026-11-21,2026-11-25,2026-11-27T22:30:00Z]
//       [--system-file <path>] [--workspace all|personal|team:<id>]
//       [--local [--inputs full|typed|pins|typed_pins|compact|full_compact] [--unfiled] [--transcripts <dir>] [--cache <dir>] [--reuse <steps.jsonl>]]
//     Steps the pass every --every minutes (90 by default, about live's cadence of a pass after activity) over the
//     window, one production replay call per step that had activity (priorityPassEval:evalPass, writing nothing,
//     each session as it stood then), carrying the state from step to step, and keeps what it holds at each
//     snapshot time (00:00 UTC of a date, or a full ISO time on the grid). It writes as it goes and picks up where a
//     killed run stopped, or, given a later --to and more snapshots, carries a finished run on.
//     --local builds and sends each prompt from this process over passInputs read once from prod and cached
//     (--cache), so a prompt or an input variant is tried without a deploy; --inputs cuts down what the pass reads
//     of each session (INPUT_VARIANTS), and the compaction variants read summaries from cached transcripts
//     (priorities-snapshots.ts's transcripts dir); --unfiled shows each pass the recent sessions it left unassigned;
//     --reuse takes another local replay's recorded replies in order instead of calling the model, so the same run is
//     taken again at no cost (with other snapshot times, say): run it with that replay's flags and prompt.
//     --task-facts <dir> lays each task's own priority, and whether a person chose it, over the cached inputs, from
//     `cast task show --json` files named <short id>.json: the deployed passInputs may not carry them yet. A task the
//     replay already holds always shows the priority the replay left it, as the pass reads back its own writes.
//   bun packages/evals/scripts/priorities-forward.ts compare --run <dir> --snapshots <dir> [--golden <path>] [--held-out 4] [--out <dir>]
//     Scores each snapshot time's replayed set against that time's authoritative set (score() and the model judge
//     of priorities-measure.ts) and, with --golden, the last one against the hand-made set too; then has a model
//     read each pair's differences and say what kind each is (difference analysis: a difference is not
//     necessarily the pass's error). Adds churn: what the pass created, merged, retitled and re-filed per day.
//     Adds the list's shape at each time (listShape): produced count against ideal count, split rate (a model reads
//     each produced priority against the ideal list many-to-one), fix and polish leakage, finished-but-active, and
//     match F1. The last --held-out snapshots (4 by default) are held out; the rest are for tuning. It prints a
//     verdict: converged when three held-out snapshots in a row match at F1 >= 0.8 with the count within ±2.
//     --no-analysis skips the difference reading (the costliest part) for a quick screen.
//
// Results hold the person's real content: they go under --out, never in the repo.

import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { modelCost, parseJsonBlock, postMessages, replyText } from '../../convex/convex/lib/anthropic';
import { PRIORITY_PASS_SYSTEM, mergePriorities, priorityPassRequest, unfiledGist, type PassPriority, type PassSession, type PassTask, type PassUnfiled, type PriorityPassInput } from '../../convex/convex/lib/priorityPass';
import { parsePriorityPassOutput } from '../../convex/convex/lib/priorityPassParse';
import { applyPlanInMemory, chunkNames, type EvalChunk, type EvalResult, type EvalState } from '../../convex/convex/priorityPassEval';
import { LATE_MARGIN_MS, type PassInputs } from '../../convex/convex/priorityPassInputs';
import { fittingPrefix, runShare } from '../../convex/convex/priorityPassRun';
import { evalsApiKey } from '../src/adapters/apiCall';
import { JUDGE_MODEL, PRIORITY_DEFINITION, convexRun, modelJudge, producedOf, replayScope, score, type Golden, type Produced, type Score } from './priorities-measure';

const MINUTE = 60_000;
const DAY = 86_400_000;
/** The difference reader: judgment over two whole priority sets, so the strongest model. */
export const ANALYST_MODEL = 'claude-opus-5-5';

type Args = (name: string, fallback?: string) => string;
function argsOf(argv: string[]): Args {
  return (name, fallback) => {
    const i = argv.indexOf(`--${name}`);
    if (i >= 0 && argv[i + 1] !== undefined) return argv[i + 1]!;
    if (fallback !== undefined) return fallback;
    throw new Error(`--${name} is required`);
  };
}
const home = (p: string) => resolve(p.replace(/^~/, homedir()));
const fmt = (n: number | null | undefined) => (n === null || n === undefined ? '-' : n.toFixed(2));
const iso = (t: number) => new Date(t).toISOString().replace(':00.000Z', 'Z');

// ---------------------------------------------------------------- the replay

/** One step the replay took: when, what the calls read and changed, what they cost. */
export type Step = { at: number; calls: number; cost_usd: number; sessions: string[]; creates: number; merges: number; retitles: number; status_changes: number; filed: number; unmapped: number; /** Active priorities held after the step (absent in replays made before it was recorded). */ active?: number; /** Model tokens the step's calls read and wrote (local replays only). */ in_tokens?: number; out_tokens?: number };
export type WorkspaceReplay = { workspace: string; name: string; steps: Step[]; snapshots: Record<string, PassPriority[]>; read: Record<string, string>; state: EvalState | null; cost_usd: number };
export type Replay = { args: Record<string, unknown>; system_sha: string; every_min: number; snapshot_at: number[]; workspaces: WorkspaceReplay[]; cost_usd: number; /** Set on a local replay: which input variant its prompts were built from. */ inputs?: string };

/** The times the pass would run: each grid point closing an interval that held activity, and every snapshot time. */
export function passTimes(activity: number[], start: number, end: number, every: number, snapshots: number[]): Array<{ at: number; active: boolean }> {
  const sorted = [...activity].sort((a, b) => a - b);
  const out = new Map<number, boolean>();
  let i = 0;
  for (let t = start + every; t <= end; t += every) {
    let active = false;
    while (i < sorted.length && sorted[i]! <= t) {
      if (sorted[i]! > t - every) active = true;
      i++;
    }
    if (active) out.set(t, true);
  }
  for (const s of snapshots) if (s > start && s <= end && !out.has(s)) out.set(s, false);
  return [...out].sort((a, b) => a[0] - b[0]).map(([at, active]) => ({ at, active }));
}

/** What a step's calls changed, counted from their plans. */
export function stepCounts(outputs: EvalChunk[], before: PassPriority[]): Omit<Step, 'at' | 'calls' | 'cost_usd'> {
  const titles = new Map(before.map((p) => [p.short_id, p.title]));
  const statuses = new Map(before.map((p) => [p.short_id, p.status]));
  const c = { sessions: [] as string[], creates: 0, merges: 0, retitles: 0, status_changes: 0, filed: 0, unmapped: 0 };
  for (const o of outputs) {
    c.sessions.push(...o.sessions);
    c.creates += o.plan.creates.length;
    c.merges += o.plan.merges.length;
    c.filed += o.plan.sessions.length;
    c.unmapped += o.plan.unmap.length;
    for (const u of o.plan.updates) {
      if (u.patch.title !== undefined && u.patch.title !== titles.get(u.short_id)) c.retitles++;
      if (u.patch.status !== undefined && u.patch.status !== statuses.get(u.short_id)) c.status_changes++;
    }
  }
  return c;
}

/** Every typed message and pin of the person's in this workspace over the window, by time: what a live pass wakes on. */
function activityOf(user_id: string, workspace: string, start: number, end: number, cache?: string): number[] {
  const at: number[] = [];
  let cursor = start;
  for (;;) {
    const args = { user_id, workspace, window_start: cursor, now: end };
    const read = cache ? cachedInputs(cache, args) : convexRun<PassInputs>('priorityPassInputs:passInputs', args);
    for (const s of read.input.sessions) for (const r of [...s.typed, ...s.pin_events]) at.push(r.at);
    if (!read.more || read.read_to <= cursor) return at;
    cursor = read.read_to;
  }
}

const activeCount = (state: EvalState | null) => (state?.priorities ?? []).filter((p) => p.status === 'active').length;

/** One replay call, again after a failure (a model call can time out), up to three tries. */
function evalPassCall(args: Record<string, unknown>): EvalResult {
  for (let attempt = 1; ; attempt++) {
    try {
      return convexRun<EvalResult>('priorityPassEval:evalPass', args);
    } catch (e) {
      if (attempt >= 3) throw e;
      console.error(`  evalPass failed (${(e as Error).message}); trying again`);
    }
  }
}

// ---------------------------------------------------------------- the local replay
//
// --local runs the pass here instead of on the deployment: passInputs is still read from prod (read-only, cached
// on disk under --cache), but the prompt is built, sent on the evals key, parsed and merged in this process, so an
// input variant or a prompt is tried without a deploy, and a second replay over the same moments reads no database.

/** Ways to cut down what the pass reads of each session. Tasks, pull requests and placement always stay: they are structure, not prose. */
export const INPUT_VARIANTS: Record<string, { describe: string; apply: (s: PassSession) => PassSession }> = {
  full: { describe: 'everything the pass reads today', apply: (s) => s },
  typed: { describe: 'what the person typed, and the title', apply: (s) => ({ ...s, first_prompt: '', pin: null, idle_summary: null, pin_events: [], compactions: [] }) },
  pins: { describe: 'pinned states and the idle summary, and the title', apply: (s) => ({ ...s, first_prompt: '', typed: [], compactions: [] }) },
  typed_pins: { describe: 'what the person typed and the pinned states, no opening prompt or idle summary', apply: (s) => ({ ...s, first_prompt: '', idle_summary: null, compactions: [] }) },
  compact: { describe: 'the newest compaction summary in place of the opening prompt and idle summary, with what was typed and pinned since', apply: (s) => (s.compactions?.length ? { ...s, first_prompt: '', idle_summary: null } : { ...s, compactions: [] }) },
  full_compact: { describe: 'everything, plus the newest compaction summary', apply: (s) => s },
};

/** The sections of a compaction summary that say what the session is for and where it stands. */
export function compactionGist(text: string): string {
  const body = text.slice(text.indexOf('Summary:') >= 0 ? text.indexOf('Summary:') + 8 : 0);
  const section = (name: RegExp) => {
    const m = body.match(new RegExp(`^\\s*\\d+\\.\\s*${name.source}[^\\n]*\\n([\\s\\S]*?)(?=^\\s*\\d+\\.\\s+[A-Z][^\\n]*:\\s*$|$(?![\\s\\S]))`, 'm'));
    return m ? m[1]!.trim() : '';
  };
  const intent = section(/Primary Request and Intent/);
  const current = section(/Current Work/);
  const pending = section(/Pending Tasks/);
  const parts = [intent && `Intent: ${intent}`, pending && `Pending: ${pending}`, current && `Current: ${current}`].filter(Boolean);
  return (parts.length ? parts.join('\n') : body).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
}

const COMPACTION_PREFIX = 'This session is being continued from a previous conversation';

/** Each conversation's compaction summaries from the cached transcripts (priorities-snapshots.ts), by conversation id. */
function compactionsFrom(dir: string | null): (conv: string, until: number) => Array<{ at: number; text: string }> {
  const memo = new Map<string, Array<{ at: number; text: string }>>();
  return (conv, until) => {
    if (!dir) return [];
    if (!memo.has(conv)) {
      const file = join(dir, `${conv}.json`);
      const rows: Array<{ at: number; text: string }> = [];
      if (existsSync(file)) {
        const t = JSON.parse(readFileSync(file, 'utf8')) as { messages: Array<{ role: string; content: unknown; timestamp?: string }> };
        for (const m of t.messages) if (m.role === 'user' && typeof m.content === 'string' && m.content.startsWith(COMPACTION_PREFIX) && m.timestamp) rows.push({ at: Date.parse(m.timestamp), text: compactionGist(m.content) });
      }
      memo.set(conv, rows);
    }
    return memo.get(conv)!.filter((r) => r.at <= until);
  };
}

/** passInputs, read once per argument set and kept on disk. */
function cachedInputs(cache: string, args: { user_id: string; workspace: string; now: number; window_start: number }): PassInputs {
  mkdirSync(cache, { recursive: true });
  const file = join(cache, `${createHash('sha256').update(JSON.stringify(args)).digest('hex').slice(0, 20)}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  const read = convexRun<PassInputs>('priorityPassInputs:passInputs', args);
  // Through a rename, so a replay running beside this one never reads half a file.
  writeFileSync(`${file}.${process.pid}`, JSON.stringify(read));
  renameSync(`${file}.${process.pid}`, file);
  return read;
}

/** The recent sessions no priority holds after a chunk: the chunk's unassigned sessions join, filed ones leave, old ones age out. */
export function unfiledAfter(before: PassUnfiled[], read: PassSession[], priorities: PassPriority[], now: number): PassUnfiled[] {
  const filed = new Set(priorities.flatMap((p) => p.sessions.map((s) => s.id)));
  const byId = new Map(before.map((u) => [u.id, u]));
  for (const s of read) byId.set(s.id, { id: s.id, title: s.title, last_active: s.last_active, gist: unfiledGist(s) });
  return [...byId.values()].filter((u) => !filed.has(u.id) && u.last_active >= now - 14 * DAY).sort((x, y) => y.last_active - x.last_active).slice(0, 200);
}

type LocalOpts = { apiKey: string; system: string; cache: string; variant: (s: PassSession) => PassSession; /** Show the pass the recent sessions it left unassigned. */ unfiled: boolean; compactions: (conv: string, until: number) => Array<{ at: number; text: string }>; /** Replies an earlier replay recorded, taken in order instead of calling the model. */ recorded?: EvalChunk[]; /** Each task's priority and whether a person chose it, by short id (--task-facts). */ taskFacts?: Map<string, TaskFact> };

type TaskFact = { priority?: string; person_chose: boolean };

/** Task records (`cast task show --json`, one <short id>.json each) as the priority facts the pass reads. */
export function loadTaskFacts(dir: string): Map<string, TaskFact> {
  const out = new Map<string, TaskFact>();
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const text = readFileSync(join(dir, name), 'utf8');
    if (!text.trim()) continue;
    const raw = JSON.parse(text);
    const t = raw.task ?? raw;
    // A person chose it: they made it (source "human"), or its priority was edited after creation.
    const edited = /'field': 'priority'|"field":\s*"priority"/.test(typeof t.history === 'string' ? t.history : JSON.stringify(t.history ?? ''));
    out.set(name.slice(0, -5), { priority: t.priority ?? undefined, person_chose: t.source === 'human' || edited });
  }
  return out;
}

/**
 * The inputs with each session's tasks carrying their priority facts, and a task the replay already holds showing
 * the priority the replay left it (in prod the pass reads back what it wrote; the cached input shows only today's).
 */
export function withTaskFacts(read: PassInputs, facts: Map<string, TaskFact> | undefined, held: PassTask[] = []): PassInputs {
  const kept = new Map(held.filter((t) => t.priority).map((t) => [t.short_id, t.priority]));
  const lay = <T extends { short_id: string }>(t: T): T => {
    const own = kept.get(t.short_id);
    return { ...t, ...facts?.get(t.short_id), ...(own ? { priority: own } : {}) };
  };
  const tasks = <T extends { tasks?: Array<{ short_id: string }> }>(x: T): T => (x.tasks ? { ...x, tasks: x.tasks.map(lay) } : x);
  return { ...read, input: { ...read.input, sessions: read.input.sessions.map(tasks), calls: read.input.calls.map(tasks) } };
}

/** evalPass (priorityPassEval.ts), run in this process over cached inputs, with each session cut down by the variant. */
async function localPass(a: { user_id: string; workspace: string; window_start: number; window_end: number; resume?: EvalState }, o: LocalOpts): Promise<EvalResult & { in_tokens: number; out_tokens: number }> {
  const now = a.window_end + LATE_MARGIN_MS;
  let state: EvalState = a.resume ?? { cursor_at: a.window_start, priorities: [], tasks: [], next_id: 0 };
  const outputs: EvalChunk[] = [];
  const readIds = new Map<string, string>();
  let cost_usd = 0, in_tokens = 0, out_tokens = 0;
  for (;;) {
    const read = withTaskFacts(cachedInputs(o.cache, { user_id: a.user_id, workspace: a.workspace, now, window_start: state.cursor_at }), o.taskFacts, state.tasks);
    if (!read.input.sessions.length && !read.input.calls.length) {
      if (!read.more || read.read_to <= state.cursor_at) break;
      state = { ...state, cursor_at: read.read_to };
      continue;
    }
    const names = chunkNames(read);
    const tasks = new Map(state.tasks.map((t) => [t.short_id, t]));
    for (const s of read.input.sessions) for (const t of s.tasks) tasks.set(t.short_id, t);
    for (const c of read.input.calls) for (const t of c.tasks ?? []) tasks.set(t.short_id, t);
    const plans = new Map((state.plans ?? []).map((pl) => [pl.short_id, pl]));
    for (const s of read.input.sessions) for (const pl of s.plans ?? []) plans.set(pl.short_id, pl);
    // Each linked task as the newest read shows it.
    const priorities = state.priorities.map((p) => ({ ...p, tasks: p.tasks.map((t) => ({ ...t, ...tasks.get(t.short_id) })) }));
    const full: PriorityPassInput = {
      ...read.input,
      priorities: names.shown(priorities),
      sessions: read.input.sessions.map(({ placed: _p, not_for: _n, ...session }) => ({ ...session, compactions: o.compactions(names.toConv(session.id), a.window_end) })),
      corrections: [],
      ...(o.unfiled ? { unfiled: (state.unfiled ?? []).map((u) => ({ ...u, id: names.toName(u.id) })) } : {}),
    };
    // The variant decides how many sessions fit; the cursor still moves by what the person did in them.
    const cut = (input: PriorityPassInput): PriorityPassInput => ({ ...input, sessions: input.sessions.map(o.variant) });
    const share = runShare(read, full, fittingPrefix(cut(full)));
    if (share.left && share.readTo <= state.cursor_at) throw new Error(`local replay stuck at cursor ${state.cursor_at}`);
    const input = cut(share.input);
    for (const s of input.sessions) readIds.set(names.toConv(s.id), s.title);
    const { req } = priorityPassRequest(input);
    // A failed call or an unreadable reply (cut off, refused) is tried again, as a live pass would on its next run.
    let output: ReturnType<typeof parsePriorityPassOutput>['output'] = null, dropped: string[] = [], cost = 0;
    const rec = o.recorded?.shift();
    if (o.recorded && !rec) throw new Error('--reuse ran out of recorded replies');
    if (rec) {
      const want = input.sessions.map((s) => names.toConv(s.id)).join(',');
      if (rec.sessions.join(',') !== want) throw new Error(`--reuse: recorded chunk read ${rec.sessions.length} sessions, this one ${input.sessions.length}`);
      ({ output, dropped } = { output: rec.output, dropped: rec.dropped });
    }
    for (let attempt = 1; !output; attempt++) {
      const res = await postMessages({ model: req.model, max_tokens: req.max_tokens, system: o.system, prompt: req.prompt, output_schema: req.output_schema }, { apiKey: o.apiKey }).catch((e) => { console.error(`  call failed: ${e}`); return null; });
      const body = res?.ok ? await res.json() : null;
      if (body) {
        const c = modelCost(req.model, body.usage);
        cost += c;
        in_tokens += body.usage.input_tokens;
        out_tokens += body.usage.output_tokens;
        ({ output, dropped } = parsePriorityPassOutput(parseJsonBlock(replyText(body)), input));
      }
      if (output) break;
      const why = body ? `unreadable reply (${body.stop_reason}): ${dropped.join('; ')}` : `call failed: ${res?.status} ${res ? await res.text() : ''}`;
      if (attempt >= 3) throw new Error(`local pass: ${why}`);
      console.error(`  ${why}; trying again`);
    }
    cost_usd += cost;
    const plan = mergePriorities(input, output);
    outputs.push({ cursor_at: state.cursor_at, read_to: share.readTo, sessions: input.sessions.map((s) => names.toConv(s.id)), output, dropped, plan, cost_usd: cost });
    const storedInput = { ...input, sessions: input.sessions.map((x) => ({ ...x, id: names.toConv(x.id) })) };
    const storedUnfiled = { ...storedInput, unfiled: (input.unfiled ?? []).map((u) => ({ ...u, id: names.toConv(u.id) })) };
    const applied = applyPlanInMemory({ ...state, tasks: [...tasks.values()], plans: [...plans.values()] }, names.stored(plan), storedUnfiled);
    state = { ...state, ...applied, plans: [...plans.values()], cursor_at: share.readTo, ...(o.unfiled ? { unfiled: unfiledAfter(state.unfiled ?? [], storedInput.sessions, applied.priorities, a.window_end) } : {}) };
    if (!share.left) break;
  }
  return { outputs, priorities: state.priorities, cost_usd, sessions_read: [...readIds].map(([id, title]) => ({ id, title })), omitted: [], end: state, in_tokens, out_tokens };
}

async function replay(arg: Args) {
  const out = home(arg('out'));
  mkdirSync(out, { recursive: true });
  const scope = replayScope({ window: [arg('from', '2026-11-10'), arg('to', '2026-11-24')] } as Golden, arg);
  const every = Number(arg('every', '90')) * MINUTE;
  if (DAY % every) throw new Error('--every must divide a day, so snapshot times fall on the grid');
  // A date is its 00:00 UTC; a full ISO time is taken as given (it must fall on the --every grid).
  const snapshot_at = arg('snapshots', '2026-11-14,2026-11-18,2026-11-21,2026-11-25').split(',').map((d) => Date.parse(d.includes('T') ? d.trim() : `${d.trim()}T00:00:00Z`));
  if (snapshot_at.some((t) => Number.isNaN(t) || (t - Date.parse(`${arg('from', '2026-11-10')}T00:00:00Z`)) % every)) throw new Error('every snapshot time must be a valid time on the --every grid from --from');
  const systemFile = process.argv.includes('--system-file') ? home(arg('system-file')) : null;
  const system = systemFile ? readFileSync(systemFile, 'utf8') : PRIORITY_PASS_SYSTEM;
  const local = process.argv.includes('--local');
  const inputs = arg('inputs', 'full');
  const variant = INPUT_VARIANTS[inputs];
  if (!variant) throw new Error(`--inputs must be one of ${Object.keys(INPUT_VARIANTS).join(', ')}`);
  if (!local && inputs !== 'full') throw new Error('--inputs needs --local');
  // A variant changes what the model reads as surely as the prompt does: it is part of the replay's identity.
  const system_sha = createHash('sha256').update(system + (inputs === 'full' ? '' : `\0${inputs}`) + (process.argv.includes('--unfiled') ? '\0unfiled' : '') + (process.argv.includes('--task-facts') ? '\0task-facts' : '')).digest('hex').slice(0, 12);
  const apiKey = local ? evalsApiKey() : null;
  if (local && !apiKey) throw new Error('no evals API key: run under cast vault run (CODECAST_EVALS_ANTHROPIC_KEY)');
  const localOpts: LocalOpts | null = local ? {
    apiKey: apiKey!, system, variant: variant.apply, unfiled: process.argv.includes('--unfiled'),
    cache: home(arg('cache', '~/.codecast/priorities-inputs')),
    compactions: compactionsFrom(['compact', 'full_compact'].includes(inputs) ? home(arg('transcripts')) : null),
    // Another replay's recorded replies: the same run again at no cost, with other snapshot times.
    ...(process.argv.includes('--task-facts') ? { taskFacts: loadTaskFacts(home(arg('task-facts'))) } : {}),
    ...(process.argv.includes('--reuse') ? { recorded: readFileSync(home(arg('reuse')), 'utf8').trim().split('\n').flatMap((l) => (JSON.parse(l) as { outputs: EvalChunk[] }).outputs) } : {}),
  } : null;

  const file = join(out, 'replay.json');
  const saved: Replay | null = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  if (saved && saved.system_sha !== system_sha) throw new Error(`${file} was replayed under another prompt (${saved.system_sha}): use another --out`);
  // A resume carries on the same replay: only --to and the snapshot times may grow.
  const same = { user: arg('user'), workspace: scope.scope, from: scope.from };
  for (const [k, v] of Object.entries(same)) if (saved && saved.args[k] !== v) throw new Error(`${file} was replayed with --${k} ${saved.args[k]}, not ${v}: use another --out`);
  if (saved && saved.every_min !== every / MINUTE) throw new Error(`${file} was replayed every ${saved.every_min} min, not ${every / MINUTE}: use another --out`);
  const run: Replay = saved ?? {
    args: { user: arg('user'), workspace: scope.scope, from: scope.from, to: scope.to, system_file: systemFile },
    system_sha, every_min: every / MINUTE, snapshot_at, workspaces: [], cost_usd: 0, ...(local ? { inputs } : {}),
  };
  // A resumed run may go on past its old window and take more snapshots.
  run.snapshot_at = snapshot_at;
  run.args = { ...run.args, to: scope.to };
  const save = () => writeFileSync(file, JSON.stringify(run, null, 1));

  for (const w of scope.workspaces) {
    let wr = run.workspaces.find((x) => x.workspace === w.workspace);
    if (!wr) run.workspaces.push((wr = { workspace: w.workspace, name: w.name, steps: [], snapshots: {}, read: {}, state: null, cost_usd: 0 }));
    const activity = activityOf(scope.user_id, w.workspace, scope.window_start, scope.window_end, localOpts?.cache);
    const times = passTimes(activity, scope.window_start, scope.window_end, every, snapshot_at);
    const doneTo = wr.steps.at(-1)?.at ?? scope.window_start;
    console.error(`${w.name}: ${activity.length} activity rows, ${times.filter((t) => t.active).length} passes${doneTo > scope.window_start ? `, resuming after ${iso(doneTo)}` : ''}`);
    for (const t of times) {
      if (t.at <= doneTo && wr.steps.length) continue;
      let line: string | null = null;
      if (t.active) {
        const before = wr.state?.priorities ?? [];
        const outputs: EvalChunk[] = [];
        let cost = 0, calls = 0, in_tokens = 0, out_tokens = 0;
        let resume: EvalState | undefined = wr.state ?? undefined;
        for (;;) {
          const passArgs = { user_id: scope.user_id, workspace: w.workspace, window_start: scope.window_start, window_end: t.at, ...(resume ? { resume } : {}) };
          const r: EvalResult & { in_tokens?: number; out_tokens?: number } = localOpts ? await localPass(passArgs, localOpts) : evalPassCall({ ...passArgs, ...(systemFile ? { system } : {}) });
          outputs.push(...r.outputs);
          cost += r.cost_usd;
          calls += r.outputs.length;
          in_tokens += r.in_tokens ?? 0;
          out_tokens += r.out_tokens ?? 0;
          for (const s of r.sessions_read) wr.read[s.id] = s.title;
          wr.state = r.end;
          if (!r.resume) break;
          resume = r.resume;
        }
        const step: Step = { at: t.at, calls, cost_usd: cost, ...stepCounts(outputs, before), active: activeCount(wr.state), ...(localOpts ? { in_tokens, out_tokens } : {}) };
        wr.steps.push(step);
        wr.cost_usd += cost;
        run.cost_usd += cost;
        line = JSON.stringify({ ...step, outputs }) + '\n';
        console.error(`  ${iso(t.at)}  ${step.sessions.length} sessions, +${step.creates} new, ${step.merges} merged, ${step.retitles} retitled, ${step.active} active, $${cost.toFixed(3)}${localOpts ? ` (${in_tokens} in, ${out_tokens} out)` : ''}  (total $${run.cost_usd.toFixed(2)})`);
      } else {
        wr.steps.push({ at: t.at, calls: 0, cost_usd: 0, sessions: [], creates: 0, merges: 0, retitles: 0, status_changes: 0, filed: 0, unmapped: 0, active: activeCount(wr.state) });
      }
      if (snapshot_at.includes(t.at)) wr.snapshots[iso(t.at)] = structuredClone(wr.state?.priorities ?? []);
      save();
      // After the save, so a run killed between the two replays this step without logging it twice.
      if (line) appendFileSync(join(out, `${w.name}.steps.jsonl`), line);
    }
  }
  save();
  console.error(`replay done: $${run.cost_usd.toFixed(2)} → ${file}`);
}

// ---------------------------------------------------------------- the comparison

/** A golden-shaped set as produced priorities, so the judge can match two such sets. */
export function asProduced(golden: Golden): Produced[] {
  return golden.priorities.map((p) => ({
    key: `${p.workspace ?? 'none'}:${p.id}`, workspace: p.workspace ?? 'none', title: p.title, summary: '', status: p.status,
    tasks: (p.critical ?? []).map((s) => ({ title: s.title, done: s.done })), sessions: p.sessions,
  }));
}

const DIFF_SYSTEM = `You study how an incrementally evolved list of one person's priorities differs from an authoritative list made at the same moment by reading their whole history up to it. A priority is an outcome that holds a real share of the person's attention for days to weeks, with the tasks that land it and the work sessions that serve it.

The incremental list comes from a program that runs every hour or two and sees only what changed since its last run, plus its own list so far. The authoritative list is a careful reader's view with everything up to the moment in front of it. It is a strong reference, not the truth: when the incremental list holds something the reader left out, or names it better, say so.

You are given both lists, the matches a judge made between them with its reasons, and how sessions are filed on each side. Describe every material difference, one entry each, and say what kind it is:
- "lag": the incremental list has not yet picked up a priority the reader states (it may appear later)
- "missed": the incremental list holds no version of it at all
- "split": one authoritative priority is spread over several incremental ones
- "merged": several authoritative priorities share one incremental priority
- "narrower" / "wider": an incremental priority is a part of an authoritative one, or holds more than it
- "extra": the incremental list holds a priority the reader does not; say whether it looks like noise (a one-off task, a standing duty) or a real goal the reader missed
- "stale": the incremental list still holds as active something the reader shows done, set aside, or absorbed
- "tasks": the same priority with materially different tasks or done states
- "filing": sessions filed under a different priority than the reader files them
- "wording": the same thing named so differently a person would not recognise it
For each, quote the titles involved, explain the difference in one or two sentences, judge whether the incremental list is worse, better or just different there, and, when worse, name the likely cause in the program's behaviour (what it would have needed to do differently) without naming specific goals: the lesson must hold for anyone's priorities.`;

const DIFF_SCHEMA = {
  type: 'object',
  properties: {
    differences: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['lag', 'missed', 'split', 'merged', 'narrower', 'wider', 'extra', 'stale', 'tasks', 'filing', 'wording'] },
          authoritative: { type: 'array', items: { type: 'string' } },
          incremental: { type: 'array', items: { type: 'string' } },
          explanation: { type: 'string' },
          verdict: { type: 'string', enum: ['worse', 'better', 'different'] },
          cause: { type: 'string' },
        },
        required: ['kind', 'authoritative', 'incremental', 'explanation', 'verdict', 'cause'],
        additionalProperties: false,
      },
    },
    summary: { type: 'string' },
  },
  required: ['differences', 'summary'],
  additionalProperties: false,
};

export type Difference = { kind: string; authoritative: string[]; incremental: string[]; explanation: string; verdict: 'worse' | 'better' | 'different'; cause: string };

function renderSet(label: string, rows: Produced[], titles: Map<string, string>) {
  return `${label}\n` + rows.map((p, i) => [
    `${i + 1}. "${p.title}" (${p.status})`,
    ...(p.tasks ?? []).map((t) => `   - [${t.done ? 'x' : ' '}] ${t.title}`),
    ...p.sessions.slice(0, 12).map((s) => `   · ${titles.get(s) ?? s}`),
    ...(p.sessions.length > 12 ? [`   · … ${p.sessions.length - 12} more sessions`] : []),
  ].join('\n')).join('\n');
}

async function differences(apiKey: string, at: string, authoritative: Produced[], incremental: Produced[], s: Score, titles: Map<string, string>): Promise<{ differences: Difference[]; summary: string; cost_usd: number }> {
  // The score covers every workspace; this reading is one workspace's: only its matches and its sessions.
  const title = (key: string | null | undefined) => incremental.find((p) => p.key === key)?.title;
  const authTitle = (id: string | null | undefined) => authoritative.find((p) => p.key.endsWith(`:${id}`))?.title;
  const matched = s.matches.filter((m) => title(m.produced) || authTitle(m.golden)).map((m) => `- "${title(m.produced) ?? '(another workspace)'}" ↔ "${authTitle(m.golden) ?? '(another workspace)'}": ${m.reason}`).join('\n') || '(none)';
  const misfiled = s.sessions.results.filter((r) => !r.correct && (authTitle(r.label) || title(r.produced)));
  const prompt = [
    `The moment: ${at}.`,
    renderSet('AUTHORITATIVE LIST', authoritative, titles),
    renderSet('INCREMENTAL LIST', incremental, titles),
    `JUDGE'S MATCHES\n${matched}`,
    `Session filing that disagrees (session: authoritative → incremental):\n${misfiled.map((r) => `- ${r.title || r.session}: ${r.label} → ${r.produced ?? 'unfiled'}`).join('\n') || '(none)'}`,
  ].join('\n\n');
  const res = await postMessages({ model: ANALYST_MODEL, max_tokens: 16_000, system: DIFF_SYSTEM, prompt, output_schema: DIFF_SCHEMA }, { apiKey });
  if (!res || !res.ok) throw new Error(`difference analysis failed: ${res?.status} ${res ? await res.text() : ''}`);
  const body = await res.json();
  const parsed = parseJsonBlock(replyText(body)) as { differences: Difference[]; summary: string };
  return { ...parsed, cost_usd: modelCost(ANALYST_MODEL, body.usage) };
}

/** When each authoritative priority first had a match in the replay, by snapshot: a lag shows as a later first match. */
export function firstMatched(byTime: Array<{ at: string; matches: Array<{ golden: string }> }>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const t of byTime) for (const m of t.matches) out[m.golden] ??= t.at;
  return out;
}

/** Churn per day of the window: what the pass did to its own list, counted from the steps. */
export function churn(run: Replay) {
  return run.workspaces.map((w) => {
    const days = Math.max(1, (w.steps.at(-1)?.at ?? 0) - (w.steps[0]?.at ?? 0)) / DAY;
    const sum = (k: keyof Step) => w.steps.reduce((n, s) => n + (s[k] as number), 0);
    return {
      workspace: w.name, passes: w.steps.filter((s) => s.calls).length, cost_usd: w.cost_usd,
      per_day: { creates: sum('creates') / days, merges: sum('merges') / days, retitles: sum('retitles') / days, status_changes: sum('status_changes') / days, filed: sum('filed') / days },
    };
  });
}

// ---------------------------------------------------------------- the list's shape

const SHAPE_SYSTEM = `You read a list of one person's priorities, made by a program, against an ideal list for the same moment and the person's own definition of a priority.

The definition: ${PRIORITY_DEFINITION}

For every listed priority, give:
- kind: "initiative" when it is a strategic initiative by that definition; otherwise what it is: "fix" (restores what was meant to work: a bug, a regression, reliability of an existing feature), "polish" (small improvements, cleanup, a bucket of small items), "support" (one user's problem or request), "one_off" (a single session's errand or question), or "standing" (an ongoing role or duty, not an outcome).
- ideal: the id of the ideal priority it is, or is a part of, or null when it is neither. Several listed priorities may name the same ideal priority. Match by outcome, not wording; sessions they share are evidence.
- relation: "same" when it names that ideal priority's whole outcome, "part" when it is a piece of it, "none" when ideal is null.
Give a short reason first.`;

const SHAPE_SCHEMA = {
  type: 'object',
  properties: {
    priorities: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          reason: { type: 'string' },
          kind: { type: 'string', enum: ['initiative', 'fix', 'polish', 'support', 'one_off', 'standing'] },
          ideal: { type: ['string', 'null'] },
          relation: { type: 'string', enum: ['same', 'part', 'none'] },
        },
        required: ['key', 'reason', 'kind', 'ideal', 'relation'],
        additionalProperties: false,
      },
    },
  },
  required: ['priorities'],
  additionalProperties: false,
};

export type ShapeRead = { key: string; reason: string; kind: 'initiative' | 'fix' | 'polish' | 'support' | 'one_off' | 'standing'; ideal: string | null; relation: 'same' | 'part' | null };

/** One model reading of a list of priorities against the ideal set: what kind each is, and which ideal priority it is or is part of (many to one). */
async function readShape(apiKey: string, ideal: Golden, list: Produced[], titles: Map<string, string>): Promise<{ reads: ShapeRead[]; cost_usd: number }> {
  if (!list.length) return { reads: [], cost_usd: 0 };
  const sessions = (ids: string[]) => ids.slice(0, 10).map((s) => titles.get(s) ?? s).join('; ') + (ids.length > 10 ? `; … ${ids.length - 10} more` : '');
  const prompt = [
    '# Ideal priorities',
    ...ideal.priorities.map((g) => `- ${g.id} · "${g.title}" (${g.status})\n  Milestones: ${(g.critical ?? []).map((c) => c.title).join('; ') || '(none)'}\n  Sessions: ${sessions(g.sessions)}`),
    '',
    '# Listed priorities',
    ...list.map((p) => `- ${p.key} · "${p.title}" (${p.status}) · ${p.summary}\n  Tasks: ${(p.tasks ?? []).map((t) => `${t.title}${t.done ? ' (done)' : ''}`).join('; ') || '(none)'}\n  Sessions: ${sessions(p.sessions)}`),
  ].join('\n');
  const res = await postMessages({ model: JUDGE_MODEL, max_tokens: 16_000, system: SHAPE_SYSTEM, prompt, output_schema: SHAPE_SCHEMA }, { apiKey });
  if (!res?.ok) throw new Error(`shape read failed: ${res?.status} ${res ? await res.text() : ''}`);
  const body = await res.json();
  const out = parseJsonBlock(replyText(body)) as { priorities: Array<Omit<ShapeRead, 'relation'> & { relation: 'same' | 'part' | 'none' }> } | null;
  if (!out) throw new Error('shape read held no JSON');
  const keys = new Set(list.map((p) => p.key));
  const ids = new Set(ideal.priorities.map((g) => g.id));
  const reads = out.priorities.filter((r) => keys.has(r.key)).map((r): ShapeRead => (r.ideal && ids.has(r.ideal) && r.relation !== 'none' ? { ...r, relation: r.relation } : { ...r, ideal: null, relation: null }));
  return { reads, cost_usd: modelCost(JUDGE_MODEL, body.usage) };
}

/**
 * The list's shape at one moment, over active priorities on both sides:
 * - count: produced against ideal
 * - split rate: of the ideal priorities some produced priority is or is part of, the share more than one is
 * - leakage: produced priorities that are not strategic initiatives (fix, polish, support, one-off, standing)
 * - finished but active: produced priorities still active whose ideal priority is done
 * - f1: the one-to-one judge's recall and precision together
 */
export function listShape(ideal: Golden, produced: Produced[], reads: ShapeRead[], metrics: { recall: number | null; precision: number | null }) {
  const active = produced.filter((p) => p.status === 'active');
  const idealActive = ideal.priorities.filter((g) => g.status === 'active');
  const read = new Map(reads.map((r) => [r.key, r]));
  const status = new Map(ideal.priorities.map((g) => [g.id, g.status]));
  const byIdeal = new Map<string, string[]>();
  for (const p of active) {
    const r = read.get(p.key);
    if (r?.ideal && status.get(r.ideal) === 'active') byIdeal.set(r.ideal, [...(byIdeal.get(r.ideal) ?? []), p.key]);
  }
  const split = [...byIdeal].filter(([, ps]) => ps.length > 1).map(([ideal, produced]) => ({ ideal, produced }));
  const leaked = active.filter((p) => read.has(p.key) && read.get(p.key)!.kind !== 'initiative').map((p) => ({ key: p.key, title: p.title, kind: read.get(p.key)!.kind }));
  const finished = active.flatMap((p) => {
    const r = read.get(p.key);
    return r?.ideal && r.relation === 'same' && status.get(r.ideal) === 'done' ? [{ key: p.key, title: p.title }] : [];
  });
  const { recall, precision } = metrics;
  return {
    produced_count: active.length,
    ideal_count: idealActive.length,
    count_gap: active.length - idealActive.length,
    split_rate: byIdeal.size ? split.length / byIdeal.size : null,
    split,
    leakage_rate: active.length ? leaked.length / active.length : null,
    leaked,
    finished_active: finished.length,
    finished,
    f1: recall !== null && precision !== null && recall + precision > 0 ? (2 * recall * precision) / (recall + precision) : null,
  };
}

export type Shape = ReturnType<typeof listShape>;

/** The convergence bar (ct-103720): this many held-out snapshots in a row, each matching at least F1 and within the count tolerance. */
export const CONVERGED = { in_a_row: 3, f1: 0.8, count_within: 2 } as const;

/** Whether the replay converged: three held-out snapshots in a row each meet the bar. Tuning snapshots never count. */
export function convergence(rows: Array<{ at: string; held_out: boolean; f1: number | null; count_gap: number }>) {
  const checked = rows.map((r) => ({ ...r, meets: r.held_out && (r.f1 ?? 0) >= CONVERGED.f1 && Math.abs(r.count_gap) <= CONVERGED.count_within }));
  let run = 0, best = 0;
  for (const r of checked) {
    run = r.held_out && r.meets ? run + 1 : r.held_out ? 0 : run;
    best = Math.max(best, run);
  }
  const held = checked.filter((r) => r.held_out).length;
  const converged = best >= CONVERGED.in_a_row;
  const verdict = held < CONVERGED.in_a_row
    ? `NOT CHECKABLE: ${held} held-out snapshot(s), the bar needs ${CONVERGED.in_a_row} in a row`
    : `${converged ? 'CONVERGED' : 'NOT CONVERGED'}: best run ${best} of ${CONVERGED.in_a_row} held-out snapshots in a row at F1 >= ${CONVERGED.f1} and count within ±${CONVERGED.count_within}`;
  return { converged, best_run: best, rows: checked, verdict };
}

/** The authoritative snapshot files, oldest first: T1.json … in the snapshot dir. */
function readSnapshots(dir: string, times: number[]): Array<{ at: string; golden: Golden }> {
  return times.map((t, i) => {
    const named = [join(dir, `T${i + 1}.json`), join(dir, `${iso(t)}.json`)].find(existsSync);
    if (!named) throw new Error(`no snapshot for ${iso(t)} in ${dir} (T${i + 1}.json)`);
    return { at: iso(t), golden: JSON.parse(readFileSync(named, 'utf8')) as Golden };
  });
}

async function compare(arg: Args) {
  const runDir = home(arg('run'));
  const run: Replay = JSON.parse(readFileSync(join(runDir, 'replay.json'), 'utf8'));
  const out = home(arg('out', join(runDir, 'compare')));
  mkdirSync(out, { recursive: true });
  const apiKey = evalsApiKey();
  if (!apiKey) throw new Error('no evals API key: run under cast vault run (CODECAST_EVALS_ANTHROPIC_KEY)');
  const { judge, spent } = modelJudge(apiKey);
  const snapshots = readSnapshots(home(arg('snapshots')), run.snapshot_at);
  const read = new Map(run.workspaces.flatMap((w) => Object.entries(w.read)));
  let analysisUsd = 0, shapeUsd = 0;
  // The later snapshots are held out of tuning: the convergence verdict reads only them.
  const heldOut = Number(arg('held-out', '4'));

  const results = [];
  for (const [i, snap] of snapshots.entries()) {
    const incremental = producedOf(run.workspaces.map((w) => ({ name: w.name, priorities: w.snapshots[snap.at] ?? [] })));
    const s = await score(snap.golden, incremental, read, judge);
    const authoritative = asProduced(snap.golden);
    const reads = await readShape(apiKey, snap.golden, incremental, read);
    // The ideal read against itself: its own leakage says whether the snapshot follows the definition.
    const idealReads = await readShape(apiKey, snap.golden, authoritative, read);
    shapeUsd += reads.cost_usd + idealReads.cost_usd;
    const shape = listShape(snap.golden, incremental, reads.reads, s.metrics);
    const idealShape = listShape(snap.golden, authoritative, idealReads.reads, { recall: 1, precision: 1 });
    // Per workspace: the replay keeps one list per workspace, so the reader compares like with like.
    const byWorkspace = [];
    for (const w of process.argv.includes('--no-analysis') ? [] : run.workspaces) {
      const a = authoritative.filter((p) => p.workspace === w.name.toLowerCase());
      const inc = incremental.filter((p) => p.workspace === w.name);
      if (!a.length && !inc.length) continue;
      const d = await differences(apiKey, snap.at, a, inc, s, read);
      analysisUsd += d.cost_usd;
      byWorkspace.push({ workspace: w.name, ...d });
    }
    const held_out = i >= snapshots.length - heldOut;
    results.push({ at: snap.at, held_out, metrics: s.metrics, shape, ideal_leakage: { rate: idealShape.leakage_rate, leaked: idealShape.leaked }, shape_reads: reads.reads, score: s, differences: byWorkspace });
    console.error(`${snap.at}${held_out ? ' (held out)' : ''}: count ${shape.produced_count} vs ideal ${shape.ideal_count} · F1 ${fmt(shape.f1)} · split ${fmt(shape.split_rate)} · leakage ${fmt(shape.leakage_rate)} · finished-active ${shape.finished_active} · recall ${fmt(s.metrics.recall)} precision ${fmt(s.metrics.precision)} sessions ${fmt(s.metrics.sessions)} · ${byWorkspace.reduce((n, w) => n + w.differences.length, 0)} differences`);
  }

  let hand = null;
  if (process.argv.includes('--golden')) {
    const golden: Golden = JSON.parse(readFileSync(home(arg('golden')), 'utf8'));
    const last = snapshots.at(-1)!;
    // A hand set of titles alone labels no session: match on meaning only, or score() sets every produced priority aside as out of its scope.
    const titlesOnly = !Object.keys(golden.session_labels ?? {}).length;
    const asSet = (ps: Produced[]) => (titlesOnly ? ps.map((p) => ({ ...p, sessions: [] })) : ps);
    const replayScore = await score(golden, asSet(producedOf(run.workspaces.map((w) => ({ name: w.name, priorities: w.snapshots[last.at] ?? [] })))), read, judge);
    const authScore = await score(golden, asSet(asProduced(last.golden)), read, judge);
    hand = { at: last.at, titles_only: titlesOnly, replay: replayScore.metrics, authoritative: authScore.metrics, authoritative_matches: authScore.matches };
  }
  const verdict = convergence(results.map((r) => ({ at: r.at, held_out: r.held_out, f1: r.shape.f1, count_gap: r.shape.count_gap })));

  const kinds: Record<string, Record<string, number>> = {};
  for (const r of results) for (const w of r.differences) for (const d of w.differences) {
    kinds[d.kind] ??= { worse: 0, better: 0, different: 0 };
    kinds[d.kind]![d.verdict]++;
  }
  const report = {
    run: runDir, system_sha: run.system_sha, every_min: run.every_min, replay_usd: run.cost_usd, analysis_usd: analysisUsd, judge_usd: spent.usd, shape_usd: shapeUsd,
    verdict,
    by_time: results.map((r) => ({ at: r.at, held_out: r.held_out, metrics: r.metrics, shape: r.shape, ideal_leakage: r.ideal_leakage.rate })),
    active_by_step: run.workspaces.map((w) => ({ workspace: w.name, steps: w.steps.filter((x) => x.active !== undefined).map((x) => ({ at: iso(x.at), active: x.active })) })),
    first_matched: firstMatched(results.map((r) => ({ at: r.at, matches: r.score.matches }))),
    kinds, churn: churn(run), hand, results,
  };
  writeFileSync(join(out, 'compare.json'), JSON.stringify(report, null, 1));
  const lines = [
    `# Forward replay vs authoritative snapshots`,
    `prompt ${run.system_sha} · pass every ${run.every_min} min · replay $${run.cost_usd.toFixed(2)} · analysis $${analysisUsd.toFixed(2)} · judge $${spent.usd.toFixed(2)} · shape $${shapeUsd.toFixed(2)}`,
    '',
    `**${verdict.verdict}**`,
    '',
    '| at | set | count (produced / ideal) | F1 | split | leakage | finished-active | ideal leakage | meets bar |',
    '|---|---|---|---|---|---|---|---|---|',
    ...results.map((r, i) => `| ${r.at} | ${r.held_out ? 'held out' : 'tuning'} | ${r.shape.produced_count} / ${r.shape.ideal_count} | ${fmt(r.shape.f1)} | ${fmt(r.shape.split_rate)} | ${fmt(r.shape.leakage_rate)} | ${r.shape.finished_active} | ${fmt(r.ideal_leakage.rate)} | ${verdict.rows[i]!.held_out ? (verdict.rows[i]!.meets ? 'yes' : 'no') : '-'} |`),
    '',
    '| at | recall | precision | sessions |',
    '|---|---|---|---|',
    ...results.map((r) => `| ${r.at} | ${r.metrics.recall?.toFixed(2)} | ${r.metrics.precision?.toFixed(2)} | ${r.metrics.sessions?.toFixed(2)} |`),
    '',
    hand ? `Against the hand-made set at the end: replay ${JSON.stringify(hand.replay)}; authoritative ${JSON.stringify(hand.authoritative)}` : '',
    '',
    '## Differences by kind (worse / better / different)',
    ...Object.entries(kinds).map(([k, v]) => `- ${k}: ${v.worse} / ${v.better} / ${v.different}`),
    '',
    '## Churn per day',
    ...report.churn.map((c) => `- ${c.workspace}: ${c.passes} passes · ${Object.entries(c.per_day).map(([k, v]) => `${k} ${v.toFixed(1)}`).join(' · ')} · $${c.cost_usd.toFixed(2)}`),
    '',
    ...results.flatMap((r) => [`## ${r.at}`, ...r.differences.flatMap((w) => [`### ${w.workspace}`, w.summary, ...w.differences.map((d) => `- **${d.kind}** (${d.verdict}): ${d.explanation}${d.verdict === 'worse' ? ` Cause: ${d.cause}` : ''}`)])]),
  ];
  writeFileSync(join(out, 'summary.md'), lines.join('\n'));
  console.error(verdict.verdict);
  console.error(`compare done → ${out}/summary.md · spend: judge $${spent.usd.toFixed(2)}, shape $${shapeUsd.toFixed(2)}, analysis $${analysisUsd.toFixed(2)}`);
}

if (import.meta.main) {
  const [cmd] = process.argv.slice(2);
  const arg = argsOf(process.argv);
  if (cmd === 'replay') await replay(arg);
  else if (cmd === 'compare') await compare(arg);
  else throw new Error('usage: priorities-forward.ts replay|compare …');
}
