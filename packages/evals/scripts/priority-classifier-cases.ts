#!/usr/bin/env bun
// Frozen classifier cases: sessions a person labelled by hand, each with the
// priority it belongs to or "new" (a one-off, or a priority that does not
// exist yet), replayed through the working tree's classifier
// (lib/priorityClassifier.ts) on the evals' key. Beside the golden-set replay
// (priorities-measure.ts --classifier), which scores placement over a window;
// these are single sessions the live classifier got wrong, frozen so a prompt
// or candidate change is measured on them before it ships.
//
//   bun packages/evals/scripts/priority-classifier-cases.ts --cases <file> [--runs 3] [--model <id>] [--out <file>]
//
// A cases file is real content and lives under EVALS_HOME (priority-classifier/), never in the repo. Its shape is
// CasesFile: per person and workspace, the open priorities as the classifier's candidates (with the tasks they link and
// their example sessions), and per case the session's asks as of their moments (priorityClassifierEval evalFacts). Each
// case is asked as live asks: at each moment in order until an answer files it. Cases do not see each other's filings.
//
// It reports two numbers, and a case table:
//   filed right      cases labelled pri-N whose replay files them there
//   one-offs kept    cases labelled "new" the replay leaves unfiled
// --runs N asks every case N times (the cheap model is not deterministic) and counts each run.

import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

import { modelCost, parseJsonBlock, postMessages, replyText } from '../../convex/convex/lib/anthropic';
import {
  PRIORITY_CLASSIFIER_MODEL,
  asksAgain,
  classifierPriorities,
  classifierRequest,
  parseClassifierReply,
  type ClassifierChoice,
  type ClassifierInput,
  type ClassifierSession,
  type ClassifierTask,
} from '../../convex/convex/lib/priorityClassifier';
import { ASKS_PER_SESSION } from '../../convex/convex/lib/priorityClassifierHook';
import { evalsApiKey } from '../src/adapters/apiCall';

export type CasePriority = Parameters<typeof classifierPriorities>[0][number];
export type CasesFile = {
  source: string;
  groups: Array<{
    person: string;
    workspace: string;
    tasks: ClassifierTask[];
    priorities: CasePriority[];
    cases: Array<{ id: string; expected: string; session: { title: string; asks: Array<{ trigger: string; session: ClassifierSession }> } }>;
  }>;
};

export type Ask = (input: ClassifierInput) => Promise<{ choice: ClassifierChoice | null; reason: string }>;
export type CaseRun = { id: string; title: string; expected: string; choice: string; right: boolean; asks: number; reason: string };

const label = (c: ClassifierChoice | null) => (c === null ? 'unreadable' : c === 'new' ? 'new' : c.priority);

/** Cases asked at once: each case's own asks stay in order. */
const CONCURRENCY = 8;

/** Every case once, as live asks it: each moment in order until an answer files it. In file order. */
export async function replayCases(file: CasesFile, ask: Ask): Promise<CaseRun[]> {
  const jobs = file.groups.flatMap((g) => {
    const priorities = classifierPriorities(g.priorities, new Map(g.tasks.map((t) => [t.short_id, t])));
    return g.cases.map((c) => async (): Promise<CaseRun> => {
      let choice: ClassifierChoice | null = null;
      let reason = '';
      let asks = 0;
      for (const a of c.session.asks.slice(0, ASKS_PER_SESSION)) {
        ({ choice, reason } = await ask({ person: g.person, priorities, session: a.session }));
        asks++;
        if (!asksAgain(choice)) break;
      }
      const got = label(choice);
      return { id: c.id, title: c.session.title, expected: c.expected, choice: got, right: got === c.expected || (c.expected === 'new' && got === 'unreadable'), asks, reason };
    });
  });
  const out: CaseRun[] = new Array(jobs.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, async () => {
    while (next < jobs.length) {
      const i = next++;
      out[i] = await jobs[i]();
    }
  }));
  return out;
}

/** Filed right over the cases labelled pri-N, one-offs kept over those labelled "new", across every run. */
export function scoreCases(runs: CaseRun[][]) {
  const all = runs.flat();
  const of = (rows: CaseRun[]) => ({ right: rows.filter((r) => r.right).length, of: rows.length });
  return { filed_right: of(all.filter((r) => r.expected !== 'new')), one_offs_kept: of(all.filter((r) => r.expected === 'new')) };
}

/** The classifier on the evals' key, as prod asks it: a failed call is retried, then answers nothing (null), as live records an error. `spent` is what its calls cost. */
export function classifierAsker(apiKey: string, model: string): { ask: Ask; spent: () => number } {
  let usd = 0;
  const ask: Ask = async (input) => {
    for (let attempt = 0; ; attempt++) {
      const res = await postMessages(classifierRequest(input, model), { apiKey });
      if (res?.ok) {
        const body = await res.json();
        usd += modelCost(model, body.usage);
        const json = parseJsonBlock(replyText(body));
        return { choice: parseClassifierReply(json, input), reason: String((json as { reason?: unknown })?.reason ?? '') };
      }
      if (attempt >= 3) return { choice: null, reason: `API ${res?.status ?? 'no reply'}` };
      await Bun.sleep(2_000 * (attempt + 1));
    }
  };
  return { ask, spent: () => usd };
}

async function main() {
  const arg = (name: string, fallback?: string) => {
    const i = process.argv.indexOf(`--${name}`);
    const v = i > 0 ? process.argv[i + 1] : fallback;
    if (v === undefined) throw new Error(`--${name} is required`);
    return v;
  };
  const file: CasesFile = JSON.parse(readFileSync(resolve(arg('cases').replace(/^~/, homedir())), 'utf8'));
  const key = evalsApiKey();
  if (!key) throw new Error('no evals API key: set CODECAST_EVALS_ANTHROPIC_KEY or the keychain item (./evals doctor)');
  const model = arg('model', PRIORITY_CLASSIFIER_MODEL);
  const { ask, spent } = classifierAsker(key, model);
  const runs: CaseRun[][] = [];
  for (let i = 0; i < Number(arg('runs', '1')); i++) runs.push(await replayCases(file, ask));
  const s = scoreCases(runs);
  const pct = (x: { right: number; of: number }) => `${x.right}/${x.of}${x.of ? ` (${Math.round((100 * x.right) / x.of)}%)` : ''}`;
  console.log(`${file.source} · ${model} · ${runs.length} run(s) · $${spent().toFixed(3)}`);
  console.log(`filed right    ${pct(s.filed_right)}`);
  console.log(`one-offs kept  ${pct(s.one_offs_kept)}`);
  for (const [i, r] of runs[0].entries()) {
    const got = runs.map((run) => run[i].choice).join(',');
    const mark = runs.every((run) => run[i].right) ? 'ok ' : runs.some((run) => run[i].right) ? '~  ' : 'MISS';
    console.log(`${mark} ${r.id.slice(0, 7)} ${r.expected.padEnd(8)} got ${got.padEnd(20)} ${r.title.slice(0, 50)}${mark === 'ok ' ? '' : `\n       ${r.reason}`}`);
  }
  if (process.argv.includes('--out')) writeFileSync(resolve(arg('out').replace(/^~/, homedir())), JSON.stringify({ model, score: s, runs, cost_usd: spent() }, null, 1));
}

if (import.meta.main) await main();
