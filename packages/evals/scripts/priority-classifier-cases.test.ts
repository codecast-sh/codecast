// The frozen-cases runner (priority-classifier-cases.ts) on synthetic cases with a scripted classifier: each case is
// asked as live asks it, in order until an answer files it (a failed or unreadable answer asks again); a pri-N case is right filed there, a "new" case right left
// unfiled.
import { describe, expect, test } from 'bun:test';

import type { ClassifierSession } from '../../convex/convex/lib/priorityClassifier';
import { replayCases, scoreCases, type Ask, type CasesFile } from './priority-classifier-cases';

const session = (title: string, typed: string): ClassifierSession => ({ title, first_prompt: '', pin: null, typed: [typed], tasks: [] });

const file: CasesFile = {
  source: 'synthetic',
  groups: [{
    person: 'Ana',
    workspace: 'team:acme',
    tasks: [{ short_id: 'ct-1', title: 'Retry the grader', status: 'open' }],
    priorities: [
      { short_id: 'pri-1', title: 'Trusted evals', summary: 'Graders retried.', tasks: [{ short_id: 'ct-1' }], sessions: [{ title: 'Grader retries' }] },
      { short_id: 'pri-2', title: 'Simple deploys', summary: 'One button.', tasks: [], sessions: [] },
    ],
    cases: [
      { id: 'c-grader', expected: 'pri-1', session: { title: 'Grader timeout', asks: [{ trigger: 'message', session: session('Grader timeout', 'garbled') }, { trigger: 'pin', session: session('Grader timeout', 'flaky grader again') }, { trigger: 'pin', session: session('Grader timeout', 'never asked') }] } },
      { id: 'c-printer', expected: 'new', session: { title: 'Buy a printer', asks: [{ trigger: 'message', session: session('Buy a printer', 'printer') }] } },
      { id: 'c-typo', expected: 'new', session: { title: 'Fix a typo', asks: [{ trigger: 'message', session: session('Fix a typo', 'typo in deploys') }] } },
    ],
  }],
};

const scripted = (): { ask: Ask; asked: string[] } => {
  const asked: string[] = [];
  return {
    asked,
    ask: async (input) => {
      const typed = input.session.typed[0];
      asked.push(typed);
      if (typed.includes('garbled')) return { choice: null, reason: 'unreadable' };
      if (typed.includes('flaky grader')) return { choice: { priority: 'pri-1' }, reason: 'grader work' };
      if (typed.includes('deploys')) return { choice: { priority: 'pri-2' }, reason: 'touches deploys' };
      return { choice: 'new', reason: 'none fits' };
    },
  };
};

describe('the frozen classifier cases', () => {
  test('each case is asked in order until an answer files it, and scored against its label', async () => {
    const { ask, asked } = scripted();
    const runs = await replayCases(file, ask);
    expect(runs.map((r) => [r.id, r.choice, r.right, r.asks])).toEqual([
      ['c-grader', 'pri-1', true, 2],
      ['c-printer', 'new', true, 1],
      ['c-typo', 'pri-2', false, 1],
    ]);
    expect(asked).not.toContain('never asked');
    expect(scoreCases([runs, runs])).toEqual({ filed_right: { right: 2, of: 2 }, one_offs_kept: { right: 2, of: 4 } });
  });

});
