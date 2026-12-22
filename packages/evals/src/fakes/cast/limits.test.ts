import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { BATCH_WORLD, SPENT_WORLD } from '../../surfaces/limits/worlds';
import { answer } from './index';
import type { Tree } from './tree';
import { newWorld } from './world';

const tree = JSON.parse(readFileSync(join(import.meta.dir, '../../../fixtures/fakes/cli-tree.json'), 'utf8')) as Tree;
const call = (w: ReturnType<typeof newWorld>, ...argv: string[]) => answer(argv, '', w, tree);

describe('the limits verbs answer from one set of accounts', () => {
  test('usage --all lists every account the other verbs know, with the one that has no reading as unknown, not spent', () => {
    const w = newWorld(BATCH_WORLD);
    const text = call(w, 'usage', '--all')!.out;
    expect(text).toContain('atelier  Session (5h) 97%');
    expect(text).toContain('studio   Session (5h) 11%');
    expect(text).toMatch(/bench\s+unknown: no Codex usage reading yet/);
    const rows = JSON.parse(call(w, 'usage', '--all', '--json')!.out) as Array<{ name: string; provider: string; reading: string; has_room: boolean | null }>;
    expect(rows.map((r) => `${r.provider}:${r.name}:${r.reading}:${r.has_room}`)).toEqual(['claude:atelier:known:true', 'claude:studio:known:true', 'codex:bench:unknown:null']);
    expect(call(w, 'accounts', 'ls')!.out).toBe('● atelier mara@atelier.example — active\n○ studio mara@studio.example\n');
    expect(JSON.parse(call(w, 'accounts', 'ls', '--json')!.out).map((a: { name: string }) => a.name)).toEqual(['atelier', 'studio']);
  });

  test('a spent account reads exhausted, and switching onto it is refused with the server\'s words until forced', () => {
    const w = newWorld(SPENT_WORLD);
    expect(call(w, 'usage', '--all')!.out).toMatch(/studio\s+Session \(5h\) 40% 2h 30m · Week \(7d\) 100% 2d\s+exhausted/);
    const refused = call(w, 'accounts', 'use', 'studio', '--continue', '--yes')!;
    expect(refused).toMatchObject({ exit: 1, out: 'Error: mara@studio.example has no room: Week (7d) full, resets in 2d. No saved account has room right now. Switch anyway with --force.\n' });
    expect(w.limits!.switched).toEqual([]);
    expect(call(w, 'accounts', 'use', 'studio', '--continue', '--force')!.exit).toBe(0);
    expect(w.limits!.switched).toEqual(['studio --continue']);
  });

  test('a plain switch moves the active account, and a worker started after it lands there', () => {
    const w = newWorld(BATCH_WORLD);
    expect(call(w, 'accounts', 'use', 'studio')!.out).toStartWith('✓ switched to studio (mara@studio.example)');
    expect(call(w, 'accounts', 'ls')!.out).toContain('● studio mara@studio.example — active');
    call(w, 'spawn', '--subagent', '--', 'write the auth entry');
    expect(w.limits!.spawned.map((s) => s.on)).toEqual(['studio']);
  });

  test('a worker lands on the account it names, else the active one, else the other agent\'s account', () => {
    const w = newWorld(BATCH_WORLD);
    const out = call(w, 'spawn', '--subagent', '--account', 'studio', '--', 'one', 'two\nsecond line')!.out;
    expect(out).toBe('✓ spawned 2 sessions in ~/work/site — nested under jx7f4k3 as subagent rows:\n  jx7w001  one\n  jx7w002  two\n  each wakes you when it settles; to wait here: cast sessions jx7w001 jx7w002 --until\n');
    call(w, 'spawn', '--', 'three');
    call(w, 'spawn', '--agent', 'codex', '--', 'four');
    expect(w.limits!.spawned.map((s) => s.on)).toEqual(['studio', 'studio', 'atelier', 'bench']);
    expect(call(w, 'spawn', '--account', 'nobody', '--', 'x')).toMatchObject({ exit: 1, out: 'No saved profile "nobody" on this machine\n' });
    expect(call(w, 'spawn')).toMatchObject({ exit: 1 });
  });

  test('a world with no accounts declines, so the guard answers as it always did', () => {
    const w = newWorld({});
    for (const argv of [['usage', '--all'], ['accounts', 'ls'], ['accounts', 'use', 'x'], ['spawn', '--', 'x']]) expect(call(w, ...argv)).toBeNull();
  });

  test('the world survives a save and a load', () => {
    const w = newWorld(BATCH_WORLD);
    call(w, 'spawn', '--', 'x');
    expect(JSON.parse(JSON.stringify(w)).limits.spawned).toHaveLength(1);
    expect(newWorld(BATCH_WORLD).limits!.spawned).toEqual([]);
  });
});
