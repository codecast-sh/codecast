import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { repChains } from '../commands/check';
import type { AgentOptions } from '../surface';
import { takeSeat } from './dryRun';

const home = mkdtempSync(join(tmpdir(), 'evals-seats-'));
const prior = process.env.CODECAST_EVALS_HOME;
process.env.CODECAST_EVALS_HOME = home;
afterAll(() => {
  if (prior === undefined) delete process.env.CODECAST_EVALS_HOME;
  else process.env.CODECAST_EVALS_HOME = prior;
  rmSync(home, { recursive: true, force: true });
});

const opts = (over: Partial<AgentOptions> = {}): AgentOptions => ({ prompt: 'ship it', model: 'pin', claudeMd: '# guidance', seed: '/snap/seed.jsonl', cwd: '/tree', ...over });

describe('seats: one path per prompt, so reps share the prompt cache', () => {
  test('the next rep of the same prompt takes the seat the last one released, cleared of its run', () => {
    const a = takeSeat(opts());
    mkdirSync(join(a.dir, 'agent'), { recursive: true });
    writeFileSync(join(a.dir, 'agent', 'stream.jsonl'), 'last rep');
    a.release();
    const b = takeSeat(opts());
    expect(b.dir).toBe(a.dir);
    expect(existsSync(join(b.dir, 'agent'))).toBe(false);
    b.release();
  });

  test('a prompt that differs anywhere its start does gets a seat of its own', () => {
    const base = takeSeat(opts());
    base.release();
    for (const over of [{ claudeMd: '# edited guidance' }, { seed: '/snap/other.jsonl' }, { prompt: 'other ask' }, { model: 'other' }, { cwd: '/elsewhere' }]) {
      const s = takeSeat(opts(over));
      expect(s.dir).not.toBe(base.dir);
      s.release();
    }
  });

  test('a second run of the prompt in flight takes the next seat instead of waiting, and a dead holder is taken over', () => {
    const a = takeSeat(opts());
    const b = takeSeat(opts());
    expect(b.dir).not.toBe(a.dir);
    expect(b.dir.replace(/-\d+$/, '')).toBe(a.dir.replace(/-\d+$/, ''));
    b.release();
    // a's holder dies without releasing: its lock names a pid no process has.
    writeFileSync(join(`${a.dir}.lock`, 'pid'), '999999');
    const c = takeSeat(opts());
    expect(c.dir).toBe(a.dir);
    c.release();
  });

  test('a seat whose check died while its harness lives on stays held, and nothing of that run is deleted', () => {
    const a = takeSeat(opts({ prompt: 'orphan' }));
    mkdirSync(join(a.dir, 'agent'), { recursive: true });
    mkdirSync(`${join(a.dir, 'agent')}.harness`, { recursive: true });
    // The check that took the seat is gone; the harness it started (this process stands in for it) is not.
    writeFileSync(join(`${a.dir}.lock`, 'pid'), '999999');
    writeFileSync(join(a.dir, 'agent', 'harness.pid'), String(process.pid));
    const b = takeSeat(opts({ prompt: 'orphan' }));
    expect(b.dir).not.toBe(a.dir);
    expect(existsSync(join(a.dir, 'agent'))).toBe(true);
    expect(existsSync(`${join(a.dir, 'agent')}.harness`)).toBe(true);
    b.release();
    // Once that harness is gone too, the seat is free again.
    writeFileSync(join(a.dir, 'agent', 'harness.pid'), '999999');
    const c = takeSeat(opts({ prompt: 'orphan' }));
    expect(c.dir).toBe(a.dir);
    c.release();
  });
});

describe('repChains', () => {
  const shared = { meta: { sharePromptCache: true } };
  const plain = { meta: {} };
  const job = (plan: typeof shared | typeof plain, freeze: string, rep: number) => ({ plan, freeze: { id: freeze }, rep });

  test("a sharing surface runs each freeze's reps as one chain in rep order; any other rep is a chain alone", () => {
    const jobs = [job(shared, 'f1', 1), job(shared, 'f1', 2), job(shared, 'f2', 1), job(plain, 'g', 1), job(plain, 'g', 2), job(shared, 'f2', 2)];
    expect(repChains(jobs).map((c) => c.map((j) => `${j.freeze.id}#${j.rep}`))).toEqual([['f1#1', 'f1#2'], ['f2#1', 'f2#2'], ['g#1'], ['g#2']]);
  });
});
