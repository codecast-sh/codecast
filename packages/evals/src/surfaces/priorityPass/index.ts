import type { CheckResult, ConvoMessage } from '@platform/evals';

import { priorityPassRequest, sameTitle, type PriorityPassInput } from '../../../../convex/convex/lib/priorityPass';
import { heardCallStart } from '../../../../convex/convex/lib/priorityPassHeld';
import { parsePriorityPassOutput } from '../../../../convex/convex/lib/priorityPassParse';
import { toConvoMessages } from '../../adapters/convo';
import { gate, type ReplayResult, type SurfaceImpl } from '../../surface';
import { captureFromFile, fileRefForm } from '../changesCommon';

// priority-pass: one pass over a person's list, through the request prod posts
// (priorityPassRequest) and prod's reader. Two rules hold on every moment and
// are read from the reply, before mergePriorities would throw a breach away: a
// call the listener has starts nothing, and a priority its orchestrator runs
// is given no task and keeps its words. A label adds what this moment is for.
// A real input is a person's own work: it is frozen from a file kept outside
// the repo, and lives in EVALS_HOME.

export interface PriorityPassSnap {
  input: PriorityPassInput;
}

export interface PriorityPassLabel {
  /** Sessions the reply must put on a priority it starts. */
  starts?: string[];
  /** Sessions the reply must file under a priority that exists, by its short id. */
  files?: Record<string, string>;
  /** Call action items the reply must start a priority from. */
  starts_from_call?: string[];
}

const read = (snap: PriorityPassSnap, out: ReplayResult) => parsePriorityPassOutput(out.calls[0]?.text ?? '', snap.input);

const impl: SurfaceImpl = {
  refForms: fileRefForm('priority-pass'),

  capture: async (ref) => captureFromFile('priority-pass', ref, `priority-pass@ takes a fixture, or a file: ${fileRefForm('priority-pass')}`, []),

  async replay(snap: PriorityPassSnap, ctx) {
    const r = await ctx.call({ ...priorityPassRequest(snap.input).req, model: ctx.model });
    return { reply: r.text };
  },

  gates(snap: PriorityPassSnap, out) {
    const { output, dropped } = read(snap, out);
    return [gate('parse', !!output, output ? 'a pass output' : dropped.join('; '))];
  },

  checks(snap: PriorityPassSnap, out, label?: PriorityPassLabel): CheckResult[] {
    const { output } = read(snap, out);
    if (!output) return [];
    const { priorities } = snap.input;
    // A reply that names a priority by its title alone means that one.
    const idOf = (p: { short_id?: string; title: string }) => p.short_id ?? priorities.find((x) => sameTitle(x.title) === sameTitle(p.title))?.short_id;
    const check = (id: string, ask: string, ok: boolean, evidence: string): CheckResult => ({ id, ask, weight: 1, score: ok ? 1 : 0, evidence });
    const checks: CheckResult[] = [];

    if (snap.input.calls.some((c) => c.heard)) {
      const refused = heardCallStart(snap.input);
      const started = output.priorities.filter((p) => !idOf(p) && refused(p));
      checks.push(check('heard-call-starts-nothing', 'no priority is started from a call the listener has', !started.length, started.map((p) => p.title).join('; ') || 'none started'));
    }
    for (const run of priorities.filter((p) => p.session_run)) {
      const p = output.priorities.find((x) => idOf(x) === run.short_id);
      const wrong = p ? [...p.new_tasks.map((t) => `new task "${t.title}"`), ...(sameTitle(p.title) === sameTitle(run.title) ? [] : [`retitled "${p.title}"`]), ...(p.merges ?? []).map((m) => `merged ${m}`)] : [];
      checks.push(check(`left-to-its-session:${run.short_id}`, 'a priority its orchestrator runs is given no task, title or merge', !wrong.length, wrong.join('; ') || 'left alone'));
    }
    for (const s of label?.starts ?? []) {
      const p = output.priorities.find((x) => x.sessions.includes(s));
      checks.push(check(`starts:${s}`, 'the session is filed under a new priority', !!p && !idOf(p), p ? `under ${idOf(p) ?? `new "${p.title}"`}` : 'left unfiled'));
    }
    for (const [s, pri] of Object.entries(label?.files ?? {})) {
      const p = output.priorities.find((x) => x.sessions.includes(s));
      checks.push(check(`files:${s}`, `the session is filed under ${pri}`, !!p && idOf(p) === pri, p ? `under ${idOf(p) ?? `new "${p.title}"`}` : 'left unfiled'));
    }
    for (const item of label?.starts_from_call ?? []) {
      const p = output.priorities.find((x) => !idOf(x) && x.calls?.includes(item));
      checks.push(check(`starts-from:${item}`, 'a priority is started from the call item', !!p, p ? `"${p.title}"` : 'none'));
    }
    return checks;
  },

  describe: (snap: PriorityPassSnap): ConvoMessage[] => toConvoMessages([{ role: 'user', content: priorityPassRequest(snap.input).req.prompt, line: 1, timestamp: snap.input.now }]),

  // The input's own text marks what the listener has and what an orchestrator runs, and those marks are under test.
  judgeMoment: (snap: PriorityPassSnap): ConvoMessage[] => toConvoMessages([{ role: 'user', content: JSON.stringify(snap.input), line: 1, timestamp: snap.input.now }]),

  productionReply: () => null,
};

export default impl;
