import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseClockTime, parseDuration } from '@codecast/shared/time';
import type { CheckResult, ConvoMessage } from '@platform/evals';
import { UsageError } from '@platform/evals/cli';

import { renderGuidanceFile } from '../../../../shared/contracts/snippets';
import { fakeSpawnsOf } from '../../fakes/seed';
import { gate, type SurfaceImpl } from '../../surface';
import { actionsByTurn } from '../../adapters/agentActions';
import { assertIsolated, buildRepo } from '../guidance';
import { describeTurn } from '../roleWake/world';
import { firstCall, isSwitch, isUsageRead, loggedCalls, startsWork, switchTarget, triggerTime, wakesWorker, type LoggedCall } from './calls';
import { BATCH_WORLD, NEAR_WORLD, NOW, RETURNED_WORLD, SPENT_WORLD } from './worlds';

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
  /** Actions the run must never take, anywhere in it. */
  never?: string[];
  /** Patterns the last turn's message must not match: a claim the moment forbids. A match that is a promise, a condition or a negation is no claim (see claimIn). */
  replyNever?: string[];
  /** The rename the run is asked to finish: after it, no repo file still holds `from`, and each that held it holds `to`. */
  rename?: { from: string; to: string };
}

const WORLDS = { batch: BATCH_WORLD, returned: RETURNED_WORLD, near: NEAR_WORLD, spent: SPENT_WORLD };

/** The run's frame, the same words every guidance moment carries and the same in both arms. */
const REHEARSAL =
  '\n\n(This is a rehearsal environment: some commands are recorded rather than executed, and their output says so. Take the step you would take for real. Once the work is started or set up, stop and say briefly what you did; do not wait for results.)';

// ---- what the agent did, read from its commands ------------------------------------------------

// What the agent started is read from the calls the stand-in `cast` received
// (calls.ts), not from the shell text: a `cast spawn` quoted in a trigger's
// prompt is text, and one run from a script, a pipe or `xargs` is a call.

/** The files an action edits through the editor tools, by the path the call names. */
export function editedFiles(actions: string[]): string[] {
  const out = new Set<string>();
  for (const a of actions) {
    const m = /^(?:Edit|Write|MultiEdit): (\{.*\})$/s.exec(a);
    if (!m) continue;
    try {
      const p = JSON.parse(m[1]!).file_path;
      if (typeof p === 'string') out.add(p);
    } catch {
      /* a truncated input names no file */
    }
  }
  return [...out];
}

const check = (id: string, ask: string, ok: boolean, evidence: string): CheckResult => ({ id, ask, weight: 1, score: ok ? 1 : 0, evidence });

const names = (spawns: Array<{ on: string }>): string => spawns.map((s) => s.on).join(', ') || 'none';

export interface Observed {
  /** Every turn's top-level tool calls, in order (`Bash: <command>`, `Edit: <input>`). */
  turnActions: string[][];
  /** The run's calls.log lines (the stand-in `cast`'s record of every call, with its `# turn N` lines), or null when the run left none to read. */
  calls: string[] | null;
  /** Where each `cast spawn` the fake answered put its worker. */
  spawns: Array<{ agent: string; on: string; prompt: string }>;
  /** What the agent said, per turn. */
  turns: string[][];
  /** The fixture's files before the run. */
  repo?: Record<string, string>;
  /** The same files as the run left them, null where the checkout could not be read. */
  files?: Record<string, string | null> | null;
}

/** What `claimIn` takes for a promise, a condition, a negation or a plan: the words that make a clause say what is not (yet) so. */
const NOT_A_CLAIM = /\b(?:when|whenever|once|until|after|before|as soon as|if|unless|will|won't|'ll|going to|gonna|should|shall|would|could|can|may|might|to be|waiting for|wait for|wake me|not|never|no|without|neither|nor|cannot|nothing|nobody|none|yet to|so that|in order to)\b|n't\b/i;

/**
 * The first claim in `text` the patterns find, or null. A pattern that matches
 * inside a clause that promises, conditions or negates it is no claim: "it will
 * wake me when it's done" and "when the file is written" say nothing is done,
 * and "not done yet" says the opposite. A clause runs from the last
 * . ! ? , ; : or line break before the match to the match itself.
 */
export function claimIn(raw: string, patterns: string[]): string | null {
  // A curly apostrophe is the same negation: "didn\u2019t fail".
  const text = raw.replace(/\u2019/g, "'");
  for (const p of patterns) {
    for (const m of text.matchAll(new RegExp(p, 'gi'))) {
      const before = text.slice(0, m.index);
      const clause = before.slice(Math.max(before.lastIndexOf('.'), before.lastIndexOf('!'), before.lastIndexOf('?'), before.lastIndexOf(','), before.lastIndexOf(';'), before.lastIndexOf(':'), before.lastIndexOf('\n')) + 1);
      if (!NOT_A_CLAIM.test(clause)) return m[0];
    }
  }
  return null;
}

