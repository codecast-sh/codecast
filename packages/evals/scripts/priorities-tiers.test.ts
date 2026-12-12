import { describe, expect, test } from 'bun:test';

import type { PassPriority } from '../../convex/convex/lib/priorityPass';
import { aggregate, buildCases, doneGroups, doneVerdict, matchCase, presetBaseline, presetOverrides, scoreCase, stepHistory, taskFacts, unitTier, type Case } from './priorities-tiers';

const DAY = 86_400_000;
const T0 = Date.parse('2026-11-20T00:00:00Z');

const step = (key: string, tier: 'critical' | 'polish', refs: string[], done = false, done_at?: number) => ({
  key, title: key, tier, tier_set_by: 'pass' as const, done, ...(done_at ? { done_at } : {}),
  refs: refs.map((id) => ({ kind: (id.startsWith('ct-') ? 'task' : 'session') as 'task' | 'session', id })),
});
const pri = (short_id: string, steps: ReturnType<typeof step>[], sessions: Array<[string, string]>, status: PassPriority['status'] = 'active'): PassPriority =>
  ({ short_id, title: short_id, summary: '', status, person_pos: null, ai_rank: null, serves: null, steps, last_active_at: 0, sessions: sessions.map(([id, step_key]) => ({ id, title: '', step_key, last_active: 0 })) }) as unknown as PassPriority;

const unit = (kind: 'task' | 'session', id: string, label: 'critical' | 'polish' | 'unsure', sessions: string[] = []) => ({ kind, id, sessions, label, confidence: 'high' as const, evidence_kind: 'behavior' as const, evidence: '' });

describe('unitTier', () => {
  const p = pri('pri-1', [step('s1', 'critical', ['ct-1', 'jx7aaaaFULL']), step('s2', 'polish', ['ct-2'])], [['jx7bbbbFULL', 's2'], ['jx7ccccFULL', 's9']]);
  const history = new Map([['pri-1/s9', { tier: 'critical' as const, refs: ['ct-9'] }]]);

  test('a task takes the tier of the step that names it', () => {
    expect(unitTier(p, unit('task', 'ct-1', 'critical'), history)).toBe('critical');
    expect(unitTier(p, unit('task', 'ct-2', 'critical'), history)).toBe('polish');
  });
  test('a session takes its filed step, matched by short id prefix', () => {
    expect(unitTier(p, unit('session', 'jx7bbbb', 'polish'), history)).toBe('polish');
  });
  test('a session filed on a step the pass dropped takes the tier the step last had', () => {
    expect(unitTier(p, unit('session', 'jx7cccc', 'polish'), history)).toBe('critical');
  });
  test('a task named only by a dropped step is still held, with that tier', () => {
    expect(unitTier(p, unit('task', 'ct-9', 'polish'), history)).toBe('critical');
  });
  test('a session only in step refs is held', () => {
    expect(unitTier(p, unit('session', 'jx7aaaa', 'critical'), history)).toBe('critical');
  });
  test('a task the pass never named is held through its sessions, critical if any is', () => {
    expect(unitTier(p, unit('task', 'ct-50', 'polish', ['jx7bbbb']), history)).toBe('polish');
    expect(unitTier(p, unit('task', 'ct-50', 'polish', ['jx7bbbb', 'jx7aaaa']), history)).toBe('critical');
  });
  test('a unit the priority does not hold is null', () => {
    expect(unitTier(p, unit('session', 'jx7zzzz', 'polish'), history)).toBeNull();
  });
  test('a session filed on a step whose tier is lost has no tier', () => {
    const q = pri('pri-1', [], [['jx7ddddFULL', 's7']]);
    expect(unitTier(q, unit('session', 'jx7dddd', 'polish'), new Map())).toBeNull();
  });
});

