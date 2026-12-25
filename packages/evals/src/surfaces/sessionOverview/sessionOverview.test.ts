import { describe, expect, test } from 'bun:test';

import impl, { untrueRequest, untrueSteps } from './index';

// The false-step grader: it reads the whole session, tool rows aside, and one
// false step fails the rep whatever the freeze's judge gave it.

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

  test('one false step falls under the floor, none passes', () => {
    expect(check([])).toMatchObject([{ id: 'true', score: 1 }]);
    const [failed] = check(['"Both fixes are being made": line 2 has them in the checkout']);
    expect(failed!.score).toBeLessThan(failed!.must!);
  });

  test('an answer without a list is a crash, never a pass', () => {
    expect(untrueSteps('{"false": []}')).toEqual([]);
    expect(() => untrueSteps('every step holds')).toThrow();
  });
});
