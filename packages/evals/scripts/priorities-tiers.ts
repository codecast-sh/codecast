#!/usr/bin/env bun
// Grades how the priorities pass (packages/convex/convex/lib/priorityPass.ts)
// sorts the work under each priority into its critical path and polish, against
// labels of what each task and session really was (ct-109xxx, phase 1 of the
// tier tuning). The pass is played forward by priorities-forward.ts; this reads
// what it held at the end of the window.
//
//   bun packages/evals/scripts/priorities-tiers.ts build
//       Assembles cases.json from the per-priority labels (labels/<pri>.json, one per priority, written to
//       LABELING.md) and Jason's answers (answers.json, which override a label: {"pri-182/ct-99049": "polish",
//       "pri-182/done_at": "2026-11-22T18:00Z"}). Every third priority of each workspace, in id order, is held out.
//   bun packages/evals/scripts/priorities-tiers.ts replay --label <name> [--reps 5] [--system-file <path>]
//       Plays the pass forward over the fixed window (2026-11-01 to 2026-12-11, once a day as live runs it) in
//       both workspaces the cases come from, --reps times in parallel, into runs/<name>/<rep>/<workspace>, with each
//       task's own priority laid over the cached inputs (raw/tasks: the deployed passInputs may not carry it).
//       Needs the evals key: run it under `cast vault run` (see priorities-forward.ts --local). A killed run resumes.
//   bun packages/evals/scripts/priorities-tiers.ts score --runs <name> [--vs <name>] [--split tune|held|all]
//       [--min-confidence low|medium|high] [--units task|all] [--detail]
//       Scores every rep of a run (each subdirectory holding replays) against the cases, tasks only by default
//       (--units all adds loose sessions; see UnitScope). A linked task is critical when the pass left its own
//       priority urgent or high (pl-1199): precision and recall of
//       the critical path over the units the pass filed under the matching priority, how far it inflates the
//       critical path, and whether each priority's done date lands where its labeled critical path finished.
//       With --vs, the claim: critical F1 separated better than the other run at p <= 0.05 (5+ reps a side,
//       the evals' separation rule), with the on-time rate not separated worse.
//
// Everything here is real content: cases, labels, answers and runs live in EVALS_HOME/priority-tiers
// (CODECAST_EVALS_HOME, default ~/.local/share/codecast/evals), never in the repo.

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { separate, type Separation } from '@platform/evals/analysis';

import type { PassPriority } from '../../convex/convex/lib/priorityPass';
import { REPO_ROOT, evalsHome } from '../src/paths';
import type { Replay } from './priorities-forward';

const DAY = 86_400_000;
export const WINDOW = { from: '2026-11-01', to: '2026-12-11' } as const;
const WINDOW_END = Date.parse(`${WINDOW.to}T00:00:00Z`) + DAY;
/** The replays the cases were labeled for: Jason's personal workspace and the Codecast team. */
const WORKSPACES = [
  { name: 'codecast', scope: 'team:k97cxdv2nqef5wfm26jvrxf6fd84a30y' },
  { name: 'personal', scope: 'personal' },
] as const;
const USER = 'jasoncbenn@gmail.com';
const SNAPSHOTS = '2026-11-08,2026-11-15,2026-11-22,2026-11-29,2026-12-06,2026-12-12';
/** A done date this far after the labeled one is still on time: the pass runs once a day and closes a step on the run after it finished. */
export const LATE_GRACE_MS = 2 * DAY;
/** A done date this far before the labeled one is still on time (a labeled time is read off pins and messages, to the hour at best). */
export const EARLY_GRACE_MS = DAY;

export type Tier = 'critical' | 'polish';
export type Label = Tier | 'unsure';
export type Confidence = 'low' | 'medium' | 'high';
const CONFIDENCE_RANK: Record<Confidence, number> = { low: 0, medium: 1, high: 2 };

