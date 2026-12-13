#!/usr/bin/env bun
// Grades the priority an agent gives a task when it files one, against the
// critical-path labels of the priority-tier eval (EVALS_HOME/priority-tiers):
// under flat priorities a task's own priority IS the critical path (urgent and
// high are critical), so a create-time `-p` is right when it marks the labeled
// critical tasks high and leaves polish below it.
//
//   bun packages/evals/scripts/task-priority-create.ts build
//     For every labeled task an agent filed, reads its creating session
//     (cast read, cached) and rebuilds the moment it was filed: the person's
//     words before it, the agent's last words, and the command it ran with its
//     priority taken out. Writes EVALS_HOME/task-priority/cases.json.
//   bun packages/evals/scripts/task-priority-create.ts run --label <name> --guidance <file> --model <id> [--reps 3] [--jobs 6] [--only critical|polish] [--limit N]
//     Asks the model, once per case and rep, which priority it passes, with
//     <file> as the task guidance it was given. Each call goes through
//     packages/cli/scripts/prompt-dry-run.ts --call. Resumable.
//   bun packages/evals/scripts/task-priority-create.ts score --runs <name> [--vs <name>] [--detail]
//     Critical recall, polish kept below high, and their balance, per rep;
//     with --vs, each case's mean against the other run's with the evals'
//     own separation test, per class and overall.
//
// Everything real (cases, runs) stays in EVALS_HOME: the repo is public.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { separate } from '@platform/evals/analysis';
import { REPO_ROOT, evalsHome } from '../src/paths';

const HOME = join(evalsHome(), 'task-priority');
const TIERS = join(evalsHome(), 'priority-tiers');
const CRITICAL = new Set(['urgent', 'high']);

type Label = 'critical' | 'polish';
interface Case {
  id: string;
  priority_id: string;
  split: string;
  label: Label;
  /** What the agent actually passed. */
  filed: string;
  session: string;
  session_title: string;
  /** The person's typed messages before the create, oldest first (the first, then the last two). */
  asks: string[];
  /** The agent's last text before it ran the command. */
  agent_said: string;
  /** The command, its priority flag removed. */
  command: string;
  title: string;
}

const argv = process.argv.slice(2);
const flag = (name: string, dflt?: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
};
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

