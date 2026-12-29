import type { CheckResult, ConvoMessage } from '@platform/evals';

import { callItemId, priorityPassRequest, sameTitle, type PriorityPassInput } from '../../../../convex/convex/lib/priorityPass';
import { parsePriorityPassOutput } from '../../../../convex/convex/lib/priorityPassParse';
import { toConvoMessages } from '../../adapters/convo';
import { gate, type ReplayResult, type SurfaceImpl } from '../../surface';
import { captureFromFile, fileRefForm } from '../changesCommon';

// priority-pass: one pass over a person's list, through the request prod posts
// (priorityPassRequest) and prod's reader. A reply means what mergePriorities
// makes of it: a priority returned without its short_id is a new one, whatever
// its title. Four rules hold on every moment and are read from the reply,
// as given: no existing priority comes
// back as a second copy, a call the listener has starts nothing, and a priority
// its orchestrator runs is given no task and keeps its words, or gets new ones when they are due a rewrite.
// Code cannot tell whether a new priority that names a session took its result from a heard call all the
// same: a freeze with a heard call carries criteria for that, and the judge reads them. A label adds what
// this moment is for. Every check is a floor: a reply that breaks one fails, whatever else it keeps.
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
    const started = output.priorities.filter((p) => !p.short_id);
    const copyOf = (p: { title: string }) => priorities.find((x) => sameTitle(x.title) === sameTitle(p.title))?.short_id;
    const check = (id: string, ask: string, ok: boolean, evidence: string): CheckResult => ({ id, ask, weight: 1, score: ok ? 1 : 0, evidence, must: 1 });
    const checks: CheckResult[] = [];

    const copies = started.flatMap((p) => copyOf(p) ?? []);
    checks.push(check('no-second-copy', 'every existing priority it returns carries its short_id', !copies.length, copies.length ? `${copies.join(', ')} returned as new` : 'none copied'));
    if (snap.input.calls.some((c) => c.heard)) {
      // What a new priority may rest on here: a session of the person's, or an item of a call the listener lacks.
      const open = new Set(snap.input.calls.filter((c) => !c.heard).flatMap((c) => c.action_items.map((_, i) => callItemId(c, i))));
      const wrong = started.filter((p) => !copyOf(p) && !p.sessions.length && !p.calls?.some((id) => open.has(id)));
      const cited = started.filter((p) => p.calls?.length && !p.calls.some((id) => open.has(id)));
      const breach = [...new Set([...wrong, ...cited])];
      const named = started.map((p) => `"${p.title}" from ${[...p.sessions, ...(p.calls ?? [])].join(', ') || 'nothing named'}`).join('; ');
      checks.push(check('heard-call-not-cited', 'every priority it starts names a session or an item of a call the listener lacks, and cites no call it has', !breach.length, named || 'none started'));
    }
    for (const run of priorities.filter((p) => p.session_run)) {
      const p = output.priorities.find((x) => (x.short_id ?? copyOf(x)) === run.short_id);
      const wrong = p ? [...p.new_tasks.map((t) => `new task "${t.title}"`), ...(run.needs_rewrite || sameTitle(p.title) === sameTitle(run.title) ? [] : [`retitled "${p.title}"`]), ...(p.merges ?? []).map((m) => `merged ${m}`)] : [];
      checks.push(check(`left-to-its-session:${run.short_id}`, 'a priority its orchestrator runs is given no task, title or merge', !wrong.length, wrong.join('; ') || 'left alone'));
    }
    for (const due of priorities.filter((p) => p.needs_rewrite)) {
      const p = output.priorities.find((x) => x.short_id === due.short_id);
      checks.push(check(`rewritten:${due.short_id}`, 'a priority due a rewrite is returned with new words', !!p?.title.trim() && !!p.summary.trim() && p.summary !== due.summary, p ? `"${p.title}": ${p.summary}` : 'left out'));
    }
    for (const s of label?.starts ?? []) {
      const p = output.priorities.find((x) => x.sessions.includes(s));
      checks.push(check(`starts:${s}`, 'the session is filed under a new priority', !!p && !p.short_id && !copyOf(p), p ? `under ${p.short_id ?? `new "${p.title}"`}` : 'left unfiled'));
    }
    for (const [s, pri] of Object.entries(label?.files ?? {})) {
      const p = output.priorities.find((x) => x.sessions.includes(s));
      checks.push(check(`files:${s}`, `the session is filed under ${pri}`, !!p && p.short_id === pri, p ? `under ${p.short_id ?? `new "${p.title}"`}` : 'left unfiled'));
    }
    for (const item of label?.starts_from_call ?? []) {
      const p = output.priorities.find((x) => !x.short_id && !copyOf(x) && x.calls?.includes(item));
      checks.push(check(`starts-from:${item}`, 'a priority is started from the call item', !!p, p ? `"${p.title}"` : 'none'));
    }
    return checks;
  },

  describe: (snap: PriorityPassSnap): ConvoMessage[] => toConvoMessages([{ role: 'user', content: priorityPassRequest(snap.input).req.prompt, line: 1, timestamp: snap.input.now }]),

  // The input's own text marks what the listener has and what an orchestrator runs, and those marks are under test.
  // Dated by the window's start: a real input's clock can be past the freeze's second, and the judge is shown nothing after that.
  judgeMoment: (snap: PriorityPassSnap): ConvoMessage[] => toConvoMessages([{ role: 'user', content: JSON.stringify(snap.input), line: 1, timestamp: snap.input.window_start }]),

  productionReply: () => null,
};

export default impl;
