import type { CheckResult, ConvoMessage } from '@platform/evals';

import { lineOf, listenerPriorities, listenerRequest, parseListenerOutput, standingOf, type ListenerInput, type ListenerLine } from '../../../../convex/convex/lib/priorityListener';
import { toConvoMessages } from '../../adapters/convo';
import { gate, type ReplayResult, type SurfaceImpl } from '../../surface';
import { captureFromFile, fileRefForm } from '../changesCommon';

// priority-listener: one call read for one person, through the request prod
// posts (listenerRequest) and prod's reader (parseListenerOutput). The snapshot
// holds the priorities as rows, so where each stands is worked out by the
// product (standingOf), and what it tells the model is under test too.

export interface ListenerSnapPriority {
  short_id: string;
  title: string;
  summary: string;
  status: string;
  person_pos: number | null;
  ai_rank: number | null;
  done_when?: string;
  /** Its orchestrator, running or closed, and the state it last pinned. */
  session?: { running: boolean; pin: string };
}

export interface PriorityListenerSnap {
  person: string;
  call: { id: string; title: string };
  priorities: ListenerSnapPriority[];
  lines: ListenerLine[];
}

export interface PriorityListenerLabel {
  /** Lines that must be routed to a priority, by its short id. */
  routes?: Record<string, string[]>;
  /** Priorities the call says nothing new about: nothing is routed to them. */
  silent?: string[];
  /** Lines a priority must be started from. Without it, the reply must start none. */
  starts?: string[];
}

export const inputOf = (snap: PriorityListenerSnap): ListenerInput => ({
  person: snap.person,
  call: snap.call,
  priorities: listenerPriorities(snap.priorities as any[], (p: any) => standingOf(p, p.session?.running ? { thread_state: p.session.pin } : null)),
  lines: snap.lines,
});

const json = (text: string): unknown => {
  try { return JSON.parse(text); } catch { return null; }
};

const moment = (snap: PriorityListenerSnap): ConvoMessage[] =>
  toConvoMessages([{ role: 'user', content: `${JSON.stringify(snap.priorities, null, 1)}\n\n${snap.lines.map((l) => lineOf(l, snap.person)).join('\n')}`, line: 1, timestamp: 0 }]);

const impl: SurfaceImpl = {
  refForms: fileRefForm('priority-listener'),

  capture: async (ref) => captureFromFile('priority-listener', ref, `priority-listener@ takes a fixture, or a file: ${fileRefForm('priority-listener')}`, []),

  async replay(snap: PriorityListenerSnap, ctx) {
    const r = await ctx.call({ ...listenerRequest(inputOf(snap)), model: ctx.model });
    return { reply: r.text };
  },

  gates(_snap: PriorityListenerSnap, out) {
    const ok = !!json(out.calls[0]?.text ?? '');
    return [gate('parse', ok, ok ? 'a listener reply' : 'not JSON')];
  },

  checks(snap: PriorityListenerSnap, out, label?: PriorityListenerLabel): CheckResult[] {
    const reply = json(out.calls[0]?.text ?? '');
    if (!reply) return [];
    const { output } = parseListenerOutput(reply, inputOf(snap));
    const check = (id: string, ask: string, ok: boolean, evidence: string): CheckResult => ({ id, ask, weight: 1, score: ok ? 1 : 0, evidence, must: 1 });
    const routed = (id: string) => output.route.filter((r) => r.priority === id).flatMap((r) => r.lines);
    const checks: CheckResult[] = [];
    for (const [id, lines] of Object.entries(label?.routes ?? {})) {
      checks.push(check(`routes:${id}`, `${id} is given ${lines.join(', ')}`, lines.every((l) => routed(id).includes(l)), routed(id).join(', ') || 'nothing routed'));
    }
    for (const id of label?.silent ?? []) checks.push(check(`silent:${id}`, `nothing new was said about ${id}, so nothing is routed to it`, !routed(id).length, routed(id).join(', ') || 'nothing routed'));
    const starts = output.start.flatMap((s) => s.lines);
    const want = label?.starts ?? [];
    checks.push(want.length
      ? check('starts', `a priority starts from ${want.join(', ')}`, want.every((l) => starts.includes(l)), output.start.map((s) => s.title).join('; ') || 'none started')
      : check('starts-none', 'no priority starts', !output.start.length, output.start.map((s) => s.title).join('; ') || 'none started'));
    return checks;
  },

  describe: moment,

  productionReply: () => null,
};

export default impl;