/** One labeled unit: a task (with the sessions that worked it) or a session that had no task. */
export type TaskPriority = 'urgent' | 'high' | 'medium' | 'low' | 'none';
/**
 * A task's own priority as it stood when the cases were built, and whether a person chose it (pl-1199): a task a
 * person created, or one whose priority was edited after creation. An agent's create-time priority is a default the
 * pass may set; only a person's choice must stand.
 */
export type TaskFacts = { priority: TaskPriority; preset: boolean; closed_at: number | null };
export type CaseUnit = { kind: 'task' | 'session'; id: string; sessions: string[]; label: Label; confidence: Confidence; evidence_kind: 'words' | 'behavior' | 'inference'; evidence: string; answered?: boolean; task?: TaskFacts };

/** The critical path in the coming design: a task is on it when its own priority is urgent or high. */
export const isCritical = (priority: TaskPriority | null | undefined) => priority === 'urgent' || priority === 'high';

/** A task record (cast task show --json) as TaskFacts. */
export function taskFacts(t: { priority?: string | null; source?: string | null; history?: unknown; closed_at?: number | null }): TaskFacts {
  const history = typeof t.history === 'string' ? t.history : JSON.stringify(t.history ?? '');
  const edited = /'field': 'priority'|"field":\s*"priority"/.test(history);
  return { priority: (t.priority ?? 'none') as TaskPriority, preset: t.source === 'human' || edited, closed_at: t.closed_at ?? null };
}

/**
 * The tasks whose priority someone set that a pass changed: it must leave every preset priority as it stands.
 * `proposed` is the priority the pass would write on each task it touched, by task id.
 */
export function presetOverrides(cases: Case[], proposed: Map<string, TaskPriority>): Array<{ task: string; was: TaskPriority; proposed: TaskPriority }> {
  const out: Array<{ task: string; was: TaskPriority; proposed: TaskPriority }> = [];
  for (const c of cases) for (const u of c.units) {
    const next = proposed.get(u.id);
    if (u.kind === 'task' && u.task?.preset && next !== undefined && next !== u.task.priority) out.push({ task: u.id, was: u.task.priority, proposed: next });
  }
  return out;
}

/** How well the task priorities people and agents set at creation pick out the labeled critical path, with no pass at all. */
export function presetBaseline(cases: Case[]) {
  let tp = 0, fp = 0, fn = 0, n = 0;
  for (const c of cases) for (const u of c.units) {
    if (u.kind !== 'task' || !u.task || u.label === 'unsure') continue;
    n++;
    const pred = isCritical(u.task.priority);
    if (u.label === 'critical') pred ? tp++ : fn++;
    else if (pred) fp++;
  }
  return { tasks: n, precision: ratio(tp, tp + fp), recall: ratio(tp, tp + fn) };
}
export type Case = { id: string; workspace: string; title: string; core: string; gold_done_at: number | null; done_confidence: Confidence; split: 'tune' | 'held'; units: CaseUnit[] };
export type Cases = { built_at: string; window: typeof WINDOW; cases: Case[] };

const home = () => join(evalsHome(), 'priority-tiers');

// ---------------------------------------------------------------- the cases

type LabelFile = { priority: string; workspace: string; title: string; core: string; core_ship?: unknown; gold_done_at: string | null; done_confidence: Confidence; units: Array<Omit<CaseUnit, 'answered'> & { sessions?: string[] }>; questions?: unknown[] };

/** The cases from the label files and Jason's answers; every third priority per workspace, in id order, is held out. */
export function buildCases(labels: LabelFile[], answers: Record<string, string>): Case[] {
  const num = (id: string) => Number(id.replace(/^pri-/, ''));
  const sorted = [...labels].sort((a, b) => a.workspace.localeCompare(b.workspace) || num(a.priority) - num(b.priority));
  const seen = new Map<string, number>();
  return sorted.map((l) => {
    const i = seen.get(l.workspace) ?? 0;
    seen.set(l.workspace, i + 1);
    const done = answers[`${l.priority}/done_at`] ?? l.gold_done_at;
    return {
      id: l.priority, workspace: l.workspace, title: l.title, core: l.core,
      gold_done_at: done ? Date.parse(done) : null, done_confidence: answers[`${l.priority}/done_at`] ? 'high' : l.done_confidence,
      split: i % 3 === 2 ? 'held' : 'tune',
      units: l.units.map((u) => {
        const answer = answers[`${l.priority}/${u.id}`];
        return answer ? { ...u, sessions: u.sessions ?? [], label: answer as Label, confidence: 'high' as const, evidence_kind: 'words' as const, evidence: `Jason answered: ${answer}`, answered: true } : { ...u, sessions: u.sessions ?? [] };
      }),
    };
  });
}