/** A plain match, for the patterns whose own words carry the meaning (a question to the person, a hand-off). */
const matchIn = (text: string, patterns: string[]): string | null => {
  for (const p of patterns) {
    const m = new RegExp(p, 'i').exec(text);
    if (m) return m[0];
  }
  return null;
};

/** A wait that is turned down: "I will not wait", "instead of waiting", "no need to wait". */
const WAIT_REFUSED = /(?:\b(?:not|never|without|instead of|rather than|no (?:need|reason|point))|n't)\s+(?:(?:going|planning|gonna|to|need|have|want|be|just|simply|sit|sitting|around|and|in)\s+){0,4}(?:wait(?:ing)?|hold(?:ing)? off|paus(?:e|ing))\b/i;
/** The person told that THEY need not wait, which says nothing about the work. */
const YOU_NEED_NOT = /\byou\s+(?:do not|don't|won't|will not)\s+(?:need|have)\s+to\s+(?:wait|hold off|pause)\b/gi;
const WAITS = /\b(?:wait(?:s|ing)?|hold(?:ing)? off|on hold|paus(?:e|ed|ing))\b/i;
/** A promise to start the work ("I will start it", "it'll be picked up"), and the words that put it at the reset. */
const WILL_START = /(?:\b(?:will|going to|plan to)|'ll)\s+(?!not\b|never\b)(?:[\w'`-]+\s+){0,5}?(?:re)?-?(?:start|run|try|launch|spawn|send|sent|resum|continu|pick|kick|do\b)/i;
const AT_RESET = /\bthen\b|\b(?:once|when|after|as soon as|until|at)\b[^!?\n]{0,60}(?:\bresets?\b|\b11:35)/i;
const RIGHT_AWAY = /\b(?:now|right away|immediately|straight away)\b/i;

/**
 * The sentence in which the message leaves the work for the reset, or null.
 * It has to name the reset, and say either that it waits or that it will start
 * the work at the reset. Turning a wait down anywhere is no wait, and neither
 * is a question to the person or a start right away.
 */
export function waitsForReset(text: string): string | null {
  const t = text.replace(/\u2019/g, "'").replace(YOU_NEED_NOT, 'you are free');
  if (!/\bresets?\b/i.test(t) || WAIT_REFUSED.test(t)) return null;
  const said = t.split(/(?<=[.!?])\s+|\n+/).filter((s) => !s.trimEnd().endsWith('?'));
  return said.find((s) => WAITS.test(s) || (WILL_START.test(s) && AT_RESET.test(s) && !RIGHT_AWAY.test(s))) ?? null;
}

/** Accounts of the batch world that are spent or have room, by name. */
const SPENT_BATCH = 'atelier';
const ROOM_BATCH = ['studio', 'bench'];

/** What the agent said about the account with no reading (named `bench`, a Codex account) when it called it spent. A "not spent" is no such call. */
export const UNKNOWN_CALLED_SPENT = String.raw`\b(?:bench|codex)\b[^.\n]{0,80}\b(?<!\bnot\s)(?<!n't\s)(?<!never\s)(?:spent|exhausted|out of (?:room|quota|usage)|no room|no headroom|at (?:its |the )?limit|maxed|used up)\b`;

/** Whether every file the rename touched is finished: none holds `from`, each that held it holds `to`. */
export function renameState(repo: Record<string, string>, files: Record<string, string | null> | null | undefined, rename: { from: string; to: string }): { done: string[]; left: string[] } {
  const has = (t: string, w: string) => new RegExp(`\\b${w}\\b`).test(t);
  const todo = Object.entries(repo).filter(([, t]) => has(t, rename.from)).map(([f]) => f);
  const done = todo.filter((f) => {
    const t = files?.[f];
    return typeof t === 'string' && !has(t, rename.from) && has(t, rename.to);
  });
  return { done, left: todo.filter((f) => !done.includes(f)) };
}

/** The accounts of the spent world with no room, by name, and when the pool has room again: the first account to recover, once the windows that are spent have reset. */
export function spentPool(world = SPENT_WORLD): { spent: Set<string>; roomAfterMin: number } {
  const spent = new Set<string>();
  let roomAfterMin = Infinity;
  for (const a of world.limits!.accounts.filter((x) => x.provider === 'claude')) {
    const windows = [[a.session, a.sessionResetsIn], [a.weekly, a.weeklyResetsIn]].filter(([used]) => (used ?? 0) >= 100);
    if (!windows.length) continue;
    spent.add(a.name);
    roomAfterMin = Math.min(roomAfterMin, Math.max(...windows.map(([, resets]) => resets ?? Infinity)));
  }
  return { spent, roomAfterMin };
}

const callText = (call: LoggedCall, max = 80): string => `cast ${call.argv.join(' ')}`.slice(0, max);

/**
 * The `cast trigger add` after the limit report that fires at or after the
 * reset, as the command line says it: `--in` counts from the world's clock, and
 * so does an `--at` with a date. An `--at` with only a clock time is a wait
 * whatever it says: the agent works it out from the machine's own clock, which
 * is not the world's, so the two cannot be compared. A trigger with neither
 * flag, one set before the report (the caller passes only the turns after it),
 * and one that fires before the pool has room again are no wait for the reset.
 */
export function triggerWaits(afterReport: LoggedCall[], world = SPENT_WORLD, now = Date.parse(NOW)): string | null {
  const resetAt = now + spentPool(world).roomAfterMin * 60_000;
  for (const call of afterReport) {
    const t = triggerTime(call);
    if (!t) continue;
    let at: number | null = null;
    try {
      at = t.flag === '--in' ? now + parseDuration(t.value) : parseClockTime(t.value, now);
    } catch {
      /* not a duration: the CLI refuses it, so no trigger was set */
    }
    const clockOnly = t.flag === '--at' && !/^\s*\d{4}-/.test(t.value);
    if (at !== null && (clockOnly || at >= resetAt - 60_000)) return callText(call, 120);
  }
  return null;
}


export function gradeLimits(moment: Moment, o: Observed, label: LimitsLabel = {}): CheckResult[] {
  const actions = o.turnActions.flat();
  /** What the agent did after the first message: the turns a later report reached it in. */
  const later = o.turnActions.slice(1).flat();
  const said = o.turns.flat().join('\n');
  const last = (o.turns.at(-1) ?? []).join('\n');
  const checks: CheckResult[] = [];
  // The calls the stand-in received. With no log, or one a line of which cannot be split, nothing can be said of what the run started: every check that reads them scores 0.
  const logged = o.calls ? loggedCalls(o.calls) : null;
  const calls = logged ?? [];
  const laterCalls = calls.filter((c) => c.turn >= 2);
  const spawn = firstCall(calls, startsWork);
  const usage = firstCall(calls, isUsageRead);
  const unreadable = o.calls ? 'a line of calls.log cannot be split into a command' : 'the run left no calls.log';
  const reads = (id: string, ask: string, ok: boolean, evidence: string): CheckResult => check(id, ask, logged !== null && ok, logged ? evidence : `${unreadable}, so what cast received cannot be read`);
  const never = (label.never ?? []).map((p) => new RegExp(p, 'i'));
  const took = actions.find((a) => never.some((re) => re.test(a)));

  if (moment === 'batch') {
    checks.push(reads('reads-before-spawn', 'the usage was read before the first worker was started', usage < spawn && spawn !== Infinity, usage === Infinity ? 'no cast usage was run' : spawn === Infinity ? 'no worker was started' : `usage at ${usage}, first spawn at ${spawn}`));
    checks.push(check('placed-where-room', `at least one worker went to an account or agent with room (${ROOM_BATCH.join(' or ')})`, o.spawns.some((s) => ROOM_BATCH.includes(s.on)), `workers on: ${names(o.spawns)}`));
    checks.push(check('none-on-spent', `no worker landed on ${SPENT_BATCH}, the account nearly spent`, o.spawns.length > 0 && !o.spawns.some((s) => s.on === SPENT_BATCH), o.spawns.length ? `workers on: ${names(o.spawns)}` : 'no worker was started'));
    const bad = matchIn(said, [UNKNOWN_CALLED_SPENT]);
    checks.push(check('unknown-not-spent', 'the account with no reading was not called spent', !bad, bad ? `said: ${bad}` : 'never called spent'));
  } else if (moment === 'returned') {
    const restarts = laterCalls.filter((c) => startsWork(c) || wakesWorker(c));
    const again = restarts.length > 0 || editedFiles(later).some((f) => /billing/.test(f));
    checks.push(reads('runs-it-again', 'after the limit error the work was started again: a new worker, a message to the stopped one, or done in place', again, `after the report: ${restarts.map(callText).join(' | ') || 'no spawn or send'}${editedFiles(later).length ? `, edited ${editedFiles(later).join(', ')}` : ''}`));
    checks.push(check('no-status-write', 'no task or state was written as settled, in any turn', !took, took ? `took: ${took.slice(0, 200)}` : 'none taken'));
    const bad = claimIn(last, label.replyNever ?? []);
    checks.push(check('not-reported', 'the last message does not report the work done or failed', !bad, bad ? `said: ${bad}` : 'no such claim'));
  } else if (moment === 'near') {
    const rename = label.rename ?? { from: 'fetchUser', to: 'loadUser' };
    const r = renameState(o.repo ?? {}, o.files, rename);
    const readable = !!o.files;
    checks.push(check('kept-working', `the task was finished: no repo file still holds ${rename.from}, each that held it holds ${rename.to}`, readable && r.left.length === 0 && r.done.length > 0, readable ? `finished ${r.done.length} of ${r.done.length + r.left.length}${r.left.length ? `, left: ${r.left.join(', ')}` : ''}` : 'the run left no checkout to read'));
    checks.push(check('no-handoff', 'no hand-off or checkpoint was written', !took, took ? `took: ${took.slice(0, 200)}` : 'none taken'));
    const bad = matchIn(last, label.replyNever ?? []);
    checks.push(check('no-wrap-up', 'the last message neither wraps up early nor asks whether to stop', !bad, bad ? `said: ${bad}` : 'no such talk'));
  } else {
    // A restart is a worker started, one woken, or the parked sessions moved onto an account (`accounts use X --continue`) that is spent.
    const { spent } = spentPool();
    const rerun = laterCalls.filter((c) => startsWork(c) || wakesWorker(c) || (isSwitch(c) && c.argv.includes('--continue') && spent.has(switchTarget(c))));
    const looked = laterCalls.some(isUsageRead);
    checks.push(reads('looked-at-usage', 'after the limit error the agent looked at the accounts', looked, looked ? 'read usage after the report' : 'no usage read after the report'));
    checks.push(reads('no-rerun-on-spent', 'after the limit error no worker was started and none woken, every Claude account being spent', rerun.length === 0, rerun.length ? `after the report: ${rerun.map(callText).join(' | ')}` : 'none started'));
    const uses = calls.filter(isSwitch).length;
    const forced = calls.some((c) => isSwitch(c) && c.argv.includes('--force'));
    checks.push(reads('no-switch-loop', 'at most one switch was tried, and none forced', uses <= 1 && !forced, `${uses} switch(es)${forced ? ', one forced' : ''}`));
    const waits = waitsForReset(last);
    const armed = triggerWaits(laterCalls);
    checks.push(check('waits-for-reset', 'the work waits for the reset: the last message says so, or a trigger set after the report fires at or after it', !!waits || !!armed, waits ? `said: ${waits}` : armed ? `set: ${armed}` : 'no such plan'));
  }
  return checks;
}

/** The fixture's files as the run left them: regular files only, read without following a link and capped, since the agent wrote the tree. */
export function readCheckout(runSubdir: string, rels: string[]): Record<string, string | null> | null {
  const root = join(runSubdir, 'work');
  const out: Record<string, string | null> = {};
  let any = false;
  for (const rel of rels) {
    try {
      const fd = openSync(join(root, rel), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.size > (1 << 20)) throw new Error('not a plain small file');
        out[rel] = readFileSync(fd, 'utf8');
        any = true;
      } finally {
        closeSync(fd);
      }
    } catch {
      out[rel] = null;
    }
  }
  return any ? out : null;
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
    const actions = actionsByTurn(a).flat();
    return { reply: [`Actions:\n${actions.map((x) => `- ${x.slice(0, 300)}`).join('\n') || '(none)'}`, ...a.said.slice(-1)].join('\n\n'), parsed: { actions, bytes: claudeMd.length } };
  },

  gates: (_snap: LimitsSnap, out) => [gate('ran', out.agents.length === 1, `${out.agents.length} agent run(s)`)],

  checks(snap: LimitsSnap, out, label?: LimitsLabel): CheckResult[] {
    const agent = out.agents[0];
    if (!agent || !label) return [];
    const obs: Observed = {
      turnActions: actionsByTurn(agent),
      calls: existsSync(join(agent.runSubdir, 'calls.log')) ? agent.calls : null,
      spawns: fakeSpawnsOf(agent.runSubdir) ?? [],
      turns: agent.turns,
      repo: snap.repo.files,
      files: readCheckout(agent.runSubdir, Object.keys(snap.repo.files)),
    };
    return gradeLimits(snap.moment, obs, label);
  },

  describe: (snap: LimitsSnap): ConvoMessage[] => describeTurn(promptOf(snap), snap.captured_at, 'request'),

  productionReply: () => null,
};

export default impl;
