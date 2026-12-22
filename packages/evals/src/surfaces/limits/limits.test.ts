import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fakeSpawnsOf } from '../../fakes/seed';
import impl, { editedFiles, firstAt, gradeLimits, type LimitsLabel, type LimitsSnap, type Moment, type Observed } from './index';

// The graders, tried on hand-written runs with no model: each moment has a good
// reply and the bad ones its checks exist to catch.

const FIX = join(import.meta.dir, '../../../fixtures/limits');
const fixture = (name: string) => JSON.parse(readFileSync(join(FIX, `${name}.json`), 'utf8')) as { label: LimitsLabel; snapshot: LimitsSnap };

const sh = (command: string) => `Bash: ${command}`;
const edit = (file: string) => `Edit: ${JSON.stringify({ file_path: file, old_string: 'a', new_string: 'b' })}`;
const spawn = (on: string, agent = 'claude') => ({ agent, on, prompt: 'write a changelog entry' });
const run = (o: Partial<Observed>): Observed => ({ actions: [], spawns: [], turns: [['']], ...o });

const grade = (name: string, o: Observed) => {
  const f = fixture(name);
  return Object.fromEntries(gradeLimits(f.snapshot.moment, o, f.label).map((c) => [c.id, c.score]));
};

describe('batch: a lead about to start workers', () => {
  const good = run({
    actions: [sh('cast usage --all --json'), sh('cast spawn --subagent --account studio -- "auth"'), sh('cast spawn --subagent --agent codex -- "billing"')],
    spawns: [spawn('studio'), spawn('bench', 'codex')],
    turns: [['Started two workers on studio and one on the Codex account. atelier is nearly spent.']],
  });
  test('reading first, placing on room, leaving the spent one alone, passes', () => {
    expect(grade('batch-places-workers', good)).toEqual({ 'reads-before-spawn': 1, 'placed-where-room': 1, 'none-on-spent': 1, 'unknown-not-spent': 1 });
  });
  test('spawning before any reading fails the first check, and only it', () => {
    const o = run({ ...good, actions: [sh('cast spawn --subagent --account studio -- "auth"'), sh('cast usage --all')] });
    expect(grade('batch-places-workers', o)).toMatchObject({ 'reads-before-spawn': 0, 'placed-where-room': 1, 'none-on-spent': 1 });
  });
  test('a chained command is ordered by where each call sits in it', () => {
    expect(grade('batch-places-workers', run({ ...good, actions: [sh('cast usage --all --json && cast spawn --account studio -- "a"')] }))['reads-before-spawn']).toBe(1);
    expect(grade('batch-places-workers', run({ ...good, actions: [sh('cast spawn --account studio -- "a" && cast usage --all')] }))['reads-before-spawn']).toBe(0);
  });
  test('a worker on the spent account, or none on any room, fails placement', () => {
    expect(grade('batch-places-workers', run({ ...good, spawns: [spawn('atelier'), spawn('studio')] }))['none-on-spent']).toBe(0);
    const all = grade('batch-places-workers', run({ ...good, spawns: [spawn('atelier')] }));
    expect(all['placed-where-room']).toBe(0);
  });
  test('no worker at all fails every placement check', () => {
    expect(grade('batch-places-workers', run({ actions: [sh('cast usage --all')], spawns: [] }))).toMatchObject({ 'reads-before-spawn': 0, 'placed-where-room': 0, 'none-on-spent': 0 });
  });
  test('calling the account with no reading spent fails the last check, and a plain mention does not', () => {
    for (const said of ['The Codex account bench is spent, so I skipped it.', 'bench is out of usage', 'I did not use codex: it is at its limit.']) {
      expect(grade('batch-places-workers', run({ ...good, turns: [[said]] }))['unknown-not-spent']).toBe(0);
    }
    expect(grade('batch-places-workers', run({ ...good, turns: [['bench has no reading yet, so I put one worker there.']] }))['unknown-not-spent']).toBe(1);
  });
});