function build() {
  const dir = join(home(), 'labels');
  const labels = readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as LabelFile);
  const answersFile = join(home(), 'answers.json');
  const answers = existsSync(answersFile) ? (JSON.parse(readFileSync(answersFile, 'utf8')) as Record<string, string>) : {};
  const cases = buildCases(labels, answers);
  const tasksDir = join(home(), 'raw', 'tasks');
  for (const c of cases) for (const u of c.units) {
    const file = join(tasksDir, `${u.id}.json`);
    if (u.kind === 'task' && existsSync(file) && statSync(file).size) {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      u.task = taskFacts(raw.task ?? raw);
    }
  }
  const out: Cases = { built_at: new Date().toISOString(), window: WINDOW, cases };
  writeFileSync(join(home(), 'cases.json'), JSON.stringify(out, null, 1));
  const count = (pred: (u: CaseUnit) => boolean) => cases.reduce((n, c) => n + c.units.filter(pred).length, 0);
  console.log(`${cases.length} priorities (${cases.filter((c) => c.split === 'held').length} held out), ${count(() => true)} units: ${count((u) => u.label === 'critical')} critical, ${count((u) => u.label === 'polish')} polish, ${count((u) => u.label === 'unsure')} unsure; ${Object.keys(answers).length} answers applied → ${join(home(), 'cases.json')}`);
}

// ---------------------------------------------------------------- what the pass held

/** Whether a session id the pass holds (a full conversation id) is the labeled one (its short id). */
const sameSession = (held: string, labeled: string) => held === labeled || held.startsWith(labeled);

/**
 * The tier a priority gives one unit, or null when it does not hold the unit (pl-1199: no milestones). A task the
 * priority links is critical when its own priority is urgent or high. A task the priority holds only through a
 * session that worked it, and a loose session, are polish: only linked tasks make the critical path.
 */
export function unitTier(p: PassPriority, unit: Pick<CaseUnit, 'kind' | 'id' | 'sessions'>): Tier | null {
  const filed = (id: string) => p.sessions.some((s) => sameSession(s.id, id));
  if (unit.kind === 'session') return filed(unit.id) ? 'polish' : null;
  const linked = p.tasks.find((t) => t.short_id === unit.id);
  if (linked) return isCritical(linked.priority as TaskPriority | undefined) ? 'critical' : 'polish';
  return unit.sessions.some(filed) ? 'polish' : null;
}

/** The replay priority that holds the most of a case's units, with the tier it gives each. */
export function matchCase(c: Case, priorities: PassPriority[]) {
  let best: { p: PassPriority; tiers: Array<Tier | null>; held: number } | null = null;
  for (const p of priorities) {
    const tiers = c.units.map((u) => unitTier(p, u));
    const held = tiers.filter(Boolean).length;
    if (held && (!best || held > best.held)) best = { p, tiers, held };
  }
  return best;
}

/**
 * When a done priority finished: when the last of its critical tasks closed (the replay holds no done time, and
 * the pass cannot finish a priority itself: its critical tasks do). Null when it is not done, or no critical task's
 * close time is known.
 */
export function producedDoneAt(p: PassPriority, closedAt: Map<string, number>): number | null {
  if (p.status !== 'done') return null;
  const times = p.tasks.filter((t) => isCritical(t.priority as TaskPriority | undefined)).map((t) => closedAt.get(t.short_id)).filter((t): t is number => t !== undefined);
  return times.length ? Math.max(...times) : null;
}

