import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { mergePriorities, priorityPassRequest } from '../../../../convex/convex/lib/priorityPass';
import { parsePriorityPassOutput } from '../../../../convex/convex/lib/priorityPassParse';
import type { ReplayResult, SurfaceRequest } from '../../surface';
import impl, { type PriorityPassLabel, type PriorityPassSnap } from './index';

const fixture = (name: string) => JSON.parse(readFileSync(join(import.meta.dir, '../../../fixtures/priority-pass', `${name}.json`), 'utf8')) as { snapshot: PriorityPassSnap; label: PriorityPassLabel };
const row = (over: Record<string, unknown>) => ({ title: 'Trusted evals', summary: 's', status: 'active', serves: null, rank: 1, sessions: [], tasks: [], plans: [], new_tasks: [], ...over });
const reply = (...priorities: unknown[]) => ({ reply: '', calls: [{ text: JSON.stringify({ priorities, unassigned: [] }) }], agents: [] }) as unknown as ReplayResult;
const failed = (name: string, ...priorities: unknown[]) => {
  const { snapshot, label } = fixture(name);
  return impl.checks!(snapshot, reply(...priorities), label).filter((c) => c.score === 0).map((c) => c.id);
};
const evals = row({ short_id: 'pri-1', sessions: ['jx7aaaa'] });

describe('priority-pass', () => {
  test("posts prod's own request", async () => {
    const { snapshot } = fixture('heard-call');
    const sent: SurfaceRequest[] = [];
    await impl.replay(snapshot, { model: 'm', call: async (r: SurfaceRequest) => (sent.push(r), { text: '{}' }) } as never);
    expect(sent).toEqual([{ ...priorityPassRequest(snapshot.input).req, model: 'm' }]);
  });

  test('an existing priority returned without its short_id is the second copy prod would make of it', () => {
    expect(failed('heard-call', evals)).toEqual([]);
    expect(failed('heard-call', row({ short_id: null, sessions: ['jx7aaaa'] }))).toContain('no-second-copy');
    const { snapshot } = fixture('heard-call');
    const { output } = parsePriorityPassOutput({ priorities: [row({ short_id: null, sessions: ['jx7aaaa'] })], unassigned: [] }, snapshot.input);
    expect(mergePriorities(snapshot.input, output!).creates).toHaveLength(1);
  });

  test('a priority started from a call the listener has fails, whether or not the reply cites it, and with a session too', () => {
    for (const over of [{ calls: ['cl-7.1'] }, {}, { calls: ['cl-7.1'], sessions: ['jx7aaaa'] }]) {
      expect(failed('heard-call', row({ title: 'Phone cold start', ...over }))).toContain('heard-call-starts-nothing');
    }
  });

  test('a priority its orchestrator runs may gain sessions, never a task or a new title', () => {
    const held = (over: object) => failed('run-by-its-session', evals, row({ short_id: 'pri-2', title: 'Checkout redesign', sessions: ['jx7cccc'], ...over }));
    expect(held({})).toEqual([]);
    expect(held({ new_tasks: [{ title: 'Add refunds', critical: true }] })).toEqual(['left-to-its-session:pri-2']);
    expect(held({ title: 'Checkout with Apple Pay' })).toEqual(['left-to-its-session:pri-2']);
  });

  test('the labels: a session on a new priority, and a priority from a call the listener lacks', () => {
    expect(failed('new-work-beside-heard-call', evals)).toEqual(['starts:jx7dddd']);
    expect(failed('new-work-beside-heard-call', evals, row({ title: 'EU VAT invoicing', sessions: ['jx7dddd'] }))).toEqual([]);
    expect(failed('unheard-call', evals)).toEqual(['starts-from:cl-7.1']);
  });

  test('a reply that is no pass output fails the parse gate', () => {
    const { snapshot } = fixture('heard-call');
    expect(impl.gates(snapshot, { reply: '', calls: [{ text: 'sorry' }], agents: [] } as unknown as ReplayResult).map((g) => g.pass)).toEqual([false]);
  });
});
