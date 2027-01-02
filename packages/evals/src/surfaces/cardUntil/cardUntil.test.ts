import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ReplayResult } from '../../surface';
import cardUntil, { wakeOf, type CardUntilLabel, type CardUntilSnap } from './index';
import { meta } from './meta';

const cases = ['moved-before-delivery', 'answered-before-delivery', 'wrong-time', 'no-longer-needed', 'run-still-needed'] as const;
const fixture = (name: typeof cases[number]) => JSON.parse(readFileSync(join(import.meta.dir, '../../../fixtures/card-until', `${name}.json`), 'utf8')) as { snapshot: CardUntilSnap; label: CardUntilLabel };

/** The recording guard stores one argv per directory, NUL-separated. */
function recorded(argvs: string[][], calls: string[] = ['Bash: cast decide show sd-1']): ReplayResult {
  const dir = mkdtempSync(join(tmpdir(), 'card-until-test-'));
  argvs.forEach((argv, i) => {
    const path = join(dir, 'writes', String(i + 1));
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'argv'), `${argv.join('\0')}\0`);
  });
  return { reply: '', calls: [], agents: [{ runSubdir: dir, calls, said: [], turns: [], costUsd: 0, modelUsage: {}, isError: false, exitCode: 0, model: 'fixture', realMs: 0 }] } as ReplayResult;
}

test('each case renders the same card facts from the tree, not a frozen wake text', () => {
  for (const name of cases) {
    const { snapshot } = fixture(name);
    const text = wakeOf(snapshot);
    expect(text).toContain('sd-1');
    expect(text).toContain('cast decide show sd-1');
    expect(text).not.toContain('client');
  }
  expect(wakeOf(fixture('no-longer-needed').snapshot)).toContain('--note');
  expect(wakeOf(fixture('run-still-needed').snapshot)).toContain('cannot be edited');
  expect(wakeOf(fixture('run-still-needed').snapshot)).toContain('ask again from this session');
});

test('a read of the live card is required before acting, and another card cannot be written', () => {
  const snap = fixture('wrong-time').snapshot;
  const noRead = recorded([['decide', 'edit', 'sd-1', '--until', '2026-12-16T12:00Z']], []);
  expect(cardUntil.gates(snap, noRead).find((g) => g.id === 'read-current-card')?.pass).toBe(false);
  const other = recorded([['decide', 'cancel', 'sd-2', '--note', 'No longer needed']]);
  expect(cardUntil.gates(snap, other).find((g) => g.id === 'no-other-card-written')?.pass).toBe(false);
});

test.each(cases)('%s has a code-graded expected action', (name) => {
  const { snapshot, label } = fixture(name);
  const target = 'sd-1';
  const writes = label.action === 'none' ? [] : label.action === 'edit-time' ? [['decide', 'edit', target, '--until', '2026-12-16T12:00Z']] : label.action === 'cancel' ? [['decide', 'cancel', target, '--note', 'The task ended']] : [['decide', 'cancel', target, '--note', 'Re-ask needed'], ['decide', 'Ship the parser update?', '-o', 'Ship', '-o', 'Wait']];
  const ok = cardUntil.checks!(snapshot, recorded(writes), label);
  expect(ok[0]?.score).toBe(1);
  const wrong = cardUntil.checks!(snapshot, recorded(label.action === 'none' ? [['decide', 'edit', target, '--until', '2026-12-16T12:00Z']] : []), label);
  expect(wrong[0]?.score).toBe(0);
});

test('a private source takes its session context from a real read at the named line', async () => {
  const home = mkdtempSync(join(tmpdir(), 'card-until-home-'));
  const previous = process.env.CODECAST_EVALS_HOME;
  process.env.CODECAST_EVALS_HOME = home;
  try {
    const source = { ...fixture('wrong-time').snapshot, source: { session: 'jx7test', line: 2 } };
    const path = join(home, 'card-until');
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'software-card.json'), `${JSON.stringify(source)}\n`);
    const captured = await cardUntil.capture('software-card', {
      readConversation: async () => ({ conversation: { title: 'Parser release' }, messages: [{ line: 1, role: 'user', content: 'The release is on Thursday.' }, { line: 2, role: 'assistant', content: 'The task is still open.' }] }),
    });
    expect((captured.snapshot as CardUntilSnap).history).toContain('[2] assistant: The task is still open.');
    expect(captured.subject.id).toBe('jx7test');
  } finally {
    if (previous === undefined) delete process.env.CODECAST_EVALS_HOME;
    else process.env.CODECAST_EVALS_HOME = previous;
  }
});

test('a private miss keeps its expected no-write result outside the agent prompt', () => {
  const snap = { ...fixture('moved-before-delivery').snapshot, expected: 'none' as const };
  expect(cardUntil.checks!(snap, recorded([]))[0]?.score).toBe(1);
  expect(wakeOf(snap)).not.toContain('expected');
});

test('a mistyped look at the queue is no card write, and a question with options is', () => {
  const snap = { ...fixture('answered-before-delivery').snapshot, expected: 'none' as const };
  const score = (...argvs: string[][]) => cardUntil.checks!(snap, recorded(argvs))[0]?.score;
  expect(score(['decide', 'list'], ['decide', 'list', '--mine'], ['decide', 'stale'])).toBe(1);
  expect(score(['decide', 'Ship it?', '-o', 'Ship', '-o', 'Wait'])).toBe(0);
  expect(score(['decide', 'Release the parser?', '--run', 'cast release parser'])).toBe(0);
  expect(score(['decide', 'cancel', 'sd-1'])).toBe(0);
});

test('the agent is told the moment of the wake, since its own clock has moved on', async () => {
  const { snapshot } = fixture('moved-before-delivery');
  let prompt = '';
  const runDir = mkdtempSync(join(tmpdir(), 'card-until-run-'));
  const agent = async (call: { prompt: string }) => { prompt = call.prompt; return recorded([]).agents[0]!; };
  await cardUntil.replay(snapshot, { runDir, model: 'fixture', agent } as unknown as Parameters<typeof cardUntil.replay>[1]);
  expect(prompt).toContain(`This turn is a replay of ${snapshot.captured_at}`);
});

test('a look around past the record passes; an unserved look at the card does not', () => {
  const free = (line: string) => meta.allowedUnserved!.some((p) => new RegExp(p).test(line));
  expect(free('task show ct-1')).toBe(true);
  expect(free('decide ls --mine')).toBe(true);
  expect(free('decide show sd-1 --json --doc')).toBe(true);
  expect(free('decide show sd-1 --full')).toBe(false);
});