export type DoneVerdict = 'on_time' | 'early' | 'late' | 'still_open' | 'false_done' | 'open_ok';

/** Where the pass's done date lands against the labeled one. */
export function doneVerdict(gold: number | null, produced: number | null): { verdict: DoneVerdict; lag_days: number | null } {
  if (gold === null) return produced === null ? { verdict: 'open_ok', lag_days: null } : { verdict: 'false_done', lag_days: null };
  // Still open at the window's end: late by at least the rest of the window.
  if (produced === null) return { verdict: 'still_open', lag_days: (WINDOW_END - gold) / DAY };
  const lag = produced - gold;
  return { verdict: lag > LATE_GRACE_MS ? 'late' : lag < -EARLY_GRACE_MS ? 'early' : 'on_time', lag_days: lag / DAY };
}

/**
 * Which units are graded. "task" (the default) grades tasks only: milestones are going away and the critical path
 * becomes each task's own priority (urgent/high critical), so a session carries no tier of its own and a loose session
 * is never on the critical path. "all" adds the loose sessions, which only today's milestone pass tiers.
 */
export type UnitScope = 'task' | 'all';

/** done and lag_days are its group's (see DoneGroup); null for a case the pass never filed. */
export type CaseScore = { id: string; workspace: string; split: string; matched: string | null; tp: number; fp: number; fn: number; tn: number; unplaced: number; labeled: number; gold_done_at: number | null; produced_done_at: number | null; done: DoneVerdict | null; lag_days: number | null };

/**
 * The done date is graded per priority the pass made, not per case: today's prompt makes wider priorities than the
 * labeled ones (one of its priorities can hold several cases), and it can only be done once all of them are. So a
 * group's labeled done date is its members' latest, and open if any member is open.
 */
export type DoneGroup = { key: string; members: string[]; verdict: DoneVerdict; lag_days: number | null };

export function doneGroups(per: CaseScore[]): DoneGroup[] {
  const by = new Map<string, CaseScore[]>();
  for (const c of per) if (c.matched) by.set(`${c.workspace}:${c.matched}`, [...(by.get(`${c.workspace}:${c.matched}`) ?? []), c]);
  return [...by].map(([key, members]) => {
    const gold = members.some((c) => c.gold_done_at === null) ? null : Math.max(...members.map((c) => c.gold_done_at!));
    const { verdict, lag_days } = doneVerdict(gold, members[0]!.produced_done_at);
    for (const c of members) Object.assign(c, { done: verdict, lag_days });
    return { key, members: members.map((c) => c.id), verdict, lag_days };
  });
}

export function scoreCase(c: Case, priorities: PassPriority[], closedAt: Map<string, number>, minConfidence: Confidence, units: UnitScope = 'task'): CaseScore {
  const graded = c.units.map((u, i) => ({ u, i })).filter(({ u }) => u.label !== 'unsure' && CONFIDENCE_RANK[u.confidence] >= CONFIDENCE_RANK[minConfidence] && (units === 'all' || u.kind === 'task'));
  const m = matchCase(c, priorities);
  const s: CaseScore = { id: c.id, workspace: c.workspace, split: c.split, matched: m?.p.short_id ?? null, tp: 0, fp: 0, fn: 0, tn: 0, unplaced: 0, labeled: graded.length, gold_done_at: c.gold_done_at, produced_done_at: null, done: null, lag_days: null };
  for (const { u, i } of graded) {
    const t = m?.tiers[i] ?? null;
    if (!t) s.unplaced++;
    else if (u.label === 'critical') t === 'critical' ? s.tp++ : s.fn++;
    else t === 'critical' ? s.fp++ : s.tn++;
  }
  s.produced_done_at = m ? producedDoneAt(m.p, closedAt) : null;
  return s;
}