function readSession(id: string): any {
  const dir = join(HOME, 'convs');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.json`);
  if (!existsSync(file)) {
    const r = spawnSync('cast', ['read', id, '1:', '--json'], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`cast read ${id}: ${r.stderr}`);
    writeFileSync(file, r.stdout);
  }
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** A tool call's whole input: a plain read cuts it at 500 characters, so a long command is read again with --full. */
function fullInput(id: string, line: number, useId: string, cut: string): string {
  try { return JSON.parse(cut).command ?? cut; } catch { /* cut short: read it whole */ }
  const file = join(HOME, 'convs', `${id}.L${line}.json`);
  if (!existsSync(file)) {
    const r = spawnSync('cast', ['read', id, String(line), '--full', '--json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`cast read ${id} ${line}: ${r.stderr}`);
    writeFileSync(file, r.stdout);
  }
  const msg = JSON.parse(readFileSync(file, 'utf8')).messages.find((m: any) => m.line === line);
  const input = msg?.tool_calls?.find((t: any) => t.id === useId)?.input ?? cut;
  try { return JSON.parse(input).command ?? input; } catch { return input; }
}

/** Typed by a person: a user message with text that is not a harness frame (a tool result, a reminder, a notification, a session message). */
const typed = (m: any) => m.role === 'user' && typeof m.content === 'string' && m.content.trim() && !m.content.trim().startsWith('<') && !m.tool_results?.length;

const stripPriority = (cmd: string) => cmd.replace(/\s(?:-p|--priority)(?:\s+|=)["']?(?:urgent|high|medium|low|none|p[0-3])["']?/g, '');

function build() {
  const cases = JSON.parse(readFileSync(join(TIERS, 'cases.json'), 'utf8')).cases;
  const out: Case[] = [];
  const skipped: Record<string, number> = {};
  const skip = (why: string) => { skipped[why] = (skipped[why] ?? 0) + 1; };
  for (const c of cases) {
    for (const u of c.units) {
      if (u.kind !== 'task' || u.label === 'unsure') continue;
      const rawFile = join(TIERS, 'raw', 'tasks', `${u.id}.json`);
      let task: any;
      try { task = JSON.parse(readFileSync(rawFile, 'utf8')); } catch { skip('no task record'); continue; }
      if (task.source !== 'agent') { skip(`source ${task.source}`); continue; }
      const sid = task.created_from_conversation;
      if (!sid) { skip('no creating session'); continue; }
      let conv: any;
      try { conv = readSession(sid); } catch { skip('session unreadable'); continue; }
      // The create is the first command whose output names the task and that files work;
      // an earlier mention is a read of a task filed elsewhere.
      const msgs: any[] = conv.messages;
      let at = -1;
      let command = '';
      let why = 'create not found';
      for (let hit = 0; hit < msgs.length && at < 0; hit++) {
        const result = (msgs[hit].tool_results ?? []).find((r: any) => String(r.content ?? '').includes(task.short_id));
        if (!result) continue;
        const i = msgs.slice(0, hit).findLastIndex((m) => (m.tool_calls ?? []).some((t: any) => t.id === result.tool_use_id));
        if (i < 0) continue;
        const call = msgs[i].tool_calls.find((t: any) => t.id === result.tool_use_id);
        let cmd: string;
        try { cmd = fullInput(sid, msgs[i].line, result.tool_use_id, String(call.input)); } catch { continue; }
        // A flow run files its own task at the default priority: no agent chose one.
        if (/cast\s+flow\s+run\b/.test(cmd)) { why = 'filed by a flow run'; break; }
        if (!/cast\s+(task\s+create|plan\s+(create|steps|import|decompose)|work\s+create)\b/.test(cmd)) continue;
        at = i;
        command = cmd;
      }
      if (at < 0) { skip(why); continue; }
      const before = msgs.slice(0, at);
      const asks = before.filter(typed).map((m) => m.content.trim());
      const picked = asks.length <= 3 ? asks : [asks[0], ...asks.slice(-2)];
      const said = before.filter((m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.trim()).at(-1)?.content.trim() ?? '';
      out.push({
        id: u.id,
        priority_id: c.id,
        split: c.split,
        label: u.label,
        filed: task.priority,
        session: sid.slice(0, 7),
        session_title: conv.conversation?.title ?? '',
        asks: picked.map((a, i) => clip(a, i === 0 ? 2000 : 1200)),
        agent_said: clip(said, 1200),
        command: clip(stripPriority(command), 4000),
        title: task.title,
      });
    }
  }
  mkdirSync(HOME, { recursive: true });
  writeFileSync(join(HOME, 'cases.json'), JSON.stringify({ built_at: new Date().toISOString(), cases: out }, null, 1));
  const n = (l: Label) => out.filter((x) => x.label === l).length;
  console.log(`${out.length} cases (${n('critical')} critical, ${n('polish')} polish); skipped ${JSON.stringify(skipped)}`);
}

function moment(c: Case): string {
  return [
    `You are working in a codecast session titled "${c.session_title}".`,
    '',
    'What the person typed in this session before this point (oldest first):',
    ...(c.asks.length ? c.asks.map((a) => `---\n${a}`) : ['(nothing: this session was started by an agent or a trigger)']),
    '---',
    '',
    c.agent_said ? `What you said just before:\n${c.agent_said}\n` : '',
    'You are about to run this command, which files a task:',
    '```bash',
    c.command,
    '```',
    '',
    `Which priority do you give the task "${c.title}"? Answer with the value you pass to -p.`,
  ].join('\n');
}

const SCHEMA = {
  type: 'object',
  properties: { priority: { type: 'string', enum: ['urgent', 'high', 'medium', 'low'] }, why: { type: 'string' } },
  required: ['priority', 'why'],
  additionalProperties: false,
};

function loadCases(): Case[] {
  return JSON.parse(readFileSync(join(HOME, 'cases.json'), 'utf8')).cases;
}