describe('stepHistory', () => {
  const w = {
    workspace: 'w', name: 'w', steps: [], read: {}, cost_usd: 0,
    snapshots: { '2026-11-22T00:00Z': [pri('pri-1', [step('s1', 'critical', ['ct-1'])], [])], '2026-11-15T00:00Z': [pri('pri-1', [step('s1', 'polish', ['ct-1'])], [])] },
    state: { cursor_at: 0, priorities: [pri('pri-1', [step('s2', 'polish', [])], [])], tasks: [], next_id: 1 },
  } as never;
  test('without a step log, later snapshots win, so a step keeps the tier it last had', () => {
    const h = stepHistory(w, null);
    expect(h.get('pri-1/s1')!.tier).toBe('critical');
    expect(h.get('pri-1/s2')!.tier).toBe('polish');
  });
  test('the step log names each create by the next pri-N and keeps every update in order', () => {
    const plan = (creates: unknown[], updates: unknown[]) => ({ outputs: [{ plan: { creates, updates } }] });
    const h = stepHistory(w, [
      plan([{ steps: [step('s1', 'critical', ['ct-1'])] }, { steps: [step('s1', 'polish', ['ct-7'])] }], []),
      plan([], [{ short_id: 'pri-2', patch: { steps: [step('s1', 'polish', ['ct-7']), step('s4', 'critical', ['ct-8'])] } }]),
    ] as never);
    expect(h.get('pri-1/s1')!.tier).toBe('critical');
    expect(h.get('pri-2/s4')!.refs).toEqual(['ct-8']);
    expect(h.get('pri-1/s2')!.tier).toBe('polish');
  });
});

const kase = (units: Case['units'], gold_done_at: number | null = null): Case => ({ id: 'pri-182', workspace: 'codecast', title: '', core: '', gold_done_at, done_confidence: 'high', split: 'tune', units });

describe('matchCase and scoreCase', () => {
  const big = pri('pri-1', [step('s1', 'critical', ['ct-1', 'ct-2'], true, T0), step('s2', 'critical', ['ct-3'], true, T0 + 5 * DAY), step('s3', 'polish', ['ct-4'])], [], 'done');
  const small = pri('pri-2', [step('s1', 'critical', ['ct-5'])], []);
  const c = kase([unit('task', 'ct-1', 'critical'), unit('task', 'ct-2', 'critical'), unit('task', 'ct-3', 'polish'), unit('task', 'ct-4', 'polish'), unit('task', 'ct-5', 'polish'), unit('task', 'ct-6', 'unsure')], T0);

  test('the case matches the priority holding most of its units', () => {
    expect(matchCase(c, [small, big], new Map())!.p.short_id).toBe('pri-1');
  });
  test('units count against the matched priority; units it does not hold are unplaced; unsure ones are not graded', () => {
    const s = scoreCase(c, [small, big], new Map(), 'low', 'all');
    expect({ tp: s.tp, fp: s.fp, fn: s.fn, tn: s.tn, unplaced: s.unplaced, labeled: s.labeled }).toEqual({ tp: 2, fp: 1, fn: 0, tn: 1, unplaced: 1, labeled: 5 });
  });
  test('an inflated critical path finishes late: done when its last critical step finished', () => {
    const s = scoreCase(c, [small, big], new Map(), 'low', 'all');
    const [g] = doneGroups([s]);
    expect(g!.verdict).toBe('late');
    expect(s.lag_days).toBeCloseTo(5);
  });
  test('cases filed under one pass priority share its done verdict, dated by the latest member, open if any is', () => {
    const a = scoreCase(c, [small, big], new Map(), 'low', 'all');
    const b = scoreCase({ ...c, id: 'pri-183', gold_done_at: T0 + 5 * DAY }, [small, big], new Map(), 'low', 'all');
    expect(doneGroups([a, b]).map((g) => [g.members.length, g.verdict])).toEqual([[2, 'on_time']]);
    const open = scoreCase({ ...c, id: 'pri-184', gold_done_at: null }, [small, big], new Map(), 'low', 'all');
    expect(doneGroups([a, open])[0]!.verdict).toBe('false_done');
    const unfiled = scoreCase({ ...c, units: [unit('task', 'ct-99', 'critical')] }, [small, big], new Map(), 'low', 'all');
    expect(doneGroups([unfiled])).toEqual([]);
  });
  test('by default only tasks are graded', () => {
    const withSession = kase([...c.units, unit('session', 'jx7eeee', 'polish')], T0);
    expect(scoreCase(withSession, [small, big], new Map(), 'low').labeled).toBe(5);
    expect(scoreCase(withSession, [small, big], new Map(), 'low', 'all').labeled).toBe(6);
  });
  test('aggregate: precision, recall, inflation', () => {
    const per = [scoreCase(c, [small, big], new Map(), 'low', 'all')];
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
