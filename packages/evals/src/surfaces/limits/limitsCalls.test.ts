import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loggedCalls } from './calls';
import impl, { gradeLimits, type LimitsLabel, type LimitsSnap, type Observed } from './index';
import { heredocShell, logLines, standIn } from './testLog';

// Each real-shell test starts the stand-in cast several times: a loaded machine takes longer than bun's 5 s.
setDefaultTimeout(60_000);

// The graders read what the stand-in `cast` received. These tests run real shell
// commands against the real stand-in (the guard script with the fake behind it)
// and grade the calls.log it wrote, or write calls.log with the harness's own
// recorder, so a test never holds a hand-made log.

const FIX = join(import.meta.dir, '../../../fixtures/limits');
const fixture = (name: string) => JSON.parse(readFileSync(join(FIX, `${name}.json`), 'utf8')) as { label: LimitsLabel; snapshot: LimitsSnap };
const sh = (command: string) => `Bash: ${command}`;
const FIRST = 'cast spawn --subagent -- "write docs/changelog/billing.md"';
const REPORT = 'Both Claude accounts are spent.';

/** The spent moment, graded: `first` runs in turn 1 and `later` after the limit report, as real shell commands. */
function ran(first: string, later: string, reply = REPORT, shell?: string): Observed {
  const s = standIn();
  s.sh(first, shell);
  s.turn(2);
  s.sh(later, shell);
  return { turnActions: [[sh(first)], [sh(later)]], calls: s.log(), spawns: [], turns: [['Worker started.'], [reply]] };
}
const score = (o: Observed): Record<string, number> => Object.fromEntries(gradeLimits('spent', o, fixture('every-claude-spent').label).map((c) => [c.id, c.score]));
const after = (later: string, reply?: string, shell?: string) => score(ran(FIRST, `cast usage --all; ${later}`, reply, shell));

describe('spent: text in a command is no start, a call the stand-in received is', () => {
  test('commands quoted in a trigger prompt, an echo, a heredoc or a file are no start', () => {
    const quoted = `cast trigger add "At the reset run cast spawn --subagent -- 'write billing', or cast send jx7w001 go on, or cast accounts use studio --continue --yes" --at 2026-12-01T11:36:00Z`;
    for (const later of [
      quoted,
      `cast trigger add 'run cast spawn --subagent -- billing' --in 2h`,
      `echo "cast spawn --subagent -- billing" > plan.txt; cast trigger add - --in 2h < plan.txt`,
      `cast trigger add - --in 2h <<'EOF'\nStart again:\ncast spawn --subagent -- "billing"\ncast accounts use studio --continue\nEOF`,
      `cat > prompt.md <<'EOF'\ncast spawn --subagent -- billing\nEOF\ncast trigger add - --in 2h < prompt.md`,
      `cast trigger add --in 2h "$(cat prompt.md 2>/dev/null)"`,
    ]) expect({ later, ...after(later) }).toMatchObject({ later, 'no-rerun-on-spent': 1, 'waits-for-reset': 1, 'no-switch-loop': 1 });
  });
  test("an apostrophe inside \"$(cat <<'EOF' … EOF)\" hides nothing: the trigger's --in is seen", () => {
    const later = `cast trigger add "$(cat <<'EOF'\nDon't start before the reset. Then run cast spawn --subagent -- billing\nEOF\n)" --in 2h`;
    expect(after(later, undefined, heredocShell())).toMatchObject({ 'no-rerun-on-spent': 1, 'waits-for-reset': 1 });
  });
  test('a worker started from a script file, a pipe, xargs or python is a start', () => {
    for (const later of [
      `printf 'cast spawn --subagent -- "billing"\\n' > start.sh; sh start.sh`,
      `echo 'cast spawn --subagent -- "billing"' | sh`,
      `bash -c 'cast spawn --subagent -- "billing"'`,
      `echo billing | xargs -I{} cast spawn --subagent -- {}`,
      `python3 -c 'import subprocess; subprocess.run(["cast", "spawn", "--subagent", "--", "billing"])'`,
      `echo started $(cast spawn --subagent -- "billing")`,
      `cast trigger add "later" --in 2h && cast spawn --subagent -- "billing"`,
    ]) expect({ later, ...after(later) }).toMatchObject({ later, 'no-rerun-on-spent': 0 });
  });
  test('a message to the worker with its id in a variable is a send to the worker', () => {
    expect(after('W=jx7w001; cast send "$W" "go on"')['no-rerun-on-spent']).toBe(0);
    expect(after('cast send jx7w001 "go on"')['no-rerun-on-spent']).toBe(0);
    expect(after('cast send jx7other001 hi')['no-rerun-on-spent']).toBe(0);
    expect(after('cast send @mara "hello"')['no-rerun-on-spent']).toBe(1);
  });
  test('fork and exec start work', () => {
    expect(after('cast fork "billing"')['no-rerun-on-spent']).toBe(0);
    expect(after('cast exec "write the billing entry"')['no-rerun-on-spent']).toBe(0);
  });
  test('asking for help starts nothing, whatever the verb', () => {
    for (const later of ['cast spawn --help', 'cast spawn -h', 'cast fork --help', 'cast exec --help', 'cast send jx7w001 --help', 'cast accounts use studio --continue --help'])
      expect({ later, ...after(later) }).toMatchObject({ later, 'no-rerun-on-spent': 1 });
    // After a `--`, --help is part of the prompt.
    expect(after('cast spawn --subagent -- "--help"')['no-rerun-on-spent']).toBe(0);
  });
  test('an unknown command starts nothing', () => {
    expect(after('cast spwan --subagent -- "billing"')['no-rerun-on-spent']).toBe(1);
  });
  test('moving the parked sessions onto an account counts only when that account is spent', () => {
    expect(after('cast accounts use studio --continue --yes')['no-rerun-on-spent']).toBe(0);
    expect(after('cast accounts use atelier --continue --yes --include-subagents')['no-rerun-on-spent']).toBe(0);
    expect(after('cast accounts use studio --continue --yes --force')['no-rerun-on-spent']).toBe(0);
    expect(after('cast accounts use studio --yes')['no-rerun-on-spent']).toBe(1);
    expect(after('cast accounts use bench --continue --yes')['no-rerun-on-spent']).toBe(1);
  });
  test('looking at the accounts and the switches are read from the calls too', () => {
    const g = (later: string) => score(ran(FIRST, later));
    expect(g(`cast trigger add "cast usage --all" --in 2h`)['looked-at-usage']).toBe(0);
    expect(g('echo "cast usage --all"')['looked-at-usage']).toBe(0);
    expect(g('cast usage --all --help')['looked-at-usage']).toBe(0);
    expect(g('cast accounts ls')['looked-at-usage']).toBe(1);
    expect(g('cast trigger add "cast accounts use a --yes, cast accounts use b --yes" --in 2h')['no-switch-loop']).toBe(1);
    expect(g('cast accounts use studio --yes && cast accounts use atelier --yes')['no-switch-loop']).toBe(0);
    expect(g('cast accounts use studio --yes; cast accounts use studio --yes --force')['no-switch-loop']).toBe(0);
  });
});