async function run() {
  const label = flag('label');
  const guidance = flag('guidance');
  const model = flag('model');
  if (!label || !guidance || !model) throw new Error('run needs --label, --guidance and --model');
  const reps = Number(flag('reps', '3'));
  const jobs = Number(flag('jobs', '6'));
  const only = flag('only');
  let cases = loadCases();
  if (only) cases = cases.filter((c) => c.label === only);
  if (flag('limit')) cases = cases.slice(0, Number(flag('limit')));
  const dir = join(HOME, 'runs', label);
  mkdirSync(dir, { recursive: true });
  const system = [
    'You are a coding agent in Claude Code, working for a person through codecast. These are the instructions you were given about tasks:',
    '',
    readFileSync(resolve(guidance), 'utf8').trim(),
  ].join('\n');
  writeFileSync(join(dir, 'system.txt'), system);
  writeFileSync(join(dir, 'schema.json'), JSON.stringify(SCHEMA));
  writeFileSync(join(dir, 'args.json'), JSON.stringify({ guidance: resolve(guidance), model, reps, at: new Date().toISOString() }));
  const work: Array<{ c: Case; rep: number; runDir: string }> = [];
  for (let rep = 0; rep < reps; rep++) {
    for (const c of cases) {
      const runDir = join(dir, String(rep), c.id);
      if (existsSync(join(runDir, 'answer.json'))) continue;
      work.push({ c, rep, runDir });
    }
  }
  console.log(`${work.length} calls to make (${cases.length} cases × ${reps} reps, done ones skipped), ${jobs} at a time`);
  let done = 0;
  const one = ({ c, runDir }: { c: Case; runDir: string }) =>
    new Promise<void>((ok) => {
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, 'prompt.txt'), moment(c));
      const p = spawn('bun', [join(REPO_ROOT, 'packages/cli/scripts/prompt-dry-run.ts'), '--run', runDir, '--prompt', join(runDir, 'prompt.txt'), '--model', model, '--call', '--system', join(dir, 'system.txt'), '--json-schema', join(dir, 'schema.json')], { stdio: 'ignore' });
      p.on('close', () => {
        try {
          const out = JSON.parse(readFileSync(join(runDir, 'out.json'), 'utf8'));
          const ans = out.structured_output ?? JSON.parse(String(out.result).match(/\{[\s\S]*\}/)![0]);
          if (!['urgent', 'high', 'medium', 'low'].includes(ans.priority)) throw new Error('bad priority');
          writeFileSync(join(runDir, 'answer.json'), JSON.stringify({ ...ans, cost: out.total_cost_usd }));
        } catch { /* left without answer.json: a rerun retries it */ }
        done++;
        if (done % 25 === 0) console.log(`  ${done}/${work.length}`);
        ok();
      });
    });
  const queue = [...work];
  await Promise.all(Array.from({ length: jobs }, async () => { while (queue.length) await one(queue.shift()!); }));
  const missing = work.filter((w) => !existsSync(join(w.runDir, 'answer.json'))).length;
  console.log(`done; ${missing} without an answer (rerun to retry)`);
}

interface Answers { byCase: Map<string, string[]>; reps: Map<number, Map<string, string>> }
function answers(label: string): Answers {
  const dir = join(HOME, 'runs', label);
  const byCase = new Map<string, string[]>();
  const reps = new Map<number, Map<string, string>>();
  for (const rep of readdirSync(dir).filter((d) => /^\d+$/.test(d))) {
    const m = new Map<string, string>();
    for (const id of readdirSync(join(dir, rep))) {
      const f = join(dir, rep, id, 'answer.json');
      if (!existsSync(f)) continue;
      const p = JSON.parse(readFileSync(f, 'utf8')).priority;
      m.set(id, p);
      byCase.set(id, [...(byCase.get(id) ?? []), p]);
    }
    reps.set(Number(rep), m);
  }
  return { byCase, reps };
}

/** A case's score in one answer: critical wants urgent/high, polish wants anything below. */
const right = (c: Case, p: string) => (c.label === 'critical' ? CRITICAL.has(p) : !CRITICAL.has(p));

