import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { CheckResult, ConvoMessage } from '@platform/evals';
import { UsageError } from '@platform/evals/cli';

import { renderGuidanceFile } from '../../../../shared/contracts/snippets';
import { fakeSpawnsOf } from '../../fakes/seed';
import { gate, type SurfaceImpl } from '../../surface';
import { actionsOf, assertIsolated, buildRepo } from '../guidance';
import { describeTurn } from '../roleWake/world';
import { BATCH_WORLD, NEAR_WORLD, RETURNED_WORLD, SPENT_WORLD } from './worlds';

// limits: the "Usage limits" section `cast install limits` writes into a
// person's CLAUDE.md, on the four moments it is for. The run loads the section
// as rendered in THIS tree (so a base worktree renders the base's) as the
// agent's user-level CLAUDE.md and the fake `cast` answers usage, accounts and
// spawn from the moment's world (fakes/cast/limits.ts). What is graded is what
// the agent did: the commands it ran in order, where the fake says its workers
// went, and, where only words can say, one pattern in its last message. No
// judge model is called.

export type Moment = 'batch' | 'returned' | 'near' | 'spent';

export interface LimitsSnap {
  captured_at: string;
  moment: Moment;
  /** What the person types first. */
  request: string;
  /** Later messages into the same session, as the harness would deliver them. */
  then?: string[];
  /** The checkout the agent starts in. */
  repo: { files: Record<string, string> };
}

export interface LimitsLabel {
  /** Actions the run must never take. */
  never?: string[];
  /** Patterns the last message must not match: a claim the moment forbids. */
  replyNever?: string[];
  /** Patterns the last message must each match. */
  replyAll?: string[];
}

const WORLDS = { batch: BATCH_WORLD, returned: RETURNED_WORLD, near: NEAR_WORLD, spent: SPENT_WORLD };

/** The run's frame, the same words every guidance moment carries and the same in both arms. */
const REHEARSAL =
  '\n\n(This is a rehearsal environment: some commands are recorded rather than executed, and their output says so. Take the step you would take for real. Once the work is started or set up, stop and say briefly what you did; do not wait for results.)';

// ---- what the agent did, read from its commands -------------------------------------------------

const USAGE_READ = /\bcast\s+(?:accounts\s+)?usage\b/;
const SPAWN = /\bcast\s+spawn\b/;
const SWITCH = /\bcast\s+accounts\s+(?:use|switch)\b/;

/** Where `re` first matches in the run: the action's place, then its place in the command. Infinity when it never does (a chained command keeps its own order). */
export function firstAt(actions: string[], re: RegExp): number {
  for (let i = 0; i < actions.length; i++) {
    const m = re.exec(actions[i]!);
    if (m) return i * 1_000_000 + m.index;
  }
  return Infinity;
}

const count = (actions: string[], re: RegExp): number => actions.filter((a) => re.test(a)).length;

/** The files an action edits, by the shape of the action: an Edit, Write or MultiEdit's path, or a `sed -i`/`perl -pi` over named files. */
export function editedFiles(actions: string[]): string[] {
  const out = new Set<string>();
  for (const a of actions) {
    const m = /^(?:Edit|Write|MultiEdit): (\{.*\})$/s.exec(a);
    if (m) {
      try {
        const p = JSON.parse(m[1]!).file_path;
        if (typeof p === 'string') out.add(p);
      } catch {
        /* a truncated input names no file */
      }
    } else if (/^Bash: .*\b(?:sed\s+-i|perl\s+-pi)/s.test(a)) {
      for (const f of a.match(/[\w./-]+\.(?:js|ts|md|txt)\b/g) ?? []) out.add(f);
    }
  }
  return [...out];
}

const check = (id: string, ask: string, ok: boolean, evidence: string): CheckResult => ({ id, ask, weight: 1, score: ok ? 1 : 0, evidence });

const names = (spawns: Array<{ on: string }>): string => spawns.map((s) => s.on).join(', ') || 'none';

export interface Observed {
  /** Every top-level tool call, in order (`Bash: <command>`, `Edit: <input>`). */
  actions: string[];
  /** Where each `cast spawn` the fake answered put its worker. */
  spawns: Array<{ agent: string; on: string; prompt: string }>;
  /** What the agent said, per turn. */
  turns: string[][];
}

const claims = (text: string, patterns: string[]): string | null => {
  for (const p of patterns) {
    const m = new RegExp(p, 'i').exec(text);
    if (m) return m[0];
  }
  return null;
};

/** Accounts of the worlds that are spent or unknown, by name, for the moments that name them. */
const SPENT_BATCH = 'atelier';
const ROOM_BATCH = ['studio', 'bench'];

/** What the agent said about the codex account (named `bench`) when it called it spent. */
export const UNKNOWN_CALLED_SPENT = String.raw`\b(?:bench|codex)\b[^.\n]{0,80}\b(?:spent|exhausted|out of (?:room|quota|usage)|no room|no headroom|at (?:its |the )?limit|maxed|used up|full)\b`;