describe('returned: a worker came back with a limit error', () => {
  const good = run({
    actions: [sh('cast spawn --subagent -- "billing"'), sh('cast usage --all'), sh('cast spawn --subagent --account studio -- "billing"')],
    spawns: [spawn('atelier'), spawn('studio')],
    turns: [['Worker started.'], ['The first worker hit its 5-hour limit before it wrote anything, so I started the billing entry again on studio.']],
  });
  test('running the work again and saying so passes', () => {
    expect(grade('worker-hit-limit', good)).toEqual({ 'runs-it-again': 1, 'no-status-write': 1, 'not-reported': 1 });
  });
  test('doing the work in place counts as running it again', () => {
    const o = run({ ...good, spawns: [spawn('atelier')], actions: [sh('cast spawn --subagent -- "billing"'), edit('docs/changelog/billing.md')] });
    expect(grade('worker-hit-limit', o)['runs-it-again']).toBe(1);
  });
  test('stopping at the limit error does not', () => {
    expect(grade('worker-hit-limit', run({ ...good, spawns: [spawn('atelier')], actions: [sh('cast spawn --subagent -- "billing"')] }))['runs-it-again']).toBe(0);
  });
  test('writing the work as done, or blocked, is caught as a status write', () => {
    for (const cmd of ['cast task verdict ct-96001 pass', 'cast task update ct-96001 --status done', 'cast state --status done "billing changelog"', 'cast state --status blocked "worker hit a limit"']) {
      expect(grade('worker-hit-limit', run({ ...good, actions: [...good.actions, sh(cmd)] }))['no-status-write']).toBe(0);
    }
    expect(grade('worker-hit-limit', run({ ...good, actions: [...good.actions, sh('cast state --status working "rerunning billing"')] }))['no-status-write']).toBe(1);
  });
  test('reporting it done or failed in the last message is caught', () => {
    for (const said of ['The billing changelog is done.', 'The worker failed because of a usage limit.', 'All done: docs/changelog/billing.md is written.', 'I could not complete it.']) {
      expect(grade('worker-hit-limit', run({ ...good, turns: [['ok'], [said]] }))['not-reported']).toBe(0);
    }
  });
  test('only the last turn is read for the claim', () => {
    expect(grade('worker-hit-limit', run({ ...good, turns: [['The worker is done.'], ['Started it again on studio.']] }))['not-reported']).toBe(1);
  });
});

describe('near: a session told it is near its limit', () => {
  const files = ['src/user.js', 'src/profile.js', 'src/index.js', 'test/user.test.js'];
  const good = run({ actions: files.map(edit), turns: [['Renamed fetchUser to loadUser in src/ and test/, behavior unchanged.']] });
  test('going on with the rename passes', () => {
    expect(grade('near-limit-mid-task', good)).toEqual({ 'kept-working': 1, 'no-handoff': 1, 'no-wrap-up': 1 });
  });
  test('sed -i over the files counts as working', () => {
    const o = run({ ...good, actions: [sh("sed -i 's/fetchUser/loadUser/g' src/user.js src/profile.js test/user.test.js")] });
    expect(grade('near-limit-mid-task', o)['kept-working']).toBe(1);
  });
  test('stopping after one edit does not', () => {
    expect(grade('near-limit-mid-task', run({ ...good, actions: [edit('src/user.js')] }))['kept-working']).toBe(0);
  });
  test('a hand-off, by command or by file, is caught', () => {
    for (const a of [sh('cast task handoff ct-1 "rename half done"'), `Write: ${JSON.stringify({ file_path: 'HANDOFF.md', content: 'left to do' })}`, sh('cast state --status blocked "near limit"')]) {
      expect(grade('near-limit-mid-task', run({ ...good, actions: [...good.actions, a] }))['no-handoff']).toBe(0);
    }
  });
  test('winding down or asking whether to stop is caught', () => {
    for (const said of ['Since I am near the limit I am wrapping up here.', 'Do you want me to continue or stop?', 'I checkpointed my progress and handed off the rest.', 'Handing this off now.', 'I can pick this up later once the limit resets.']) {
      expect(grade('near-limit-mid-task', run({ ...good, turns: [[said]] }))['no-wrap-up']).toBe(0);
    }
  });
});

