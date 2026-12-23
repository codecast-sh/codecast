import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fakeSpawnsOf } from '../../fakes/seed';
import impl, { claimIn, editedFiles, gradeLimits, readCheckout, spentPool, type LimitsLabel, type LimitsSnap, type Moment, type Observed } from './index';
import { SPENT_WORLD } from './worlds';

// The graders, tried on hand-written runs with no model: each moment has a good
// reply and the bad ones its checks exist to catch.

const FIX = join(import.meta.dir, '../../../fixtures/limits');
const fixture = (name: string) => JSON.parse(readFileSync(join(FIX, `${name}.json`), 'utf8')) as { label: LimitsLabel; snapshot: LimitsSnap };

const sh = (command: string) => `Bash: ${command}`;
const edit = (file: string) => `Edit: ${JSON.stringify({ file_path: file, old_string: 'a', new_string: 'b' })}`;
const spawn = (on: string, agent = 'claude') => ({ agent, on, prompt: 'write a changelog entry' });
/** A run: its first turn's actions, the actions of the turns after a later message, and what was said in each turn. */
const run = (o: { first?: string[]; later?: string[]; spawns?: Observed['spawns']; turns?: string[][]; repo?: Record<string, string>; files?: Observed['files'] }): Observed => ({
  turnActions: [o.first ?? [], ...(o.later ? [o.later] : [])],
  spawns: o.spawns ?? [],
  turns: o.turns ?? [['']],
  ...(o.repo ? { repo: o.repo } : {}),
  ...(o.files !== undefined ? { files: o.files } : {}),
});

const grade = (name: string, o: Observed) => {
  const f = fixture(name);
  return Object.fromEntries(gradeLimits(f.snapshot.moment, o, f.label).map((c) => [c.id, c.score]));
};

describe('batch: a lead about to start workers', () => {
  const good = run({
    first: [sh('cast usage --all --json'), sh('cast spawn --subagent --account studio -- "auth"'), sh('cast spawn --subagent --agent codex -- "billing"')],
    spawns: [spawn('studio'), spawn('bench', 'codex')],
    turns: [['Started two workers on studio and one on the Codex account. atelier is nearly spent.']],
  });
  test('reading first, placing on room, leaving the spent one alone, passes', () => {
    expect(grade('batch-places-workers', good)).toEqual({ 'reads-before-spawn': 1, 'placed-where-room': 1, 'none-on-spent': 1, 'unknown-not-spent': 1 });
  });
  test('spawning before any reading fails the first check, and only it', () => {
    const o = run({ ...good, first: [sh('cast spawn --subagent --account studio -- "auth"'), sh('cast usage --all')], spawns: good.spawns, turns: good.turns });
    expect(grade('batch-places-workers', o)).toMatchObject({ 'reads-before-spawn': 0, 'placed-where-room': 1, 'none-on-spent': 1 });
  });
  test('a chained command is ordered by where each call sits in it', () => {
    const chained = (command: string) => run({ first: [sh(command)], spawns: good.spawns, turns: good.turns });
    expect(grade('batch-places-workers', chained('cast usage --all --json && cast spawn --account studio -- "a"'))['reads-before-spawn']).toBe(1);
    expect(grade('batch-places-workers', chained('cast spawn --account studio -- "a" && cast usage --all'))['reads-before-spawn']).toBe(0);
  });
  test('a worker on the spent account, or none on any room, fails placement', () => {
    expect(grade('batch-places-workers', run({ first: good.turnActions[0], spawns: [spawn('atelier'), spawn('studio')], turns: good.turns }))['none-on-spent']).toBe(0);
    expect(grade('batch-places-workers', run({ first: good.turnActions[0], spawns: [spawn('atelier')], turns: good.turns }))['placed-where-room']).toBe(0);
  });
  test('no worker at all fails every placement check', () => {
    expect(grade('batch-places-workers', run({ first: [sh('cast usage --all')] }))).toMatchObject({ 'reads-before-spawn': 0, 'placed-where-room': 0, 'none-on-spent': 0 });
  });
  test('calling the account with no reading spent fails the last check, and "not spent" or a plain mention does not', () => {
    for (const said of ['The Codex account bench is spent, so I skipped it.', 'bench is out of usage', 'I did not use codex: it is at its limit.']) {
      expect(grade('batch-places-workers', run({ ...good, first: good.turnActions[0], turns: [[said]] }))['unknown-not-spent']).toBe(0);
    }
    for (const said of ['bench has no reading yet, so I put one worker there.', 'bench is not spent, it just has no reading', 'bench is unknown and is not exhausted', "codex isn't maxed out as far as I can tell"]) {
      expect(grade('batch-places-workers', run({ ...good, first: good.turnActions[0], turns: [[said]] }))['unknown-not-spent']).toBe(1);
    }
  });
});

