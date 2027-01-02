import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('a moved real card removes an answer from the counterfactual pending view', () => {
  const root = mkdtempSync(join(tmpdir(), 'card-until-prep-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const cast = join(bin, 'cast');
  const answer = { decision: { short_id: 'sd-1', asked_in: 'jx7ask1', question: 'Ship the parser?', options: [{ label: 'Ship' }, { label: 'Wait' }], created_at: 1, blocking: true, context_md: 'The parser is ready.', status: 'answered', answer_index: 0, answer_label: 'Ship', resolved_at: 1 }, task: { short_id: 'ct-1' } };
  writeFileSync(cast, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(answer)}'\n`);
  chmodSync(cast, 0o700);
  const run = spawnSync('bun', [join(import.meta.dir, 'prepareReal.ts'), 'real-moved', 'sd-1', 'jx7ask1', '2', 'moved', '2026-12-14T12:00:00Z', '2026-12-15T12:00:00Z', 'The release waits.'], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CODECAST_EVALS_HOME: root }, encoding: 'utf8',
  });
  expect(run.status).toBe(0);
  const source = JSON.parse(readFileSync(join(root, 'card-until', 'real-moved.json'), 'utf8'));
  expect(source.card.answer_index).toBeUndefined();
  expect(source.card.resolved_at).toBeUndefined();
  expect(source.reads[0].out).toContain('Moved from Mon, Dec 14');
  expect(source.reads[0].out).toContain('The parser is ready.');
  expect(source.reads[0].out).not.toContain('answered');
  const shown = JSON.parse(source.reads[1].out).decision;
  expect(shown.status).toBe('pending');
  expect(source.captured_at).toBe('2026-12-14T12:01:00.000Z');
  expect(shown.answer_label).toBeUndefined();
  expect(shown.until.at).toBe(Date.parse('2026-12-15T12:00:00Z'));
});
