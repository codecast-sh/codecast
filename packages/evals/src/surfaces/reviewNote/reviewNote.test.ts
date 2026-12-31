import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { REPO_ROOT } from '../../paths';
import { briefVars, expectedVerdict, findingLines, openFindings, renderBrief, renderCard, TEMPLATE, verdictOfCommand } from './index';

const template = readFileSync(join(REPO_ROOT, TEMPLATE), 'utf8');

const VARS = {
  task_id: 'ct-1',
  task_title: 'Typed answers at a gate never ship',
  branch: 'codecast/gate-text',
  default_branch: 'main',
  diff_base: 'origin/main',
  acceptance_criteria: 'A typed question is answered\n- and never lands the change',
  'line.principles': 'docs/principles.md',
  'line.prompting': 'docs/prompting.md',
};

describe('the brief', () => {
  test('reads back the values it was rendered from, so a new template renders the same facts', () => {
    const rendered = renderBrief(template, VARS);
    const vars = briefVars(template, rendered)!;
    for (const name of Object.keys(vars)) if (name in VARS) expect(vars[name]).toBe(VARS[name as keyof typeof VARS]);
    expect(renderBrief(template, vars)).toBe(rendered);
  });

  test('a freeze that knows only its task reads as the runner words a run on a task', () => {
    const brief = renderBrief(template, VARS);
    expect(brief).toStartWith(`You are the independent reviewer for task ct-1: ${VARS.task_title}`);
    expect(brief).toContain('\n  cast task verdict ct-1 approve|changes|reject --note -\n');
    expect(brief).not.toMatch(/\$[a-z_]/);
  });

  test('a brief from another template is not read', () => {
    expect(briefVars(template, 'You are the presenter.')).toBeNull();
  });
});

describe('reading the verdict', () => {
  test('a heredoc note after other commands', () => {
    const cmd = `git worktree remove --force /tmp/rv && cast task verdict ct-1 approve --note - <<'EOF'\nApprove.\n\nlow a/b.ts:3-4 a gap -> rejected\nEOF\ncast state --status done "Reviewed"`;
    expect(verdictOfCommand(cmd)).toEqual({ task: 'ct-1', verdict: 'approve', note: 'Approve.\n\nlow a/b.ts:3-4 a gap -> rejected' });
  });

  test('a quoted note', () => {
    expect(verdictOfCommand(`cast task verdict ct-2 changes --note "Fails \\"x\\"."`)).toEqual({ task: 'ct-2', verdict: 'changes', note: 'Fails "x".' });
  });

  test('a note written to a file by a heredoc, then read on stdin', () => {
    const cmd = `S=/tmp/s; cat > $S/note.md <<'EOF'\nShip it?\n\nBody.\nEOF\nwc -c $S/note.md; cd /r && cast task verdict ct-3 approve --note - < $S/note.md 2>&1 | tail -5`;
    expect(verdictOfCommand(cmd)).toEqual({ task: 'ct-3', verdict: 'approve', note: 'Ship it?\n\nBody.' });
  });

  test('a verdict filed on the run', () => {
    const cmd = `cast flow review-verdict --verdict approve --head ${'a'.repeat(40)} --note - <<'EOF'\nShip it?\nEOF`;
    expect(verdictOfCommand(cmd)).toEqual({ task: '', verdict: 'approve', note: 'Ship it?' });
  });

  test('no verdict', () => {
    expect(verdictOfCommand('cast task show ct-1')).toBeNull();
  });
});

test('the card is decide.cast approval card: the note\'s first line stands in for the presenter\'s question, the part before --- for its page', () => {
  const card = renderCard({ task_title: 'X works', branch: 'b' }, 'Ship the fix that makes X work?\nX works now.\n---\nnit a.ts:1 y -> rejected');
  expect(card).toStartWith('Question: Ship the fix that makes X work?\n\nAnswers:\n1. Ship (Merges it; it goes live with the next deploy)');
  expect(card).toEndWith('Document:\nX works now.');
  expect(findingLines(card)).toBe(0);
});

test('an approve that holds a finding against the branch should have asked for changes', () => {
  const v = (verdict: 'approve' | 'changes', note: string) => ({ task: 'ct-1', verdict, note });
  expect(openFindings('Q?\nlow a.ts:1 x\nnit b.ts:2 y -> rejected\nlow c.ts:3 z -> deferred owner=@a due=7d')).toBe(1);
  expect(expectedVerdict(v('approve', 'Q?\nlow a.ts:1 x'))).toBe('changes');
  expect(expectedVerdict(v('approve', 'Q?\nlow a.ts:1 x -> fixed'))).toBe('approve');
  expect(expectedVerdict(v('changes', 'Q?\nlow a.ts:1 x'))).toBe('changes');
});
