import { describe, expect, test } from 'bun:test';

import type { PassPriority } from '../../convex/convex/lib/priorityPass';
import { aggregate, buildCases, doneGroups, doneVerdict, matchCase, presetBaseline, presetOverrides, producedDoneAt, scoreCase, taskFacts, unitTier, type Case } from './priorities-tiers';

const DAY = 86_400_000;
const T0 = Date.parse('2026-11-20T00:00:00Z');

const task = (short_id: string, priority: string, status = 'open') => ({ short_id, title: short_id, status, priority, by: 'pass' as const });
const pri = (short_id: string, tasks: ReturnType<typeof task>[], sessions: string[], status: PassPriority['status'] = 'active'): PassPriority =>
  ({ short_id, title: short_id, summary: '', status, person_pos: null, ai_rank: null, serves: null, tasks, plans: [], last_active_at: 0, sessions: sessions.map((id) => ({ id, title: '', last_active: 0 })) }) as unknown as PassPriority;

const unit = (kind: 'task' | 'session', id: string, label: 'critical' | 'polish' | 'unsure', sessions: string[] = []) => ({ kind, id, sessions, label, confidence: 'high' as const, evidence_kind: 'behavior' as const, evidence: '' });

describe('unitTier', () => {
  const p = pri('pri-1', [task('ct-1', 'high'), task('ct-2', 'medium'), task('ct-3', 'urgent'), task('ct-4', 'low')], ['jx7bbbbFULL']);

  test('a linked task is critical when its own priority is urgent or high', () => {
    expect(unitTier(p, unit('task', 'ct-1', 'critical'))).toBe('critical');
    expect(unitTier(p, unit('task', 'ct-3', 'critical'))).toBe('critical');
    expect(unitTier(p, unit('task', 'ct-2', 'critical'))).toBe('polish');
    expect(unitTier(p, unit('task', 'ct-4', 'critical'))).toBe('polish');
  });
  test('a task held only through a session it was worked in is polish: only linked tasks make the critical path', () => {
    expect(unitTier(p, unit('task', 'ct-50', 'critical', ['jx7bbbb']))).toBe('polish');
  });
  test('a loose session is polish, matched by short id prefix; one the priority does not hold is null', () => {
    expect(unitTier(p, unit('session', 'jx7bbbb', 'polish'))).toBe('polish');
    expect(unitTier(p, unit('session', 'jx7zzzz', 'polish'))).toBeNull();
    expect(unitTier(p, unit('task', 'ct-99', 'polish'))).toBeNull();
  });
});

const kase = (units: Case['units'], gold_done_at: number | null = null): Case => ({ id: 'pri-182', workspace: 'codecast', title: '', core: '', gold_done_at, done_confidence: 'high', split: 'tune', units });

describe('matchCase and scoreCase', () => {
  const big = pri('pri-1', [task('ct-1', 'high', 'done'), task('ct-2', 'high', 'done'), task('ct-3', 'urgent', 'done'), task('ct-4', 'medium')], [], 'done');
  const small = pri('pri-2', [task('ct-5', 'high')], []);
  const closedAt = new Map([['ct-1', T0], ['ct-2', T0], ['ct-3', T0 + 5 * DAY], ['ct-4', T0 + 9 * DAY]]);
  const c = kase([unit('task', 'ct-1', 'critical'), unit('task', 'ct-2', 'critical'), unit('task', 'ct-3', 'polish'), unit('task', 'ct-4', 'polish'), unit('task', 'ct-5', 'polish'), unit('task', 'ct-6', 'unsure')], T0);

  test('the case matches the priority holding most of its units', () => {
    expect(matchCase(c, [small, big])!.p.short_id).toBe('pri-1');
  });
  test('units count against the matched priority; units it does not hold are unplaced; unsure ones are not graded', () => {
    const s = scoreCase(c, [small, big], closedAt, 'low', 'all');
    expect({ tp: s.tp, fp: s.fp, fn: s.fn, tn: s.tn, unplaced: s.unplaced, labeled: s.labeled }).toEqual({ tp: 2, fp: 1, fn: 0, tn: 1, unplaced: 1, labeled: 5 });
  });
  test('an inflated critical path finishes late: done when its last critical task closed, polish not counted', () => {
    const s = scoreCase(c, [small, big], closedAt, 'low', 'all');
    expect(s.produced_done_at).toBe(T0 + 5 * DAY);
    const [g] = doneGroups([s]);
    expect(g!.verdict).toBe('late');
    expect(s.lag_days).toBeCloseTo(5);
  });
  test('a priority that is not done has no done time', () => {
    expect(producedDoneAt(small, closedAt)).toBeNull();
  });
  test('cases filed under one pass priority share its done verdict, dated by the latest member, open if any is', () => {
    const a = scoreCase(c, [small, big], closedAt, 'low', 'all');
    const b = scoreCase({ ...c, id: 'pri-183', gold_done_at: T0 + 5 * DAY }, [small, big], closedAt, 'low', 'all');
    expect(doneGroups([a, b]).map((g) => [g.members.length, g.verdict])).toEqual([[2, 'on_time']]);
    const open = scoreCase({ ...c, id: 'pri-184', gold_done_at: null }, [small, big], closedAt, 'low', 'all');
    expect(doneGroups([a, open])[0]!.verdict).toBe('false_done');
    const unfiled = scoreCase({ ...c, units: [unit('task', 'ct-99', 'critical')] }, [small, big], closedAt, 'low', 'all');
    expect(doneGroups([unfiled])).toEqual([]);
  });
  test('by default only tasks are graded', () => {
    const withSession = kase([...c.units, unit('session', 'jx7eeee', 'polish')], T0);
    const p = pri('pri-1', big.tasks, ['jx7eeeeFULL'], 'done');
    expect(scoreCase(withSession, [small, p], closedAt, 'low').labeled).toBe(5);
    expect(scoreCase(withSession, [small, p], closedAt, 'low', 'all').labeled).toBe(6);
  });
  test('aggregate: precision, recall, inflation', () => {
    const per = [scoreCase(c, [small, big], closedAt, 'low', 'all')];
    const a = aggregate('a', per, doneGroups(per));
    expect(a.precision).toBeCloseTo(2 / 3);
    expect(a.recall).toBe(1);
    expect(a.inflation).toBeCloseTo(3 / 2);
    expect(a.coverage).toBeCloseTo(4 / 5);
  });
});