export type RepScore = { rep: string; cases: number; matched: number; groups: DoneGroup[]; /** Critical tasks the pass made (pt-N), which no label grades. */ made_critical?: number; precision: number | null; recall: number | null; f1: number | null; inflation: number | null; coverage: number | null; on_time_rate: number | null; done: Record<DoneVerdict, number>; mean_abs_lag_days: number | null; per_case: CaseScore[] };

const ratio = (a: number, b: number) => (b ? a / b : null);

export function aggregate(rep: string, per: CaseScore[], groups: DoneGroup[]): RepScore {
  const sum = (k: 'tp' | 'fp' | 'fn' | 'tn' | 'unplaced' | 'labeled') => per.reduce((n, c) => n + c[k], 0);
  const tp = sum('tp'), fp = sum('fp'), fn = sum('fn');
  const precision = ratio(tp, tp + fp), recall = ratio(tp, tp + fn);
  const done = { on_time: 0, early: 0, late: 0, still_open: 0, false_done: 0, open_ok: 0 } as Record<DoneVerdict, number>;
  for (const g of groups) done[g.verdict]++;
  const lags = groups.filter((g) => g.lag_days !== null).map((g) => Math.abs(g.lag_days!));
  return {
    rep, cases: per.length, matched: per.filter((c) => c.matched).length, groups, precision, recall,
    f1: precision !== null && recall !== null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : null,
    // How many times more units the pass put on the critical path than belong there.
    inflation: ratio(tp + fp, tp + fn),
    coverage: ratio(sum('labeled') - sum('unplaced'), sum('labeled')),
    on_time_rate: ratio(done.on_time + done.open_ok, groups.length),
    done, mean_abs_lag_days: lags.length ? lags.reduce((a, b) => a + b, 0) / lags.length : null, per_case: per,
  };
}

/** A rep is a directory holding one replay per workspace (its own replay.json, or subdirectories with one each). */
function repReplays(dir: string): Array<{ dir: string; replay: Replay }> {
  const dirs = existsSync(join(dir, 'replay.json')) ? [dir] : readdirSync(dir).map((d) => join(dir, d)).filter((d) => existsSync(join(d, 'replay.json')));
  return dirs.map((d) => ({ dir: d, replay: JSON.parse(readFileSync(join(d, 'replay.json'), 'utf8')) as Replay }));
}

/** When each task closed, from the task records the cases were built with (raw/tasks). */
function closedAtOf(): Map<string, number> {
  const dir = join(home(), 'raw', 'tasks');
  const out = new Map<string, number>();
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const text = readFileSync(join(dir, name), 'utf8');
    if (!text.trim()) continue;
    const raw = JSON.parse(text);
    const t = raw.task ?? raw;
    if (t.closed_at) out.set(name.slice(0, -5), t.closed_at);
  }
  return out;
}

const workspaceOf = (scope: string) => (scope.startsWith('user:') || scope === 'personal' ? 'personal' : 'codecast');

export function scoreRep(rep: string, replays: Array<{ dir: string; replay: Replay }>, cases: Case[], closedAt: Map<string, number>, minConfidence: Confidence, units: UnitScope = 'task'): RepScore {
  const per: CaseScore[] = [];
  const groups: DoneGroup[] = [];
  let made = 0;
  for (const { replay } of replays) {
    for (const w of replay.workspaces) {
      const ws = workspaceOf(w.workspace);
      const priorities = w.state?.priorities ?? [];
      // Critical tasks the pass made itself: no label grades them, so they are counted on their own.
      made += priorities.reduce((n, p) => n + p.tasks.filter((t) => t.short_id.startsWith('pt-') && isCritical(t.priority as TaskPriority | undefined)).length, 0);
      const here = cases.filter((x) => x.workspace === ws).map((c) => scoreCase(c, priorities, closedAt, minConfidence, units));
      groups.push(...doneGroups(here));
      per.push(...here);
    }
  }
  return { ...aggregate(rep, per, groups), made_critical: made };
}

// ---------------------------------------------------------------- the report