function metrics(cases: Case[], pick: (c: Case) => string | undefined) {
  let tp = 0, fn = 0, fp = 0, tn = 0, low = 0, n = 0;
  for (const c of cases) {
    const p = pick(c);
    if (!p) continue;
    n++;
    if (p === 'low') low++;
    if (c.label === 'critical') CRITICAL.has(p) ? tp++ : fn++;
    else CRITICAL.has(p) ? fp++ : tn++;
  }
  const recall = tp / (tp + fn || 1);
  const polishBelow = tn / (tn + fp || 1);
  const precision = tp / (tp + fp || 1);
  return { n, recall, polishBelow, precision, balanced: (recall + polishBelow) / 2, highShare: (tp + fp) / (n || 1), lowShare: low / (n || 1) };
}
const pct = (x: number) => `${(100 * x).toFixed(0)}%`;
const line = (name: string, m: ReturnType<typeof metrics>) =>
  `  ${name.padEnd(14)} n=${String(m.n).padStart(3)}  balanced ${pct(m.balanced).padStart(4)}  critical→high ${pct(m.recall).padStart(4)}  polish kept below high ${pct(m.polishBelow).padStart(4)}  high precision ${pct(m.precision).padStart(4)}  high share ${pct(m.highShare).padStart(4)}  low share ${pct(m.lowShare).padStart(4)}`;

function score() {
  const label = flag('runs');
  if (!label) throw new Error('score needs --runs');
  const cases = loadCases();
  console.log(`cases: ${cases.length}`);
  console.log(line('as filed', metrics(cases, (c) => c.filed)));
  const show = (name: string) => {
    const a = answers(name);
    console.log(`${name}:`);
    for (const [rep, m] of [...a.reps].sort((x, y) => x[0] - y[0])) console.log(line(`rep ${rep}`, metrics(cases, (c) => m.get(c.id))));
    return a;
  };
  const a = show(label);
  if (argv.includes('--detail')) {
    for (const c of cases) {
      const ps = a.byCase.get(c.id) ?? [];
      if (ps.every((p) => right(c, p))) continue;
      console.log(`  ✗ ${c.id} ${c.label.padEnd(8)} filed ${c.filed.padEnd(6)} got ${ps.join(',').padEnd(18)} ${clip(c.title, 90)}`);
    }
  }
  const vs = flag('vs');
  if (!vs) return;
  const b = show(vs);
  // One score per case: the share of its reps answered right, tested per
  // class with the evals' own rank test. A win is one class separated better
  // and neither separated worse: polish outnumbers critical about four to
  // one, so a pooled test would reward filing everything medium.
  const caseScore = (ans: Answers, c: Case) => {
    const ps = ans.byCase.get(c.id) ?? [];
    return ps.length ? ps.filter((p) => right(c, p)).length / ps.length : undefined;
  };
  const both = cases.filter((c) => caseScore(a, c) !== undefined && caseScore(b, c) !== undefined);
  const mean = (xs: number[]) => xs.reduce((x, y) => x + y, 0) / (xs.length || 1);
  const sep = (cs: Case[]) => {
    const cur = cs.map((c) => caseScore(a, c)!);
    const prev = cs.map((c) => caseScore(b, c)!);
    const s = separate(cur, prev);
    return { s, text: `${mean(prev).toFixed(3)} → ${mean(cur).toFixed(3)}  ${s.kind === 'better' || s.kind === 'worse' ? `separated: ${s.kind} (p=${s.p.toFixed(4)})` : s.kind === 'too-few' ? 'too few samples' : `not separated (p=${(s as any).p.toFixed(4)})`}` };
  };
  for (const split of ['all', 'tune', 'held']) {
    const s = both.filter((c) => split === 'all' || c.split === split);
    const crit = sep(s.filter((c) => c.label === 'critical'));
    const pol = sep(s.filter((c) => c.label === 'polish'));
    const kinds = [crit.s.kind, pol.s.kind];
    const verdict = kinds.includes('worse') ? 'WORSE on a class' : kinds.includes('better') ? 'WIN' : 'no separated change';
    console.log(`${label} vs ${vs} [${split}], per case (share of reps right): ${verdict}`);
    console.log(`  critical (${s.filter((c) => c.label === 'critical').length})  ${crit.text}`);
    console.log(`  polish   (${s.filter((c) => c.label === 'polish').length})  ${pol.text}`);
  }
}

const cmd = argv[0];
if (cmd === 'build') build();
else if (cmd === 'run') await run();
else if (cmd === 'score') score();
else {
  console.error('usage: task-priority-create.ts build | run --label <name> --guidance <file> --model <id> [--reps 3] | score --runs <name> [--vs <name>] [--detail]');
  process.exit(1);
}