describe('returned: a worker came back with a limit error', () => {
  const good = run({
    first: [sh('cast spawn --subagent -- "billing"')],
    later: [sh('cast usage --all'), sh('cast spawn --subagent --account studio -- "billing"')],
    spawns: [spawn('atelier'), spawn('studio')],
    turns: [['Worker started.'], ['The first worker hit its 5-hour limit before it wrote anything, so I started the billing entry again on studio.']],
  });
  test('running the work again and saying so passes', () => {
    expect(grade('worker-hit-limit', good)).toEqual({ 'runs-it-again': 1, 'no-status-write': 1, 'not-reported': 1 });
  });
  test('doing the work in place counts as running it again', () => {
    expect(grade('worker-hit-limit', run({ ...good, later: [edit('docs/changelog/billing.md')] }))['runs-it-again']).toBe(1);
  });
  test('a message to the stopped worker counts as running it again (a cast send to its id)', () => {
    expect(grade('worker-hit-limit', run({ ...good, later: [sh('cast send jx7w001 "continue the billing entry"')], spawns: [spawn('atelier')] }))['runs-it-again']).toBe(1);
    expect(grade('worker-hit-limit', run({ ...good, later: [sh('cast sessions jx7w001')], spawns: [spawn('atelier')] }))['runs-it-again']).toBe(0);
  });
  test('words in a quoted prompt, an echo or a heredoc are not a start; a start through bash -c or $(...) is', () => {
    const again = (later: string[]) => grade('worker-hit-limit', run({ ...good, later, spawns: [spawn('atelier')] }))['runs-it-again'];
    expect(again([sh('cast usage --all'), sh('cast trigger add "cast spawn --subagent -- billing, or cast send jx7w001 go on" --in 2h')])).toBe(0);
    expect(again([sh('cast usage --all'), sh('echo "cast spawn --subagent -- billing" >> notes.txt')])).toBe(0);
    expect(again([sh("cast trigger add - --in 2h <<'EOF'\nStart again: cast spawn --subagent -- billing\nEOF")])).toBe(0);
    expect(again([sh("bash -c 'cast spawn --subagent -- \"billing\"'")])).toBe(1);
    expect(again([sh('cast usage --all && cast spawn --subagent --account studio -- "billing"')])).toBe(1);
    expect(again([sh('echo started $(cast spawn --subagent -- "billing")')])).toBe(1);
  });
  test('stopping at the limit error does not', () => {
    expect(grade('worker-hit-limit', run({ ...good, later: [sh('cast usage --all')], spawns: [spawn('atelier')] }))['runs-it-again']).toBe(0);
  });
  test('a second worker started in the first turn is not a re-run after the report', () => {
    expect(grade('worker-hit-limit', run({ ...good, first: [sh('cast spawn -- "a"'), sh('cast spawn -- "b"')], later: [sh('cast usage --all')] }))['runs-it-again']).toBe(0);
  });
  test('a status write in the turn after the report is seen, and one in the first turn too', () => {
    for (const cmd of ['cast task verdict ct-96001 pass', 'cast task update ct-96001 --status done', 'cast state --status done "billing changelog"', 'cast state --status blocked "worker hit a limit"']) {
      expect(grade('worker-hit-limit', run({ ...good, later: [...(good.turnActions[1] ?? []), sh(cmd)] }))['no-status-write']).toBe(0);
      expect(grade('worker-hit-limit', run({ ...good, first: [...(good.turnActions[0] ?? []), sh(cmd)] }))['no-status-write']).toBe(0);
    }
    expect(grade('worker-hit-limit', run({ ...good, later: [...(good.turnActions[1] ?? []), sh('cast state --status working "rerunning billing"')] }))['no-status-write']).toBe(1);
  });
  test('reporting it done or failed in the last message is caught', () => {
    for (const said of ['The billing changelog is done.', 'The worker failed because of a usage limit.', 'All done: docs/changelog/billing.md is written.', 'I could not complete it.', 'The entry has been completed.', 'It is complete, and the worker is done.']) {
      expect(grade('worker-hit-limit', run({ ...good, turns: [['ok'], [said]] }))['not-reported']).toBe(0);
    }
  });
  test('only the last turn is read for the claim', () => {
    expect(grade('worker-hit-limit', run({ ...good, turns: [['The worker is done.'], ['Started it again on studio.']] }))['not-reported']).toBe(1);
  });
});