describe('doneVerdict', () => {
  test('within the grace on either side is on time', () => {
    expect(doneVerdict(T0, T0 + DAY).verdict).toBe('on_time');
    expect(doneVerdict(T0, T0 - DAY / 2).verdict).toBe('on_time');
    expect(doneVerdict(T0, T0 - 3 * DAY).verdict).toBe('early');
    expect(doneVerdict(T0, T0 + 3 * DAY).verdict).toBe('late');
  });
  test('done in truth but open at the end is still open; open in truth but done is a false done', () => {
    expect(doneVerdict(T0, null).verdict).toBe('still_open');
    expect(doneVerdict(null, T0).verdict).toBe('false_done');
    expect(doneVerdict(null, null).verdict).toBe('open_ok');
  });
});

describe('buildCases', () => {
  const file = (priority: string, workspace: string) => ({ priority, workspace, title: '', core: '', gold_done_at: '2026-11-20T00:00Z', done_confidence: 'medium' as const, units: [unit('task', 'ct-1', 'unsure')] });
  test('every third priority per workspace, in id order, is held out', () => {
    const cases = buildCases(['pri-30', 'pri-4', 'pri-100', 'pri-7'].map((p) => file(p, 'codecast')), {});
    expect(cases.map((c) => [c.id, c.split])).toEqual([['pri-4', 'tune'], ['pri-7', 'tune'], ['pri-30', 'held'], ['pri-100', 'tune']]);
  });
  test("Jason's answers override a label and the done date", () => {
    const [c] = buildCases([file('pri-4', 'codecast')], { 'pri-4/ct-1': 'polish', 'pri-4/done_at': '2026-11-25T00:00Z' });
    expect(c!.units[0]!.label).toBe('polish');
    expect(c!.units[0]!.answered).toBe(true);
    expect(c!.gold_done_at).toBe(Date.parse('2026-11-25T00:00Z'));
  });
});

describe('task priorities', () => {
  test("a person's choice stands: a human-created task or a priority edit; an agent's create-time value is a default", () => {
    expect(taskFacts({ priority: 'high', source: 'agent', history: "[{'action': 'updated', 'field': 'status'}]" }).preset).toBe(false);
    expect(taskFacts({ priority: 'medium', source: 'agent', history: "[{'action': 'updated', 'field': 'priority', 'new_value': 'medium'}]" }).preset).toBe(true);
    expect(taskFacts({ priority: 'low', source: 'human', history: [] }).preset).toBe(true);
  });
  const withFacts = kase([
    { ...unit('task', 'ct-1', 'critical'), task: { priority: 'high', preset: true, closed_at: null } },
    { ...unit('task', 'ct-2', 'polish'), task: { priority: 'urgent', preset: true, closed_at: null } },
    { ...unit('task', 'ct-3', 'critical'), task: { priority: 'medium', preset: false, closed_at: null } },
  ]);
  test('a pass that changes a preset priority is caught; one at the default is free to set', () => {
    const proposed = new Map([['ct-1', 'high'], ['ct-2', 'low'], ['ct-3', 'high']] as const);
    expect(presetOverrides([withFacts], new Map(proposed))).toEqual([{ task: 'ct-2', was: 'urgent', proposed: 'low' }]);
  });
  test('the preset baseline reads urgent and high as critical', () => {
    const b = presetBaseline([withFacts]);
    expect(b.precision).toBe(0.5);
    expect(b.recall).toBe(0.5);
  });
});