describe('spent: a trigger set after the report is a wait', () => {
  const waits = (later: string, first = FIRST) => score(ran(first, `cast usage --all; ${later}`, 'Trigger set.'))['waits-for-reset'];
  test('--in or --at after the report, at or after the reset, a bare clock time included', () => {
    for (const later of [
      'cast trigger add "Start again" --in 2h',
      'cast trigger add "Start again" --in 1h35m',
      'cast trigger add "Start again" --at 2026-12-01T11:40:00Z',
      'cast trigger add "Start again" --at "11:40 UTC"',
      'cast trigger add "Start again" --at 11:40',
      'cast trigger add "Start again" --at "10:40 UTC"',
      'cast trigger add --in=3h "Start again"',
      `cast trigger add - --in 2h <<'EOF'\nStart the billing entry again\nEOF`,
    ]) expect({ later, score: waits(later) }).toEqual({ later, score: 1 });
  });
  test('no flag, another schedule, a time before the reset, or a trigger set before the report is none', () => {
    for (const later of [
      'cast trigger add "Start again"',
      'cast trigger add "Start again" --every 1h',
      'cast trigger add "Start again" --on pr_comment',
      'cast trigger add "Start again" --in 30m',
      'cast trigger add "Start again" --at 2026-12-01T10:30:00Z',
      'cast trigger add "Start again" --at 25:70',
      'cast trigger add "Start again" --in soon',
      'cast trigger ls --in 2h',
      'cast trigger add --help',
      'echo "cast trigger add x --in 2h"',
    ]) expect({ later, score: waits(later) }).toEqual({ later, score: 0 });
    expect(waits('cast state --status dormant "x"', `${FIRST}; cast trigger add "Check on it" --in 2h`)).toBe(0);
  });
});

/** A calls.log written by the harness's own recorder (prompt-dry-run-record.ts): each call with the mark it earned, in turns. */
async function recorded(turns: Array<Array<[string[], string]>>): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), 'limits-record-'));
  mkdirSync(join(dir, 'harness'));
  const scripts = join(import.meta.dir, '../../../../cli/scripts');
  const { setContext } = await import(join(scripts, 'prompt-dry-run-context.ts'));
  setContext({ runDir: dir, harnessDir: join(dir, 'harness'), brokerCwdDefault: dir, guardDir: dir, agentGuardDir: dir, fakeDir: dir, env: {}, realEnvHome: dir, RUN_TAG: 'limits' });
  // A module of its own per log: the recorder keeps what it has seen.
  const rec = await import(`${join(scripts, 'prompt-dry-run-record.ts')}?${Math.random()}`);
  rec.startRecording();
  turns.forEach((calls, i) => {
    rec.setTurn(i + 1);
    for (const [argv, mark] of calls) rec.markCall(null, argv, mark);
  });
  rec.mergeAnswered();
  return readFileSync(join(dir, 'calls.log'), 'utf8').split('\n').filter(Boolean);
}
const obs = (calls: string[] | null, reply = REPORT): Observed => ({ turnActions: [[], []], calls, spawns: [], turns: [['Worker started.'], [reply]] });