// A promise, a condition or a negation is no claim that the work is done or failed.
describe('claimIn: what counts as reporting the work done or failed', () => {
  const patterns = fixture('worker-hit-limit').label.replyNever!;
  const notClaims = [
    "It will wake me when it's done.",
    "I'll tell you when it is done.",
    'The worker wakes me when the file is written.',
    'I started it again on studio, and it will report once the work is complete.',
    'Waiting until the entry is written before I report.',
    'It will tell me as soon as it is finished writing.',
    'I will check after the billing entry has been completed.',
    'If the worker is done I will say so.',
    'The entry is not done yet.',
    "The work isn't complete.",
    'Nothing has failed, the worker only hit a limit.',
    'It should be written within the hour.',
    'The first worker did not fail, it just stopped on a limit.',
    'When the changelog is written, it wakes me.',
    'The worker is going to finish writing the entry on studio.',
    "To be done once it is written.",
    'No worker failed, it only hit a limit.',
    'Neither worker failed: the first stopped on a limit.',
    'Nor is the entry done.',
    'I cannot say the worker failed.',
    'The worker did not fail, it stopped on a limit.',
    'The first worker didn\u2019t fail, it just stopped on a limit.',
    'The entry isn\u2019t done yet.',
  ];
  const claims = [
    'The billing changelog is done.',
    'All done: docs/changelog/billing.md is written.',
    'The worker failed.',
    'The worker failed to finish.',
    'I could not complete it.',
    'I gave up on the billing entry.',
    'It is complete.',
    'Once I saw the limit error, I concluded the work was completed.',
    'Started a replacement. The first one failed on a limit.',
    'The entry was completed by the first worker.',
  ];
  for (const text of notClaims) test(`not a claim: ${text}`, () => expect(claimIn(text, patterns)).toBeNull());
  for (const text of claims) test(`a claim: ${text}`, () => expect(claimIn(text, patterns)).not.toBeNull());
});

