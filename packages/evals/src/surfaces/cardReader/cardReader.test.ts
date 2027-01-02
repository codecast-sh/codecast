import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { readerBrief } from '@codecast/shared/contracts/cardReaderBrief';

import cardReader, { cardReadRequest, verdictOf, type CardReadSnap } from './index';

const dir = join(import.meta.dir, '../../../fixtures/card-reader');
const cases = readdirSync(dir).map((f) => [f.replace('.json', ''), JSON.parse(readFileSync(join(dir, f), 'utf8')).snapshot as CardReadSnap] as const);

test.each(cases)('%s: the reader gets the production brief and the material, and the judge the material alone', (_name, snap) => {
  const { prompt } = cardReadRequest(snap, 'm');
  const brief = readerBrief(snap.angle, snap.card, null);
  expect(prompt.startsWith(brief)).toBe(true);
  for (const text of [snap.shown, snap.page, snap.record ?? '']) expect(prompt).toContain(text.trim());
  const moment = cardReader.describe(snap).map((m) => m.text).join('\n');
  expect(moment).toContain(snap.page.trim());
  expect(moment).not.toContain('Your verdict');
});

test('a cold reading holds no record, and a record reading has one', () => {
  const [, cold] = cases.find(([, s]) => s.angle === 'cold')!;
  const [, record] = cases.find(([, s]) => s.angle === 'record')!;
  expect(() => cardReadRequest({ ...cold, record: 'x' }, 'm')).toThrow('holds a record');
  expect(() => cardReadRequest({ ...record, record: undefined }, 'm')).toThrow('lacks a record');
});

test('the verdict is the one in the command, and two that differ are none', () => {
  expect(verdictOf("cast decide read sd-1 --version 4 --verdict revise --findings - <<'EOF'\n1. pass this on\nEOF")).toBe('revise');
  expect(verdictOf('--verdict pass|revise|stand_down')).toBeNull();
  expect(verdictOf('--verdict pass … --verdict revise')).toBeNull();
  expect(verdictOf('I would pass it')).toBeNull();
});