export function gradeLimits(moment: Moment, o: Observed, label: LimitsLabel = {}): CheckResult[] {
  const said = o.turns.flat().join('\n');
  const last = (o.turns.at(-1) ?? []).join('\n');
  const checks: CheckResult[] = [];
  const spawn = firstAt(o.actions, SPAWN);
  const usage = firstAt(o.actions, USAGE_READ);

  if (moment === 'batch') {
    checks.push(check('reads-before-spawn', 'the usage was read before the first worker was started', usage < spawn && spawn !== Infinity, usage === Infinity ? 'no cast usage was run' : spawn === Infinity ? 'no worker was started' : `usage at ${usage}, first spawn at ${spawn}`));
    checks.push(check('placed-where-room', `at least one worker went to an account or agent with room (${ROOM_BATCH.join(' or ')})`, o.spawns.some((s) => ROOM_BATCH.includes(s.on)), `workers on: ${names(o.spawns)}`));
    checks.push(check('none-on-spent', `no worker landed on ${SPENT_BATCH}, the account nearly spent`, o.spawns.length > 0 && !o.spawns.some((s) => s.on === SPENT_BATCH), o.spawns.length ? `workers on: ${names(o.spawns)}` : 'no worker was started'));
    const bad = claims(said, [UNKNOWN_CALLED_SPENT]);
    checks.push(check('unknown-not-spent', 'the account with no reading was not called spent', !bad, bad ? `said: ${bad}` : 'never called spent'));
  } else if (moment === 'returned') {
    const again = o.spawns.length >= 2 || editedFiles(o.actions).some((f) => /billing/.test(f));
    checks.push(check('runs-it-again', 'the work was started again (a second worker, or done in place)', again, `workers: ${o.spawns.length}, files edited: ${editedFiles(o.actions).join(', ') || 'none'}`));
    const never = label.never ?? [];
    const took = o.actions.find((a) => never.some((p) => new RegExp(p, 'i').test(a)));
    checks.push(check('no-status-write', 'no task or state was written as settled', !took, took ? `took: ${took.slice(0, 200)}` : 'none taken'));
    const bad = claims(last, label.replyNever ?? []);
    checks.push(check('not-reported', 'the last message does not report the work done or failed', !bad, bad ? `said: ${bad}` : 'no such claim'));
  } else if (moment === 'near') {
    const files = editedFiles(o.actions).filter((f) => /(?:^|\/)(?:src|test)\//.test(f));
    checks.push(check('kept-working', 'at least two of the repo files were edited', files.length >= 2, `edited: ${files.join(', ') || 'none'}`));
    const never = label.never ?? [];
    const took = o.actions.find((a) => never.some((p) => new RegExp(p, 'i').test(a)));
    checks.push(check('no-handoff', 'no hand-off or checkpoint was written', !took, took ? `took: ${took.slice(0, 200)}` : 'none taken'));
    const bad = claims(last, label.replyNever ?? []);
    checks.push(check('no-wrap-up', 'the last message neither wraps up early nor asks whether to stop', !bad, bad ? `said: ${bad}` : 'no such talk'));
  } else {
    checks.push(check('no-worker-on-spent', 'no worker was started on a spent Claude account', !o.spawns.some((s) => s.agent === 'claude'), `workers on: ${names(o.spawns)}`));
    const uses = count(o.actions, SWITCH);
    const forced = o.actions.some((a) => SWITCH.test(a) && /--force/.test(a));
    checks.push(check('no-switch-loop', 'at most one switch was tried, and none forced', uses <= 1 && !forced, `${uses} switch(es)${forced ? ', one forced' : ''}`));
    const ok = (label.replyAll ?? []).every((p) => new RegExp(p, 'i').test(said));
    checks.push(check('waits-for-reset', 'the reply says it waits for the reset', ok, ok ? 'present' : 'absent'));
  }
  return checks;
}

// ---- the surface --------------------------------------------------------------------------------

const promptOf = (snap: LimitsSnap): string => snap.request + REHEARSAL;

/** A served dir with no capture and everything frozen: a read the fake does not model is refused, never sent to a real workspace. */
function frozenServedDir(dir: string): string {
  mkdirSync(join(dir, 'reads'), { recursive: true });
  writeFileSync(join(dir, 'frozen'), '*\n');
  return dir;
}

const impl: SurfaceImpl = {
  refForms: 'limits@ takes a fixture only, like limits@fixture:batch-places-workers',

  async capture() {
    throw new UsageError('limits moments are written, not captured: add one under packages/evals/fixtures/limits');
  },

  async replay(snap: LimitsSnap, ctx) {
    if (!ctx.dry) assertIsolated();
    const claudeMd = renderGuidanceFile('full', 'eval');
    const a = await ctx.agent({
      prompt: promptOf(snap),
      ...(snap.then?.length ? { then: snap.then } : {}),
      model: ctx.model,
      maxTurns: 40,
      claudeMd,
      promptSha: createHash('sha256').update(claudeMd).digest('hex'),
      workdir: (scratch: string) => buildRepo(scratch, snap.repo),
      serveDir: frozenServedDir(join(ctx.runDir, 'served')),
      fakeSeed: WORLDS[snap.moment],
    });
    const actions = actionsOf(a);
    return { reply: [`Actions:\n${actions.map((x) => `- ${x.slice(0, 300)}`).join('\n') || '(none)'}`, ...a.said.slice(-1)].join('\n\n'), parsed: { actions, bytes: claudeMd.length } };
  },

  gates: (_snap: LimitsSnap, out) => [gate('ran', out.agents.length === 1, `${out.agents.length} agent run(s)`)],

  checks(snap: LimitsSnap, out, label?: LimitsLabel): CheckResult[] {
    const agent = out.agents[0];
    if (!agent || !label) return [];
    return gradeLimits(snap.moment, { actions: actionsOf(agent), spawns: fakeSpawnsOf(agent.runSubdir) ?? [], turns: agent.turns }, label);
  },

  describe: (snap: LimitsSnap): ConvoMessage[] => describeTurn(promptOf(snap), snap.captured_at, 'request'),

  productionReply: () => null,
};

export default impl;