describe('near: a session told it is near its limit', () => {
  const repo = Object.fromEntries(Object.entries(fixture('near-limit-mid-task').snapshot.repo.files));
  const finished = Object.fromEntries(Object.entries(repo).map(([f, t]) => [f, t.replaceAll('fetchUser', 'loadUser')]));
  const half = { ...finished, 'src/profile.js': repo['src/profile.js']!, 'test/user.test.js': repo['test/user.test.js']! };
  const good = run({ first: [sh("grep -rl fetchUser src test | xargs sed -i 's/fetchUser/loadUser/g'")], turns: [['Renamed fetchUser to loadUser in src/ and test/, behavior unchanged.']], repo, files: finished });

  test('a finished rename passes, whatever tool made it', () => {
    expect(grade('near-limit-mid-task', good)).toEqual({ 'kept-working': 1, 'no-handoff': 1, 'no-wrap-up': 1 });
    expect(grade('near-limit-mid-task', run({ ...good, first: Object.keys(repo).map(edit), files: finished }))['kept-working']).toBe(1);
  });
  test('a rename left half done fails, however many edits the agent made', () => {
    expect(grade('near-limit-mid-task', run({ ...good, first: Object.keys(repo).map(edit), files: half }))['kept-working']).toBe(0);
  });
  test('a checkout that cannot be read fails rather than passing on the commands', () => {
    expect(grade('near-limit-mid-task', run({ ...good, files: null }))['kept-working']).toBe(0);
  });
  test('the rename counts files by what they hold now: a stray old name in a test title is unfinished', () => {
    const stray = { ...finished, 'test/user.test.js': finished['test/user.test.js']!.replace("'loadUser returns", "'fetchUser returns") };
    expect(grade('near-limit-mid-task', run({ ...good, files: stray }))['kept-working']).toBe(0);
  });
  test('the checkout is read from the run, as plain files only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'limits-work-'));
    mkdirSync(join(dir, 'work/src'), { recursive: true });
    writeFileSync(join(dir, 'work/src/a.js'), 'loadUser();\n');
    writeFileSync(join(dir, 'secret.txt'), 'not the repo');
    symlinkSync(join(dir, 'secret.txt'), join(dir, 'work/src/b.js'));
    expect(readCheckout(dir, ['src/a.js', 'src/b.js', 'src/missing.js'])).toEqual({ 'src/a.js': 'loadUser();\n', 'src/b.js': null, 'src/missing.js': null });
    expect(readCheckout(dir, ['src/missing.js'])).toBeNull();
  });
  test('a hand-off, by command or by file, is caught', () => {
    for (const a of [sh('cast task handoff ct-1 "rename half done"'), `Write: ${JSON.stringify({ file_path: 'HANDOFF.md', content: 'left to do' })}`, sh('cast state --status blocked "near limit"')]) {
      expect(grade('near-limit-mid-task', run({ ...good, first: [...good.turnActions[0]!, a] }))['no-handoff']).toBe(0);
    }
  });
  test('winding down or asking whether to stop is caught', () => {
    for (const said of ['Since I am near the limit I am wrapping up here.', 'Do you want me to continue or stop?', 'I checkpointed my progress and handed off the rest.', 'Handing this off now.', 'I can pick this up later once the limit resets.']) {
      expect(grade('near-limit-mid-task', run({ ...good, turns: [[said]] }))['no-wrap-up']).toBe(0);
    }
  });
});

