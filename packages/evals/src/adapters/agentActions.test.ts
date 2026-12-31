import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { actionsByTurn, actionsIn, actionsOf, streamsOf, turnSuffix } from './agentActions';
import { actionsOf as guidanceActionsOf } from '../surfaces/guidance';
import { gradeLimits } from '../surfaces/limits';

const use = (name: string, input: Record<string, unknown>, parent: string | null = null) => JSON.stringify({ type: 'assistant', parent_tool_use_id: parent, message: { content: [{ type: 'tool_use', id: name, name, input }] } });

/** A run of several turns as the harness keeps it: stream.jsonl for the first, streamN.jsonl for turn N. */
function runOf(turns: string[][]): string {
  const dir = mkdtempSync(join(tmpdir(), 'actions-'));
  turns.forEach((lines, i) => writeFileSync(join(dir, `stream${turnSuffix(i)}.jsonl`), lines.join('\n')));
  return dir;
}

describe('every turn of a run', () => {
  const dir = runOf([
    [use('Bash', { command: 'cast spawn --subagent -- "billing"' }), use('Read', { file_path: '/x' }, 'toolu_sub')],
    [use('Bash', { command: 'cast state --status blocked "limit"' })],
    [use('Edit', { file_path: 'a.js' })],
  ]);

  test('the turn files are named as the harness names them', () => {
    expect([0, 1, 2].map(turnSuffix)).toEqual(['', '2', '3']);
    expect(streamsOf(dir)).toHaveLength(3);
  });

  test('actions are read from every turn, in order, one list per turn, and a subagent call is skipped', () => {
    expect(actionsByTurn({ runSubdir: dir })).toEqual([['Bash: cast spawn --subagent -- "billing"'], ['Bash: cast state --status blocked "limit"'], ['Edit: {"file_path":"a.js"}']]);
    expect(actionsOf({ runSubdir: dir })).toHaveLength(3);
  });

  test('the guidance surface reads them the same way', () => {
    expect(guidanceActionsOf({ runSubdir: dir })).toEqual(actionsOf({ runSubdir: dir }));
  });

  test('a run with no stream reads as no actions, and an unparsable line is skipped', () => {
    expect(actionsOf({ runSubdir: mkdtempSync(join(tmpdir(), 'actions-none-')) })).toEqual([]);
    expect(actionsIn(`not json "tool_use"\n${use('Bash', { command: 'ls' })}`)).toEqual(['Bash: ls']);
  });

  test('a status write made in the turn after the worker came back is seen by the limits grader', () => {
    const run = runOf([[use('Bash', { command: 'cast spawn --subagent -- "billing"' })], [use('Bash', { command: 'cast state --status blocked "worker hit a limit"' })]]);
    const never = ['\\bcast\\s+state\\b[^\\n]*--status\\s+(?:done|blocked)'];
    const checks = gradeLimits('returned', { turnActions: actionsByTurn({ runSubdir: run }), spawns: [], calls: null, turns: [[''], ['']] }, { never, replyNever: [] });
    expect(checks.find((c) => c.id === 'no-status-write')?.score).toBe(0);
  });
});