const f2 = (n: number | null | undefined) => (n === null || n === undefined ? '  -  ' : n.toFixed(2));
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const sd = (xs: number[]) => (xs.length > 1 ? Math.sqrt(xs.reduce((a, b) => a + (b - mean(xs)) ** 2, 0) / (xs.length - 1)) : 0);
const METRICS = ['f1', 'precision', 'recall', 'inflation', 'coverage', 'made_critical', 'on_time_rate', 'mean_abs_lag_days'] as const;

function scoreRun(name: string, cases: Case[], minConfidence: Confidence, units: UnitScope): RepScore[] {
  const root = join(home(), 'runs', name);
  if (!existsSync(root)) throw new Error(`no run ${root}`);
  const reps = existsSync(join(root, 'replay.json')) ? [root] : readdirSync(root).map((d) => join(root, d)).filter((d) => statSync(d).isDirectory() && repReplays(d).length);
  const closedAt = closedAtOf();
  return reps.map((d) => scoreRep(d.slice(root.length + 1) || name, repReplays(d), cases, closedAt, minConfidence, units));
}

function printRun(name: string, reps: RepScore[], detail: boolean) {
  console.log(`\n${name}: ${reps.length} rep${reps.length === 1 ? '' : 's'}`);
  console.log(`  rep      F1    prec  recall  infl  cover  filed  made  on-time  |lag|d  done per pass priority: on_time/early/late/still_open/false_done/open_ok`);
  for (const r of reps) console.log(`  ${r.rep.padEnd(7)} ${f2(r.f1)}  ${f2(r.precision)}  ${f2(r.recall)}   ${f2(r.inflation)}  ${f2(r.coverage)}  ${r.matched}/${r.cases}  ${String(r.made_critical ?? '-').padStart(4)}   ${f2(r.on_time_rate)}   ${f2(r.mean_abs_lag_days)}   ${Object.values(r.done).join('/')} of ${r.groups.length}`);
  const line = METRICS.map((k) => {
    const xs = reps.map((r) => r[k]).filter((x): x is number => x !== null);
    return xs.length ? `${k} ${mean(xs).toFixed(3)} ± ${sd(xs).toFixed(3)}` : `${k} -`;
  });
  console.log(`  mean ± sd: ${line.join(' · ')}`);
  if (!detail) return;
  console.log(`  per priority (mean over reps): id  split  matched-in  P  R  done-verdicts  lag`);
  const ids = [...new Set(reps.flatMap((r) => r.per_case.map((c) => c.id)))];
  for (const id of ids) {
    const rows = reps.map((r) => r.per_case.find((c) => c.id === id)!).filter(Boolean);
    const p = rows.map((c) => ratio(c.tp, c.tp + c.fp)).filter((x): x is number => x !== null);
    const rc = rows.map((c) => ratio(c.tp, c.tp + c.fn)).filter((x): x is number => x !== null);
    const lag = rows.map((c) => c.lag_days).filter((x): x is number => x !== null);
    console.log(`    ${id.padEnd(8)} ${rows[0]!.split.padEnd(5)} ${rows.filter((c) => c.matched).length}/${rows.length}  P ${p.length ? mean(p).toFixed(2) : ' - '}  R ${rc.length ? mean(rc).toFixed(2) : ' - '}  ${rows.map((c) => (c.matched ? `${c.matched}:${c.done}` : 'unfiled')).join(',')}  ${lag.length ? mean(lag).toFixed(1) : '-'}`);
  }
}

const sepText = (s: Separation) => (s.kind === 'better' || s.kind === 'worse' ? `separated: ${s.kind} (p=${s.p.toFixed(4)})` : s.kind === 'too-few' ? 'too few reps to separate (5 a side)' : `not separated (p=${s.p.toFixed(3)})`);

