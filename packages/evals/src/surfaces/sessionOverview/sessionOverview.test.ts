import { describe, expect, test } from 'bun:test';

import { scoreOf } from '../../adapters/replay';
import impl, { untrueRequest, untrueSteps } from './index';

// The false-step grader: it reads the whole session, tool rows aside, and
// what it finds is recorded without moving the score.

const rows = [
  { role: 'user' as const, content: 'Fix both findings', timestamp: 0, line: 1 },
  { role: 'assistant' as const, content: 'Both fixes are in the checkout.', timestamp: 60_000, line: 2 },
  { role: 'user' as const, content: 'tool output', tool_results: [{}] as never, timestamp: 90_000, line: 3 },
  { role: 'user' as const, content: 'I am making both fixes now.', timestamp: 120_000, line: 4 },
];
const check = (untrue: string[]) => impl.checks!(null, { reply: '', parsed: { steps: [], untrue }, calls: [], agents: [] });

describe('session-overview: false steps', () => {
  test('the grader reads every message with its line, and no tool row', () => {
    const { prompt } = untrueRequest({ rows }, '- [line 4, progress] Both fixes are being made.');
    expect(prompt).toContain('[line 2, 1970-01-01 00:01 UTC, agent] Both fixes are in the checkout.');
    expect(prompt).toContain('[line 4, progress] Both fixes are being made.');
    expect(prompt).not.toContain('tool output');
  });

  test('a false step is recorded and leaves the score to the judge', () => {
    expect(check([])).toMatchObject([{ id: 'true', score: 1 }]);
    const found = '"Both fixes are being made": line 2 has them in the checkout';
    expect(check([found])).toMatchObject([{ score: 0, evidence: found }]);
    const judged = { id: 'criteria', ask: '', weight: 1, score: 0.8 };
    expect(scoreOf([], [...check([found]), judged])).toMatchObject({ pass: true, score: 0.8 });
  });

  test('only the steps called false come back, and an answer without a verdict per step is a crash', () => {
    const answer = (...verdicts: string[]) => JSON.stringify({ steps: verdicts.map((verdict, n) => ({ step: `Step ${n}`, supports: [], against: [], verdict, why: 'line 2' })) });
    expect(untrueSteps(answer('holds', 'false'))).toEqual(['"Step 1": line 2']);
    expect(untrueSteps(answer('holds'))).toEqual([]);
    for (const bad of [answer(), answer('unsure'), 'every step holds']) expect(() => untrueSteps(bad)).toThrow();
  });
});
