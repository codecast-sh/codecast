// The forward replay's pure parts (priorities-forward.ts): which grid points a
// replay runs the pass at, what a step's plans changed, and when each
// authoritative priority first had a match.
import { describe, expect, test } from 'bun:test';

import type { EvalChunk } from '../../convex/convex/priorityPassEval';
import type { PassPriority } from '../../convex/convex/lib/priorityPass';
import type { Golden, Produced } from './priorities-measure';
import { convergence, firstMatched, listShape, passTimes, stepCounts, withTaskFacts, type ShapeRead } from './priorities-forward';

const H = 3_600_000;

describe('passTimes', () => {
  test('runs at each grid point closing an interval with activity, an activity on a grid point belonging to the interval it closes', () => {
    // Grid every 90 min from 0: 1.5h, 3h, 4.5h, 6h.
    const times = passTimes([0.5 * H, 1.5 * H, 4 * H], 0, 6 * H, 1.5 * H, []);
    expect(times).toEqual([{ at: 1.5 * H, active: true }, { at: 4.5 * H, active: true }]);
  });

  test('adds each snapshot time in the window as an idle step, and keeps an active one active', () => {
    const times = passTimes([1 * H], 0, 6 * H, 1.5 * H, [1.5 * H, 3 * H, 9 * H]);
    expect(times).toEqual([{ at: 1.5 * H, active: true }, { at: 3 * H, active: false }]);
  });

  test('ignores activity before the window', () => {
    expect(passTimes([-1 * H], 0, 3 * H, 1.5 * H, [])).toEqual([]);
  });
});

describe('stepCounts', () => {
  const before = [{ short_id: 'pri-1', title: 'Ship the thing', status: 'active' }] as PassPriority[];
  const chunk = (plan: Partial<EvalChunk['plan']>, sessions: string[]) =>
    ({ sessions, plan: { creates: [], merges: [], sessions: [], unmap: [], updates: [], ...plan } }) as unknown as EvalChunk;

  test('counts creates, merges, filings and only real retitles and status changes', () => {
    const c = stepCounts([
      chunk({ creates: [{}, {}], sessions: [{}, {}, {}], updates: [{ short_id: 'pri-1', patch: { title: 'Ship the thing' } }] } as never, ['a', 'b']),
      chunk({ merges: [{}], updates: [{ short_id: 'pri-1', patch: { title: 'Ship it everywhere', status: 'done' } }] } as never, ['c']),
    ], before);
    expect(c).toEqual({ sessions: ['a', 'b', 'c'], creates: 2, merges: 1, retitles: 1, status_changes: 1, filed: 3, unmapped: 0 });
  });
});

describe('firstMatched', () => {
  test('keeps the first time each authoritative priority was matched', () => {
    expect(firstMatched([
      { at: 'T1', matches: [{ golden: 'a' }] },
      { at: 'T2', matches: [{ golden: 'a' }, { golden: 'b' }] },
    ])).toEqual({ a: 'T1', b: 'T2' });
  });
});

describe('listShape', () => {
  const ideal = {
    priorities: [
      { id: 'ship', title: 'Hands-off ship', status: 'active' },
      { id: 'inbox', title: 'Inbox shows only what needs me', status: 'active' },
      { id: 'old', title: 'Old launch', status: 'done' },
    ],
  } as Golden;
  const p = (key: string, status = 'active'): Produced => ({ key, workspace: 'C', title: key, summary: '', status, sessions: [] });
  const r = (key: string, kind: ShapeRead['kind'], ideal: string | null, relation: ShapeRead['relation'] = ideal ? 'same' : null): ShapeRead => ({ key, reason: '', kind, ideal, relation });

  test('counts active priorities, splits many-to-one, leakage, finished-but-active and F1', () => {
    const produced = [p('a'), p('b'), p('c'), p('d'), p('e', 'done'), p('f')];
    const reads = [r('a', 'initiative', 'ship'), r('b', 'initiative', 'ship', 'part'), r('c', 'fix', null), r('d', 'initiative', 'old'), r('e', 'initiative', 'inbox'), r('f', 'initiative', 'inbox')];
    const s = listShape(ideal, produced, reads, { recall: 0.5, precision: 1 });
    expect(s.produced_count).toBe(5);
    expect(s.ideal_count).toBe(2);
    expect(s.count_gap).toBe(3);
    // ship has a and b; inbox has only f (e is done): one of two mapped ideals is split.
    expect(s.split).toEqual([{ ideal: 'ship', produced: ['a', 'b'] }]);
    expect(s.split_rate).toBe(0.5);
    expect(s.leaked.map((x) => x.key)).toEqual(['c']);
    expect(s.leakage_rate).toBe(0.2);
    expect(s.finished).toEqual([{ key: 'd', title: 'd' }]);
    expect(s.f1).toBeCloseTo(2 / 3);
  });

  test('finished means the same as a done ideal: no ideal match, or a part of a done ideal, is not', () => {
    const s = listShape(ideal, [p('x'), p('y')], [r('x', 'initiative', null), r('y', 'initiative', 'old', 'part')], { recall: null, precision: null });
    expect(s.finished).toEqual([]);
    expect(s.split_rate).toBeNull();
    expect(s.f1).toBeNull();
  });
});

describe('convergence', () => {
  const row = (at: string, held_out: boolean, f1: number, count_gap: number) => ({ at, held_out, f1, count_gap });

  test('converges on three held-out snapshots in a row at the bar; tuning snapshots never count', () => {
    const v = convergence([row('T1', false, 0.9, 0), row('T2', false, 0.9, 0), row('T3', true, 0.8, -2), row('T4', true, 0.85, 2), row('T5', true, 0.9, 0)]);
    expect(v.converged).toBe(true);
    expect(v.best_run).toBe(3);
    expect(v.verdict).toStartWith('CONVERGED');
  });

  test('a held-out miss breaks the run: on F1 or on count', () => {
    expect(convergence([row('T1', true, 0.9, 0), row('T2', true, 0.79, 0), row('T3', true, 0.9, 0), row('T4', true, 0.9, 3)]).best_run).toBe(1);
    expect(convergence([row('T1', true, 0.9, 0), row('T2', true, 0.9, 0), row('T3', true, 0.9, 0)]).converged).toBe(true);
  });

  test('fewer held-out snapshots than the run needs cannot be checked', () => {
    expect(convergence([row('T1', false, 1, 0), row('T2', true, 1, 0)]).verdict).toStartWith('NOT CHECKABLE');
  });
});

describe('withTaskFacts', () => {
  const read = { input: { sessions: [{ id: 's', tasks: [{ short_id: 'ct-1', title: '', status: 'done' }, { short_id: 'ct-2', title: '', status: 'open' }] }], calls: [] } } as any;
  const facts = new Map([['ct-1', { priority: 'medium', person_chose: false }], ['ct-2', { priority: 'high', person_chose: true }]]);
  test("a task the replay holds shows the priority the replay left it, not today's", () => {
    const out = withTaskFacts(read, facts, [{ short_id: 'ct-1', title: '', status: 'open', priority: 'high' }]);
    expect(out.input.sessions[0].tasks).toEqual([
      { short_id: 'ct-1', title: '', status: 'done', priority: 'high', person_chose: false },
      { short_id: 'ct-2', title: '', status: 'open', priority: 'high', person_chose: true },
    ]);
  });
});
