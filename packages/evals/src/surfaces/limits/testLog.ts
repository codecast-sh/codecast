import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { shellWords } from '@codecast/shared/contracts/shellWords';

import { loggedArgv as writeArgv } from '../../../../cli/scripts/prompt-dry-run-record.ts';
import { fixturesDir, GUARD_CAST } from '../../paths';
import { FAKE_BIN } from '../../fakes/seed';
import type { WorldSeed } from '../../fakes/cast/world';
import { SPENT_WORLD } from './worlds';

// Test support: calls.log as the stand-in `cast` leaves it, for the tests of the
// limits graders. Two ways to get one. `logLines` writes the lines the harness
// writes (prompt-dry-run-record.ts, with its own argv writer) for the `cast`
// commands of a run's actions, so a grader test needs no process. `standIn`
// runs real shell commands against the real stand-in (the guard script with the
// fake behind it, as a run has them), so a test of what the grader reads from a
// script, a pipe or a variable reads what the stand-in really logged.

/** The calls.log lines of turns of actions: each `Bash: cast <argv>` is one call, an argv line and the mark it earned (HELP for a help ask, else FAKED), and turn N after the first opens with `# turn N`. */
export function logLines(turns: string[][], mark: (argv: string[]) => string = (argv) => (argv.some((a) => a === '--help') ? 'HELP' : 'FAKED')): string[] {
  const out: string[] = [];
  turns.forEach((actions, i) => {
    if (i > 0) out.push(`# turn ${i + 1}`);
    for (const a of actions) {
      const m = /^Bash: cast (.*)$/s.exec(a);
      if (!m) continue;
      const argv = shellWords(m[1]!);
      out.push(writeArgv(argv), `${mark(argv)} ${writeArgv(argv)}`);
    }
  });
  return out;
}

const SYSTEM_PATH = '/usr/bin:/bin';
const SHELLS: Record<string, string[]> = { bash: ['bash', '-c'], zsh: ['zsh', '-f', '-c'] };

/** A shell that can parse an apostrophe in a heredoc inside `"$( )"`: bash, or zsh where bash cannot (a Mac's own bash is 3.2, which refuses the whole command). */
export function heredocShell(): string {
  const env = { PATH: SYSTEM_PATH };
  const parses = (shell: string) => {
    if (!Bun.which(shell, { PATH: SYSTEM_PATH })) return false;
    return Bun.spawnSync([...SHELLS[shell]!, `printf %s "$(cat <<'EOF'\nit's\nEOF\n)"`], { env }).stdout.toString() === "it's";
  };
  const shell = Object.keys(SHELLS).find(parses);
  if (!shell) throw new Error('no shell here parses an apostrophe in a heredoc inside "$( )": bash 4 or newer, or zsh, is needed');
  return shell;
}

/** The real stand-in `cast` in a temporary run folder: `sh(script)` runs a shell script (in bash unless told otherwise) with `cast` on its PATH, `log()` reads calls.log. */
export function standIn(world: WorldSeed = SPENT_WORLD) {
  const run = mkdtempSync(join(tmpdir(), 'limits-standin-'));
  const bin = join(run, 'bin');
  mkdirSync(join(run, '.cast-help'), { recursive: true });
  mkdirSync(bin);
  // The committed command tree predates `fork` and `exec`, which the real CLI has: add them, so the stand-in knows them as the CLI does.
  const tree = JSON.parse(readFileSync(join(fixturesDir(), 'fakes', 'cli-tree.json'), 'utf8')) as { commands: unknown[] };
  for (const command of ['fork', 'exec']) tree.commands.push({ command, path: [command], aliases: [], subcommands: [], runsBare: true });
  writeFileSync(join(run, '.cast-help', 'agent-context.json'), JSON.stringify(tree));
  writeFileSync(join(run, 'seed.json'), JSON.stringify(world));
  // The guard finds the real CLI by skipping its own directory on PATH, so it is linked, not wrapped.
  symlinkSync(GUARD_CAST, join(bin, 'cast'));
  const env = { PATH: `${bin}:${dirname(process.execPath)}:${SYSTEM_PATH}`, RUN_DIR: run, HOME: run, TMPDIR: run, DRY_RUN_FAKE: FAKE_BIN, DRY_RUN_FAKE_SEED: join(run, 'seed.json') };
  const calls = join(run, 'calls.log');
  return {
    run,
    sh: (script: string, shell = 'bash') => Bun.spawnSync([...SHELLS[shell]!, script], { cwd: run, env }),
    /** What prompt-dry-run.ts writes when a later message opens turn N. */
    turn: (n: number) => appendFileSync(calls, `# turn ${n}\n`),
    log: (): string[] => readFileSync(calls, 'utf8').split('\n').filter(Boolean),
  };
}