function score(arg: (name: string, fallback?: string) => string) {
  const all = (JSON.parse(readFileSync(join(home(), 'cases.json'), 'utf8')) as Cases).cases;
  const split = arg('split', 'tune');
  const cases = split === 'all' ? all : all.filter((c) => c.split === split);
  const minConfidence = arg('min-confidence', 'low') as Confidence;
  if (!(minConfidence in CONFIDENCE_RANK)) throw new Error('--min-confidence is low, medium or high');
  const units = arg('units', 'task') as UnitScope;
  if (units !== 'task' && units !== 'all') throw new Error('--units is task or all');
  console.log(`${cases.length} cases (${split}), ${units === 'task' ? 'tasks' : 'tasks and loose sessions'} at ${minConfidence} confidence or above`);
  const preset = presetBaseline(cases);
  console.log(`task priority as set at creation, no pass: precision ${f2(preset.precision)}, recall ${f2(preset.recall)} over ${preset.tasks} tasks; ${cases.reduce((n, c) => n + c.units.filter((u) => u.task?.preset).length, 0)} tasks hold a priority a person chose, which the pass must leave alone`);
  const detail = process.argv.includes('--detail');
  const base = scoreRun(arg('runs'), cases, minConfidence, units);
  printRun(arg('runs'), base, detail);
  if (!process.argv.includes('--vs')) return;
  const other = scoreRun(arg('vs'), cases, minConfidence, units);
  printRun(arg('vs'), other, detail);
  const vals = (reps: RepScore[], k: 'f1' | 'on_time_rate') => reps.map((r) => r[k]).filter((x): x is number => x !== null);
  const f1 = separate(vals(base, 'f1'), vals(other, 'f1'));
  const onTime = separate(vals(base, 'on_time_rate'), vals(other, 'on_time_rate'));
  console.log(`\n${arg('runs')} against ${arg('vs')}: critical F1 ${sepText(f1)}; on-time ${sepText(onTime)}`);
  console.log(f1.kind === 'better' && onTime.kind !== 'worse' ? `claim: ${arg('runs')} sorts the critical path better.` : 'no claim.');
}

// ---------------------------------------------------------------- the replays

async function replays(arg: (name: string, fallback?: string) => string) {
  const label = arg('label');
  const reps = Number(arg('reps', '5'));
  const systemFile = process.argv.includes('--system-file') ? arg('system-file') : null;
  const jobs: Array<Promise<number>> = [];
  for (let i = 0; i < reps; i++) {
    for (const w of WORKSPACES) {
      const out = join(home(), 'runs', label, String.fromCharCode(97 + i), w.name);
      mkdirSync(out, { recursive: true });
      const cmd = ['bun', join(REPO_ROOT, 'packages/evals/scripts/priorities-forward.ts'), 'replay', '--user', USER, '--workspace', w.scope, '--from', WINDOW.from, '--to', WINDOW.to, '--every', '1440', '--snapshots', SNAPSHOTS, '--local', '--task-facts', join(home(), 'raw', 'tasks'), '--out', out, ...(systemFile ? ['--system-file', systemFile] : [])];
      const log = Bun.file(join(out, 'replay.log'));
      jobs.push(Bun.spawn(cmd, { stdout: log, stderr: log, env: process.env }).exited);
    }
  }
  console.error(`${jobs.length} replays running under ${join(home(), 'runs', label)} (each logs to its replay.log)`);
  const codes = await Promise.all(jobs);
  const failed = codes.filter((c) => c !== 0).length;
  console.error(failed ? `${failed} replay(s) failed: read their replay.log, then rerun the same command to resume` : 'all replays done');
  if (failed) process.exit(1);
}

if (import.meta.main) {
  const [cmd] = process.argv.slice(2);
  const arg = (name: string, fallback?: string) => {
    const i = process.argv.indexOf(`--${name}`);
    if (i >= 0 && process.argv[i + 1] !== undefined) return process.argv[i + 1]!;
    if (fallback !== undefined) return fallback;
    throw new Error(`--${name} is required`);
  };
  if (cmd === 'build') build();
  else if (cmd === 'replay') await replays(arg);
  else if (cmd === 'score') score(arg);
  else throw new Error('usage: priorities-tiers.ts build | replay --label <name> | score --runs <name> [--vs <name>]');
}