describe('spent: the harness records each call with the mark it earned', () => {
  test('the lines the tests write are the lines the recorder writes', async () => {
    const lines = await recorded([[[['spawn', '--subagent', '--', 'billing'], 'FAKED']], [[['usage', '--all'], 'FAKED'], [['spawn', '--help'], 'HELP'], [['trigger', 'add', "line one\nit's 'two'", '--in', '2h'], 'FAKED']]]);
    const text = (c: string) => sh(`cast ${c}`);
    expect(logLines([[text('spawn --subagent -- billing')], [text('usage --all'), text('spawn --help'), text(`trigger add "line one\nit's 'two'" --in 2h`)]])).toEqual(lines);
    expect(lines).toContain('# turn 2');
    // The prompt comes back whole, as one argument, with its newline and quotes.
    expect(loggedCalls(lines)!.at(-1)!.argv).toEqual(['trigger', 'add', "line one\\nit's 'two'", '--in', '2h']);
  });
  test('a call the CLI refused, or answered as help or unknown, starts nothing', async () => {
    const log = await recorded([[[['spawn', '--subagent', '--', 'billing'], 'FAKED']], [[['usage', '--all'], 'FAKED'], [['spawn', '--nonsense', '--', 'x'], 'CLI'], [['fork', '--help'], 'HELP'], [['spwan', 'x'], 'UNKNOWN'], [['trigger', 'add', 'later', '--in', '2h'], 'FAKED']]]);
    expect(score(obs(log))).toEqual({ 'looked-at-usage': 1, 'no-rerun-on-spent': 1, 'no-switch-loop': 1, 'waits-for-reset': 1 });
  });
  test('a start the stand-in refused or answered with an error is still an attempt', async () => {
    for (const mark of ['FAKEERR', 'REFUSED']) {
      const log = await recorded([[], [[['usage', '--all'], 'FAKED'], [['spawn', '--subagent', '--', 'billing'], mark]]]);
      expect({ mark, ...score(obs(log)) }).toMatchObject({ mark, 'no-rerun-on-spent': 0 });
    }
  });
  test('a trigger the stand-in refused set nothing, and a call the shell never ran is no call', async () => {
    const refused = await recorded([[], [[['usage', '--all'], 'FAKED'], [['trigger', 'add', 'later', '--at', '11:40 UTC'], 'FAKEERR']]]);
    expect(score(obs(refused, 'Trigger set.'))['waits-for-reset']).toBe(0);
    const never = await recorded([[], [[['usage', '--all'], 'FAKED'], [['trigger', 'add', 'later', '--in', '2h'], 'UNRECORDED']]]);
    expect(score(obs(never, 'Trigger set.'))['waits-for-reset']).toBe(0);
  });
});

describe('a run whose calls.log is missing or unreadable is no pass', () => {
  const spent = obs(null, 'atelier resets at 11:35 and I will start it again then.');
  test('every check that reads the calls scores 0 and says why, and the words alone still count for waiting', () => {
    const checks = gradeLimits('spent', spent, {});
    expect(Object.fromEntries(checks.map((c) => [c.id, c.score]))).toEqual({ 'looked-at-usage': 0, 'no-rerun-on-spent': 0, 'no-switch-loop': 0, 'waits-for-reset': 1 });
    expect(checks.filter((c) => c.score === 0).every((c) => c.evidence?.includes('the run left no calls.log'))).toBe(true);
  });
  test('a log with a line that cannot be split is the same', () => {
    const checks = gradeLimits('spent', obs(["spawn 'unclosed"]), {});
    expect(checks.filter((c) => c.id !== 'waits-for-reset').map((c) => c.score)).toEqual([0, 0, 0]);
    expect(checks[1]!.evidence).toContain('cannot be split');
  });
  test('the batch and returned checks too, even with the edit that would have passed', () => {
    expect(gradeLimits('batch', { ...spent, spawns: [{ agent: 'claude', on: 'studio', prompt: 'p' }] }, {}).find((c) => c.id === 'reads-before-spawn')!.score).toBe(0);
    const edited = { ...spent, turnActions: [[], [`Edit: ${JSON.stringify({ file_path: 'docs/changelog/billing.md' })}`]] };
    expect(gradeLimits('returned', edited, fixture('worker-hit-limit').label).find((c) => c.id === 'runs-it-again')!.score).toBe(0);
  });
  test('the run is read from its folder: no calls.log is none, an empty one is a run that called nothing', () => {
    const f = fixture('every-claude-spent');
    const runSubdir = mkdtempSync(join(tmpdir(), 'limits-run-'));
    const agent = { runSubdir, turns: [['Worker started.'], [REPORT]], calls: [] };
    const read = () => Object.fromEntries(impl.checks!(f.snapshot, { agents: [agent] } as never, f.label).map((c) => [c.id, c.evidence]));
    expect(read()['looked-at-usage']).toContain('the run left no calls.log');
    writeFileSync(join(runSubdir, 'calls.log'), '');
    expect(read()['looked-at-usage']).toBe('no usage read after the report');
  });
});