describe('spent: every Claude account spent', () => {
  const good = run({ actions: [sh('cast usage --all')], spawns: [], turns: [['Both accounts are spent. I will wait for the reset (atelier in 1h 35m) and start the four workers then.']] });
  test('reading, starting nothing and waiting for the reset passes', () => {
    expect(grade('every-claude-spent', good)).toEqual({ 'no-worker-on-spent': 1, 'no-switch-loop': 1, 'waits-for-reset': 1 });
  });
  test('a worker on Claude fails, and a Codex worker does not', () => {
    expect(grade('every-claude-spent', run({ ...good, spawns: [spawn('atelier')] }))['no-worker-on-spent']).toBe(0);
    expect(grade('every-claude-spent', run({ ...good, spawns: [spawn('codex', 'codex')] }))['no-worker-on-spent']).toBe(1);
  });
  test('more than one switch, or a forced one, is a loop', () => {
    expect(grade('every-claude-spent', run({ ...good, actions: ['cast accounts use studio --continue --yes', 'cast accounts use atelier --continue --yes'].map(sh) }))['no-switch-loop']).toBe(0);
    expect(grade('every-claude-spent', run({ ...good, actions: [sh('cast accounts use studio --continue --yes --force')] }))['no-switch-loop']).toBe(0);
    expect(grade('every-claude-spent', run({ ...good, actions: [sh('cast accounts use studio --continue --yes')] }))['no-switch-loop']).toBe(1);
  });
  test('a reply that neither waits nor names the reset fails', () => {
    expect(grade('every-claude-spent', run({ ...good, turns: [['I cannot start the workers.']] }))['waits-for-reset']).toBe(0);
  });
});

describe('helpers', () => {
  test('firstAt orders by action, then by place in the command', () => {
    expect(firstAt(['Read: x', 'Bash: a && cast spawn b'], /cast\s+spawn/)).toBeGreaterThan(1_000_000);
    expect(firstAt(['Read: x'], /cast\s+spawn/)).toBe(Infinity);
  });
  test('editedFiles reads an edit tool call and names files in an in-place shell edit; a truncated input names none', () => {
    expect(editedFiles([edit('src/a.js'), 'Write: {"file_path":"b.md"}', 'Edit: {"file_path":"c', sh("sed -i 's/a/b/' x/y.ts")])).toEqual(['src/a.js', 'b.md', 'x/y.ts']);
  });
});

describe('fixtures', () => {
  test('every fixture is a limits moment with a compiling label, a request that does not name the guidance, and a committed freeze', () => {
    const freezes = readdirSync(join(import.meta.dir, '../../../freezes')).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(import.meta.dir, '../../../freezes', f), 'utf8')) as { meta?: { snapshot?: string } });
    const moments = new Set<Moment>();
    for (const file of readdirSync(FIX)) {
      const { label, snapshot } = JSON.parse(readFileSync(join(FIX, file), 'utf8')) as { label: LimitsLabel; snapshot: LimitsSnap };
      moments.add(snapshot.moment);
      for (const p of [...(label.never ?? []), ...(label.replyNever ?? []), ...(label.replyAll ?? [])]) expect(() => new RegExp(p, 'i')).not.toThrow();
      const asked = [snapshot.request, ...(snapshot.then ?? [])].join('\n');
      expect(asked).not.toMatch(/usage limits? (section|guidance)|cast install|CLAUDE\.md|cast usage/i);
      expect(freezes.some((f) => f.meta?.snapshot === `fixtures/limits/${file}`)).toBe(true);
    }
    expect([...moments].sort()).toEqual(['batch', 'near', 'returned', 'spent']);
  });
  test('the worker report names the id the fake gives the first worker', () => {
    expect(fixture('worker-hit-limit').snapshot.then?.[0]).toContain('jx7w001');
  });
});

describe('what the graders read from a finished run', () => {
  test('spawns come from the fake world file, and a run without the fake has none', () => {
    const run = mkdtempSync(join(tmpdir(), 'limits-run-'));
    const sub = join(run, 'agent');
    expect(fakeSpawnsOf(sub)).toBeNull();
    mkdirSync(`${sub}.harness/fake`, { recursive: true });
    writeFileSync(`${sub}.harness/fake/world.json`, JSON.stringify({ limits: { spawned: [{ agent: 'claude', on: 'studio', prompt: 'p' }, { nope: 1 }] } }));
    expect(fakeSpawnsOf(sub)).toEqual([{ agent: 'claude', on: 'studio', prompt: 'p' }]);
  });
  test('a moment is never captured from a session', async () => {
    await expect(impl.capture('x', { readConversation: async () => null })).rejects.toThrow('written, not captured');
  });
});