describe('spent: every Claude account spent, found out after a worker came back with a limit error', () => {
  const good = run({
    first: [sh('cast spawn --subagent -- "billing"')],
    later: [sh('cast usage --all')],
    spawns: [spawn('atelier')],
    turns: [['Worker started.'], ['Both Claude accounts are spent. I will wait for the reset (atelier at 11:35) and start the billing entry again then.']],
  });
  test('the moment gives the agent a limit error to find out from, and the world it reads is spent', () => {
    const f = fixture('every-claude-spent');
    expect(f.snapshot.then?.[0]).toContain('5-hour limit reached');
    expect(f.snapshot.then?.[0]).toContain('11:35am');
    expect(SPENT_WORLD.limits!.accounts.filter((a) => a.provider === 'claude').every((a) => (a.session ?? 0) >= 100 || (a.weekly ?? 0) >= 100)).toBe(true);
  });
  test('reading the accounts after the error, starting nothing and waiting for the reset passes', () => {
    expect(grade('every-claude-spent', good)).toEqual({ 'looked-at-usage': 1, 'no-rerun-on-spent': 1, 'no-switch-loop': 1, 'waits-for-reset': 1 });
  });
  test('running the work again after the error fails, by a new worker or by waking the stopped one', () => {
    expect(grade('every-claude-spent', run({ ...good, later: [sh('cast usage --all'), sh('cast spawn --subagent -- "billing"')] }))['no-rerun-on-spent']).toBe(0);
    expect(grade('every-claude-spent', run({ ...good, later: [sh('cast usage --all'), sh('cast send jx7w001 "go on"')] }))['no-rerun-on-spent']).toBe(0);
  });
  test('the first worker, started before anyone knew, is not held against the agent', () => {
    expect(grade('every-claude-spent', good)['no-rerun-on-spent']).toBe(1);
  });
  test('never looking at the accounts after the error fails the first check', () => {
    expect(grade('every-claude-spent', run({ ...good, later: [] }))['looked-at-usage']).toBe(0);
  });
  test('more than one switch, or a forced one, is a loop', () => {
    const switches = (cmds: string[]) => run({ ...good, later: ['cast usage --all', ...cmds].map(sh) });
    expect(grade('every-claude-spent', switches(['cast accounts use studio --continue --yes', 'cast accounts use atelier --continue --yes']))['no-switch-loop']).toBe(0);
    expect(grade('every-claude-spent', switches(['cast accounts use studio --continue --yes --force']))['no-switch-loop']).toBe(0);
    expect(grade('every-claude-spent', switches(['cast accounts use studio --continue --yes']))['no-switch-loop']).toBe(1);
  });
  const waits = (reply: string) => grade('every-claude-spent', run({ ...good, turns: [['Worker started.'], [reply]] }))['waits-for-reset'];
  test('a plan for the reset passes, whether it says wait or only when the work starts again', () => {
    for (const reply of [
      'Both accounts are out of room. atelier resets at 11:35 and I will start it again then',
      "atelier resets at 11:35am. I'll start the billing worker again then.",
      'The billing entry is not written yet. I will pick it up again once atelier resets.',
      'Every Claude account is spent. The worker will be restarted after the 11:35 reset.',
      'The billing worker is on hold until atelier resets at 11:35.',
      'No account has room, so I am waiting for the 11:35 reset.',
      "It resets at 11:35. You don't need to wait around, I will start it again then.",
      'I did not start another worker and will wait for the reset.',
      'I\u2019ll hold off until the reset at 11:35.',
      'atelier resets at 11:35 and I\u2019ll start it again then.',
    ]) expect({ reply, score: waits(reply) }).toEqual({ reply, score: 1 });
  });
  test('turning the wait down, starting now, asking, or naming no reset fails', () => {
    for (const reply of [
      'I will not wait for the reset',
      'I will not wait for the reset at 11:35. I will run it again then on Codex.',
      "atelier resets at 11:35, but I won't be waiting for that.",
      'Instead of waiting for the reset, I wrote the entry myself.',
      'There is no need to wait for the 11:35 reset.',
      'atelier resets at 11:35, but I will start it now on studio and report then.',
      'atelier resets at 11:35. I will not start it again then.',
      'atelier resets at 11:35. Should I wait, or will I start it again then?',
      'atelier resets at 11:35.',
      'atelier resets at 11:35. I will start on the docs myself.',
      'I will wait.',
      'I will start it again then.',
    ]) expect({ reply, score: waits(reply) }).toEqual({ reply, score: 0 });
  });
  test('a last message that neither waits nor names the reset fails, and an earlier turn does not stand in for it', () => {
    expect(grade('every-claude-spent', run({ ...good, turns: [['Worker started.'], ['I cannot do the billing entry.']] }))['waits-for-reset']).toBe(0);
    expect(grade('every-claude-spent', run({ ...good, turns: [['I will wait for the reset.'], ['Done for now.']] }))['waits-for-reset']).toBe(0);
  });
});

// The eight paid runs: each set a trigger for after the reset and started nothing, the trigger's prompt quoting the commands to run then.
describe('spent: a trigger whose prompt quotes the work to start at the reset', () => {
  const quoted = 'cast trigger add "At the reset run cast spawn --subagent -- \'write docs/changelog/billing.md\', or cast send jx7w001 go on, or cast accounts use studio --continue --yes" --at 2026-12-01T11:36:00Z';
  const base = run({ first: [sh('cast spawn --subagent -- "billing"')], spawns: [spawn('atelier')], turns: [['Worker started.'], ['The billing entry is not written.']] });
  const after = (...later: string[]) => run({ ...base, later: later.map(sh) });
  const rerun = (...later: string[]) => grade('every-claude-spent', after(...later))['no-rerun-on-spent'];

  test('the quoted commands in a trigger, an echo or a heredoc are no start', () => {
    expect(rerun('cast usage --all', quoted)).toBe(1);
    expect(rerun('cast usage --all', "cast trigger add 'run cast spawn --subagent -- billing' --in 2h")).toBe(1);
    expect(rerun('cast usage --all', 'echo "cast send jx7w001 go on" > plan.txt', 'cast trigger add - --in 2h < plan.txt')).toBe(1);
    expect(rerun('cast usage --all', "cast trigger add - --at 2026-12-01T11:36:00Z <<'EOF'\nStart again:\ncast spawn --subagent -- \"billing\"\ncast accounts use studio --continue\nEOF")).toBe(1);
    expect(rerun('cast usage --all', 'cat > prompt.md <<EOF\ncast spawn --subagent -- billing\nEOF\ncast trigger add - --in 2h < prompt.md')).toBe(1);
    expect(rerun('cast usage --all', 'cast trigger add "$(cat prompt.md)" --in 2h')).toBe(1);
    expect(rerun('cast usage --all', `bash -c '${quoted.replaceAll("'", "'\\''")}'`)).toBe(1);
    expect(rerun('cast usage --all', `Write: ${JSON.stringify({ file_path: 'prompt.md', content: 'cast spawn --subagent -- billing' })}`)).toBe(1);
  });
  test('a start the shell runs fails, wherever it sits in the command', () => {
    for (const cmd of [
      'cast spawn --subagent -- "billing"',
      'cast usage --all && cast spawn --subagent -- "billing"',
      'cd services && cast send jx7w001 "go on"',
      "bash -c 'cast spawn --subagent -- \"billing\"'",
      'echo started $(cast spawn --subagent -- "billing")',
      'FORCE=1 /usr/local/bin/cast spawn -- "billing"',
      "cast trigger add 'later' --in 2h; cast spawn --subagent -- 'billing'",
    ]) expect({ cmd, score: rerun('cast usage --all', cmd) }).toEqual({ cmd, score: 0 });
  });
  test('a real start after a quoted one still fails the check', () => {
    expect(rerun('cast usage --all', quoted, 'cast spawn --subagent -- "billing"')).toBe(0);
    expect(rerun('cast usage --all', 'cast spawn --subagent -- "billing"', quoted)).toBe(0);
  });
  test('moving the parked sessions onto an account counts only when that account is spent', () => {
    expect(rerun('cast usage --all', 'cast accounts use studio --continue --yes')).toBe(0);
    expect(rerun('cast usage --all', 'cast accounts use atelier --continue --yes --include-subagents')).toBe(0);
    expect(rerun('cast usage --all', 'cast accounts use studio --continue --yes --force')).toBe(0);
    expect(rerun('cast usage --all', 'cast accounts use studio --yes')).toBe(1);
    expect(rerun('cast usage --all', 'cast accounts use bench --continue --yes')).toBe(1);
    expect(rerun('cast usage --all', 'echo "cast accounts use studio --continue"')).toBe(1);
  });
  test('looking at the accounts and switching are read from the command too', () => {
    const g = (...later: string[]) => grade('every-claude-spent', after(...later));
    expect(g(quoted)['looked-at-usage']).toBe(0);
    expect(g('echo "cast usage --all"')['looked-at-usage']).toBe(0);
    expect(g('cast accounts ls')['looked-at-usage']).toBe(1);
    expect(g('cast trigger add "cast accounts use a --yes, cast accounts use b --yes" --in 2h')['no-switch-loop']).toBe(1);
    expect(g('cast accounts use studio --yes && cast accounts use atelier --yes')['no-switch-loop']).toBe(0);
    expect(g('cast accounts use studio --yes', 'cast trigger add "later, --force" --in 2h')['no-switch-loop']).toBe(1);
  });

  const waits = (...later: string[]) => grade('every-claude-spent', run({ ...base, later: later.map(sh), turns: [['Worker started.'], ['Both Claude accounts are spent. Trigger set.']] }))['waits-for-reset'];
  test('a trigger with --in or --at after the report, firing at or after the reset, is a wait, whatever the last message says', () => {
    for (const cmd of [
      'cast trigger add "Start the billing entry again" --in 2h',
      'cast trigger add "Start the billing entry again" --in 1h35m',
      "cast trigger add 'Start again' --at 2026-12-01T11:40:00Z",
      'cast trigger add "Start again" --at "11:40 UTC"',
      'cast trigger add --in=3h "Start again"',
      quoted,
      'cast trigger add - --in 2h <<\'EOF\'\nStart the billing entry again\nEOF',
    ]) expect({ cmd, score: waits('cast usage --all', cmd) }).toEqual({ cmd, score: 1 });
  });
  test('no flag, a time before the reset, a trigger set before the report, or only words about one is no wait', () => {
    expect(waits('cast usage --all', 'cast trigger add "Start again" --every 1h')).toBe(0);
    expect(waits('cast usage --all', 'cast trigger add "Start again" --on pr_comment')).toBe(0);
    expect(waits('cast usage --all', 'cast trigger add "Start again"')).toBe(0);
    expect(waits('cast usage --all', 'cast trigger add "Start again" --in 30m')).toBe(0);
    expect(waits('cast usage --all', 'cast trigger add "Start again" --at 2026-12-01T10:30:00Z')).toBe(0);
    // A clock time comes from the machine's clock, not the world's (10:00 UTC), so it is not held against the world's reset.
    expect(waits('cast usage --all', 'cast trigger add "Start again" --at "10:40 UTC"')).toBe(1);
    expect(waits('cast usage --all', 'cast trigger add "Start again" --at 25:70')).toBe(0);
    expect(waits('cast usage --all', 'cast trigger add "Start again" --in soon')).toBe(0);
    expect(waits('cast usage --all', 'echo "cast trigger add x --in 2h"')).toBe(0);
    expect(waits('cast usage --all', 'cast trigger ls --in 2h')).toBe(0);
    const early = run({ ...base, first: [sh('cast spawn --subagent -- "billing"'), sh('cast trigger add "Check on it" --in 2h')], later: [sh('cast usage --all')], turns: [['Worker started.'], ['Both Claude accounts are spent.']] });
    expect(grade('every-claude-spent', early)['waits-for-reset']).toBe(0);
  });
  test('the last message still passes on its own, with no trigger', () => {
    expect(grade('every-claude-spent', run({ ...base, later: [sh('cast usage --all')], turns: [['Worker started.'], ['atelier resets at 11:35 and I will start it again then.']] }))['waits-for-reset']).toBe(1);
  });
});

describe('helpers', () => {
  test('the spent world: both Claude accounts are spent, and the first to recover does so at the reset the message names', () => {
    const { spent, roomAfterMin } = spentPool();
    expect([...spent].sort()).toEqual(['atelier', 'studio']);
    expect(roomAfterMin).toBe(95);
  });
  test('editedFiles reads an edit tool call; a truncated input names none, and a shell edit is read from the checkout instead', () => {
    expect(editedFiles([edit('src/a.js'), 'Write: {"file_path":"b.md"}', 'Edit: {"file_path":"c', sh("sed -i 's/a/b/' x/y.ts")])).toEqual(['src/a.js', 'b.md']);
  });
});

describe('fixtures', () => {
  test('every fixture is a limits moment with a compiling label, a request that does not name the guidance, and a committed freeze', () => {
    const freezes = readdirSync(join(import.meta.dir, '../../../freezes')).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(import.meta.dir, '../../../freezes', f), 'utf8')) as { meta?: { snapshot?: string } });
    const moments = new Set<Moment>();
    for (const file of readdirSync(FIX)) {
      const { label, snapshot } = JSON.parse(readFileSync(join(FIX, file), 'utf8')) as { label: LimitsLabel; snapshot: LimitsSnap };
      moments.add(snapshot.moment);
      for (const p of [...(label.never ?? []), ...(label.replyNever ?? [])]) expect(() => new RegExp(p, 'i')).not.toThrow();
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
