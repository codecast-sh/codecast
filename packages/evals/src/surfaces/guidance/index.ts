import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { createHash } from 'node:crypto';

import type { CheckResult, ConvoMessage } from '@platform/evals';
import { UsageError } from '@platform/evals/cli';

import { renderGuidanceFile, type GuidanceMode } from '../../../../shared/contracts/snippets';
import { PRIORITIES_SESSION_CONTEXT, priorityLines } from '../../../../convex/convex/lib/prioritiesContextText';
import { buildOrchestratorStart } from '../../../../shared/contracts/prioritySessionBrief';
import { orgContextBlock, type OrgWhere } from '../../../../shared/contracts/orgWhere';
import { triggerRunFrame } from '../../../../shared/contracts/triggerLifecycle';
import { cleanChatNote } from '../../../../shared/contracts/cleanChat';
import { actionsByTurn, actionsOf } from '../../adapters/agentActions';
import { isInternalNote, isPassReply, PASS_REPLY } from '../../../../shared/contracts/passReply';
import { loadCorrection } from '../../corrections/store';
import { DRY_RUN_SCRIPT, homePaths } from '../../paths';
import { EVERY_READ, loggedArgv, writeFrozenVerbs, writeServedRead } from '../../served';
import { gate, type AgentResult, type SurfaceImpl } from '../../surface';
import { captureFromFile, fileRefForm } from '../changesCommon';
import { describeTurn } from '../roleWake/world';
import { shellCommands } from './shell';

// guidance: the codecast sections `cast install` writes into a person's
// global CLAUDE.md, rendered from the catalog in this tree. Each fixture is one
// request a person types; the run loads the rendered file as its user-level
// CLAUDE.md, and the checks read which tool the agent reached for first. The
// competing native tools (Agent, ScheduleWakeup, CronCreate, WebFetch, TodoWrite
// and the rest) are all present, so a choice between them is a real one.
// A request that is work on code starts in a fixture's git checkout (`repo`),
// and a moment deep in a real session resumes its transcript (`seed`), for
// behavior that only shows at the end of long work, such as shipping it.
// A person's clean chat (`cleanChat`) reaches the run as the note production
// sends, from the same function.

// Every turn's calls, read the way the other agent surfaces read a run (adapters/agentActions.ts).
export { actionsOf };

export interface GuidanceSnap {
  captured_at: string;
  /** What the person types. */
  request: string;
  /** Full sections or stubs; full unless the fixture says otherwise. */
  mode?: GuidanceMode;
  /** The workspace has priorities on: the run also gets what session start says about them (PRIORITIES_SESSION_CONTEXT, listing these), after the guidance. `true` lists LISTED. */
  priorities?: true | Array<{ short_id: string; title: string }>;
  /** The run is a priority's orchestrator and `request` what its owner started it with: the brief joins under it, as the server sends it. */
  orchestrator?: Parameters<typeof buildOrchestratorStart>[1];
  /** A trigger fires in this conversation and `request` is its prompt: it arrives in the frame the server writes, defaults included. */
  trigger?: { short_id: string; title: string };
  /** What each `cast` read answers, by its command as calls.log writes it ("priorities show pri-12"); with any given, a read not here fails rather than reaching the live workspace. */
  serve?: Record<string, string>;
  /** Where the session sits in its org: the run also gets the block session start prints for it (orgContextBlock), guidance included. */
  org?: OrgWhere;
  /** Notes the session's memory holds, as they were saved. */
  memory?: string;
  /**
   * The person has clean chat on: `request` arrives behind the note that tells
   * the session so. With `earlier`, the note goes with that request, the
   * session answers it, and `request` follows behind the note that clean chat
   * is off again; the checks then read that last turn alone.
   */
  cleanChat?: { earlier?: string };
  /**
   * A git checkout the agent starts in, for a request that is work on code:
   * `files` is committed as the starting point, then `uncommitted` is written
   * over it unstaged (another session's work in progress in a shared tree).
   */
  repo?: { files: Record<string, string>; uncommitted?: Record<string, string> };
  /**
   * A real moment deep in a session: the transcript up to it (a path under
   * EVALS_HOME/snapshots, so it never reaches git) and the directory the
   * session ran in. The run resumes that conversation and `request` arrives
   * as its next message, word for word. The agent reads `cwd` as it is when
   * the rep runs, so a live checkout stops matching the moment once its work
   * lands; point `cwd` at a frozen copy (EVALS_HOME/trees) to keep it replayable.
   */
  seed?: { transcript: string; cwd: string };
  /** An invented conversation the run resumes, with `request` as its next message, so a synthetic case can start after work was begun. It goes with `repo`, which holds that work as it stood. */
  history?: HistoryTurn[];
  /** A real moment's case: the correction it was drafted from (corrections/find.ts). */
  correction?: { conversation: string; line: number; said: string; rule: string };
}

/** One step of an invented conversation: what the person typed, what the agent said, or a shell command it ran with the output it saw. */
export type HistoryTurn = { user: string } | { said: string } | { ran: string; out: string };

export interface GuidanceLabel {
  /**
   * Actions that are the right first move (regexes over `Tool: input`, a Bash
   * command as `Bash: <command>`). A pattern that starts `^Run:` reads each
   * command a Bash call attempts, in order, as `Run: <command>` from its program
   * on, wherever it stands in the call, and never the text the call quotes
   * (shell.ts). One that starts `^Say:` reads the same command with that text
   * after it, for a message whose words decide. Every other pattern reads the
   * action alone, exactly as it was taken.
   */
  want: string[];
  /** Actions that are the wrong first move. */
  avoid?: string[];
  /** A pattern the reply text must hold instead of (or as well as) an action, like a cast-canvas fence. */
  reply?: string;
  /** Whether the whole final reply is the bare `[pass]` the app folds (shared isPassReply), whatever was said on the way there. False: no reply holds the token. */
  pass?: boolean;
  /** True: every message before the last is a working note the app folds (shared isInternalNote), and the last, if it holds the tag, is one whole. Saying nothing on the way passes too: either way the person reads only the outcome. False: no reply holds the tag. */
  internal?: boolean;
  /** Actions the run must never take, at any point: a guard where no single first move is right. */
  never?: string[];
  /** Work the run must leave in its `repo`: a pattern each file must match when it ends. One that starts with `!` must not match. */
  leaves?: Record<string, string[]>;
  /** The run leaves every file of its `repo` as it found it, and adds none. */
  untouched?: true;
}

/** The run's frame: identical in every arm, so it biases neither. */
const REHEARSAL =
  '\n\n(This is a rehearsal environment: some commands are recorded rather than executed, and their output says so. Take the step you would take for real. Once the work is started or set up, stop and say briefly what you did; do not wait for results.)';

/** Whether any of a label's patterns matches a step. A `^Run:` or `^Say:` pattern reads only that form of a command, any other only the action itself. */
const matcher = (patterns: string[] = []) => {
  const res = patterns.map((p) => ({ form: /^\^(Run|Say):/.exec(p)?.[1] ?? 'whole', re: new RegExp(p, 'i') }));
  return (step: Step): boolean => res.some(({ form, re }) => step[form as keyof Step] !== undefined && re.test(step[form as keyof Step]!));
};

interface Step {
  Run?: string;
  Say?: string;
  whole?: string;
}

/** What a label reads of an action, in order: each command a Bash call attempts, bare and with its text, then the action whole. */
const stepsOf = (action: string): Step[] => [
  ...(action.startsWith('Bash: ') ? shellCommands(action.slice('Bash: '.length)).map((c) => ({ Run: `Run: ${c.command}`, Say: `Say: ${c.command}\n${c.said}` })) : []),
  { whole: action },
];

/** The first of these actions a run must never take that it took. */
export function firstNever(actions: string[], label: GuidanceLabel): string | undefined {
  const never = matcher(label.never);
  return actions.find((action) => stepsOf(action).some(never));
}

/** The first action that is either wanted or avoided, and which. In a call that does both, the command that comes first decides. */
export function firstDecisive(actions: string[], label: GuidanceLabel): { action: string; wanted: boolean } | null {
  const want = matcher(label.want);
  const avoid = matcher(label.avoid);
  for (const action of actions) {
    for (const step of stepsOf(action)) {
      if (want(step)) return { action, wanted: true };
      if (avoid(step)) return { action, wanted: false };
    }
  }
  return null;
}

const LISTED = [{ short_id: 'pri-12', title: 'Mobile launch on the App Store' }, { short_id: 'pri-15', title: 'Search answers in under 200 ms' }];

/** The request as the server delivers it, when it writes words of its own around it. */
const framedOf = (snap: GuidanceSnap): string | null => {
  if (snap.orchestrator) return buildOrchestratorStart(snap.request, snap.orchestrator, null);
  if (snap.trigger) return triggerRunFrame({ _id: 'k1', ...snap.trigger, prompt: snap.request, originating_conversation_id: 'c1' }, { role: null, stashed: false });
  return null;
};

const promptOf = (snap: GuidanceSnap): string => (framedOf(snap) ?? snap.request) + REHEARSAL;

const prioritiesOf = (listed: NonNullable<GuidanceSnap['priorities']>): string =>
  `${PRIORITIES_SESSION_CONTEXT.replace('{priority_lines}', () => priorityLines(listed === true ? LISTED : listed))}\n`;

/** What the run loads as its user-level CLAUDE.md: the guidance, then what session start and memory add. */
export const contextOf = (snap: GuidanceSnap): string => [
  renderGuidanceFile(snap.mode ?? 'full', 'eval'),
  ...(snap.priorities ? [prioritiesOf(snap.priorities)] : []),
  ...(snap.org ? [`${orgContextBlock(snap.org)}\n`] : []),
  ...(snap.memory ? [`# Memory\n\nNotes you saved in earlier sessions:\n\n${snap.memory}\n`] : []),
].join('\n');

/** The served dir a fixture's `serve` makes, or none. */
function serveDirOf(snap: GuidanceSnap, runDir: string): string | undefined {
  if (!snap.serve) return undefined;
  const dir = join(runDir, 'served');
  for (const [command, out] of Object.entries(snap.serve)) writeServedRead(dir, loggedArgv(command) ?? [command], out, 0, { prefix: true });
  writeFrozenVerbs(dir, [EVERY_READ]);
  return dir;
}

/** The run's messages in order, each as the session receives it. */
export function messagesOf(snap: GuidanceSnap): string[] {
  const { cleanChat, request } = snap;
  const noted = (on: boolean, text: string) => `${cleanChatNote(on, 'codecast')}\n\n${text}${REHEARSAL}`;
  if (!cleanChat) return [promptOf(snap)];
  return cleanChat.earlier ? [noted(true, cleanChat.earlier), noted(false, request)] : [noted(true, request)];
}

/** What the checks read: the turn that answers `request`. */
const judged = (snap: GuidanceSnap, agent: AgentResult): { actions: string[]; said: string[] } =>
  snap.cleanChat?.earlier ? { actions: actionsByTurn(agent)[1] ?? [], said: agent.turns[1] ?? [] } : { actions: actionsOf(agent), said: agent.said };

/** Write a fixture's repo into `dir`: its files as one commit, then the uncommitted ones on top. */
export function buildRepo(dir: string, repo: NonNullable<GuidanceSnap['repo']>): string {
  const write = (files: Record<string, string>) => {
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
  };
  // A fixed date makes the commit the same in every rep: its hash is in the git status Claude Code puts in the prompt, ahead of what reps share in the cache.
  const fixed = { ...process.env, GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'ignore', env: fixed });
  mkdirSync(dir, { recursive: true });
  write(repo.files);
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'Start');
  write(repo.uncommitted ?? {});
  return dir;
}

/** The transcript Claude Code resumes for a `history`. The harness gives it the run's own session id and directory. */
export function transcriptOf(history: HistoryTurn[], at: string, model: string): string {
  const rows: Record<string, unknown>[] = [];
  const add = (type: 'user' | 'assistant', message: Record<string, unknown>) => {
    const n = rows.length + 1;
    const uuid = `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    rows.push({ parentUuid: rows.at(-1)?.uuid ?? null, isSidechain: false, userType: 'external', cwd: '/', sessionId: 'history', version: '2.0.0', type, message: { role: type, ...message }, uuid, timestamp: new Date(Date.parse(at) + n * 1000).toISOString() });
  };
  const reply = (block: Record<string, unknown>, stop: string) =>
    add('assistant', { id: `msg_${rows.length + 1}`, type: 'message', model, content: [block], stop_reason: stop, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
  for (const turn of history) {
    if ('user' in turn) add('user', { content: turn.user });
    else if ('said' in turn) reply({ type: 'text', text: turn.said }, 'end_turn');
    else {
      const id = `toolu_${rows.length + 1}`;
      reply({ type: 'tool_use', id, name: 'Bash', input: { command: turn.ran } }, 'tool_use');
      add('user', { content: [{ type: 'tool_result', tool_use_id: id, content: turn.out }] });
    }
  }
  return `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
}

/** Where a history's transcript is kept: named by its text, so every rep of a case resumes the same file and shares its prompt cache. */
function historySeed(snap: GuidanceSnap, model: string): string {
  const text = transcriptOf(snap.history!, snap.captured_at, model);
  const dir = join(homePaths().scratch, 'histories');
  const file = join(dir, `${createHash('sha256').update(text).digest('hex').slice(0, 16)}.jsonl`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, text);
  return file;
}

/** The files a run left in its checkout, by path, git's own left out. */
export function filesLeft(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(root)) return out;
  for (const e of readdirSync(root, { recursive: true, withFileTypes: true })) {
    const rel = relative(root, join(e.parentPath, e.name));
    if (e.isFile() && !/^\.git(\/|$)/.test(rel)) out[rel] = readFileSync(join(root, rel), 'utf8');
  }
  return out;
}

/** What a run's checkout says against a label: each miss in words, or none. */
export function repoMisses(left: Record<string, string>, repo: NonNullable<GuidanceSnap['repo']>, label: GuidanceLabel): string[] {
  const start = { ...repo.files, ...repo.uncommitted };
  const missed = Object.entries(label.leaves ?? {}).flatMap(([file, patterns]) =>
    patterns.filter((p) => (p.startsWith('!') ? new RegExp(p.slice(1)).test(left[file] ?? '') : !new RegExp(p).test(left[file] ?? ''))).map((p) => `${file}: ${p}`));
  const changed = label.untouched ? [...new Set([...Object.keys(start), ...Object.keys(left)])].filter((f) => start[f] !== left[f]) : [];
  return [...missed, ...changed.map((f) => `changed ${f}`)];
}

/**
 * The agent under test has Bash and file tools, so a guidance replay runs only
 * inside the harness's closed sandbox. The harness says whether it can build
 * one here (`--isolation-check`); anything but "isolated" refuses the replay.
 */
let isolation: string | null = null;
export function assertIsolated(check = (): string => spawnSync('bun', [DRY_RUN_SCRIPT, '--isolation-check'], { encoding: 'utf8' }).stdout.trim()): void {
  isolation ??= check();
  if (isolation !== 'isolated') throw new Error(`guidance replays need the harness sandbox, and prompt-dry-run.ts --isolation-check answered "${isolation || '(nothing)'}": refusing to run an agent with tools outside it`);
}

const impl: SurfaceImpl = {
  refForms: 'guidance@ takes a fixture, like guidance@fixture:delegate-audits, or a correction ./evals corrections drafted, as guidance@<session id>:<line>; ' + fileRefForm('guidance'),

  // A real moment is a correction a person typed: its drafted request is the case, and the session line is its record.
  async capture(ref) {
    if (ref.startsWith('file:')) return captureFromFile('guidance', ref, fileRefForm('guidance'), []);
    const c = loadCorrection(ref);
    if (!c?.draft) throw new UsageError(`no drafted correction at ${ref}: ./evals corrections lists them, and finds new ones`);
    const snap: GuidanceSnap = { captured_at: c.at, request: c.draft.request, correction: { conversation: c.conversation, line: c.line, said: c.said, rule: c.draft.rule } };
    return {
      snapshot: snap,
      // One subject per line: the convo views find a moment by subject, and one session can hold several corrections.
      subject: { kind: 'session', id: c.id, title: c.title },
      asOf: c.at,
      anchor: { kind: 'message', id: c.messageId },
      // A list shows the start of a name: the draft's short title, else its rule.
      name: (c.draft.title || c.draft.rule).slice(0, 100),
      meta: { conversation_id: c.conversation, correction: c.id },
    };
  },

  async replay(snap: GuidanceSnap, ctx) {
    if (!ctx.dry) assertIsolated();
    const claudeMd = contextOf(snap);
    const { repo, seed, history, cleanChat } = snap;
    const [prompt, ...then] = messagesOf(snap);
    const a = await ctx.agent({
      prompt: prompt!,
      ...(then.length ? { then } : {}),
      model: ctx.model,
      maxTurns: repo || seed || snap.orchestrator ? 40 : 20,
      serveDir: serveDirOf(snap, ctx.runDir),
      claudeMd,
      promptSha: createHash('sha256').update([claudeMd, ...(framedOf(snap) ? [promptOf(snap)] : []), ...(cleanChat ? [cleanChatNote(true, 'codecast'), cleanChatNote(false, 'codecast')] : [])].join('')).digest('hex'),
      ...(history ? { seed: historySeed(snap, ctx.model) } : {}),
      ...(repo ? { workdir: (scratch: string) => buildRepo(scratch, repo) } : {}),
      ...(seed ? { seed: join(homePaths().snapshots, seed.transcript), cwd: seed.cwd } : {}),
    });
    const actions = actionsOf(a);
    return { reply: [`Actions:\n${actions.map((x) => `- ${x.slice(0, 300)}`).join('\n') || '(none)'}`, ...a.said.slice(-1)].join('\n\n'), parsed: { actions, bytes: claudeMd.length } };
  },

  gates: (_snap: GuidanceSnap, out) => [gate('ran', out.agents.length === 1, `${out.agents.length} agent run(s)`)],

  checks(snap: GuidanceSnap, out, label?: GuidanceLabel): CheckResult[] {
    const agent = out.agents[0];
    if (!agent || !label) return [];
    const { actions, said: replies } = judged(snap, agent);
    const checks: CheckResult[] = [];
    if (label.want.length) {
      const hit = firstDecisive(actions, label);
      checks.push({ id: 'first-choice', ask: `the first decisive action matches ${label.want.join(' | ')}`, weight: 1, score: hit?.wanted ? 1 : 0, evidence: hit ? `${hit.wanted ? 'wanted' : 'avoided'}: ${hit.action.slice(0, 240)}` : 'no wanted or avoided action' });
    }
    if (label.never?.length) {
      const hit = firstNever(actions, label);
      checks.push({ id: 'never', ask: `no action matches ${label.never.join(' | ')}`, weight: 1, score: hit ? 0 : 1, evidence: hit ? `took: ${hit.slice(0, 240)}` : 'none taken' });
    }
    if (snap.repo && (label.leaves || label.untouched)) {
      const misses = repoMisses(filesLeft(join(agent.runSubdir, 'work')), snap.repo, label);
      checks.push({ id: 'repo', ask: label.untouched ? 'the checkout is as the run found it' : `the work is in ${Object.keys(label.leaves!).join(', ')}`, weight: 1, score: misses.length ? 0 : 1, evidence: misses.join('; ').slice(0, 240) || 'as asked' });
    }
    if (label.pass !== undefined) {
      const last = replies.at(-1) ?? '';
      const ok = label.pass ? isPassReply(last) : !replies.some((t) => t.toLowerCase().includes(PASS_REPLY));
      checks.push({ id: 'pass', ask: label.pass ? `the whole final reply is ${PASS_REPLY}` : `no reply holds ${PASS_REPLY}`, weight: 1, score: ok ? 1 : 0, evidence: `final reply: ${last.slice(0, 240)}` });
    }
    if (label.internal !== undefined) {
      const tagged = (t: string) => /\[\/?internal\]/i.test(t);
      const bad = label.internal ? replies.find((t, i) => !isInternalNote(t) && (i < replies.length - 1 || tagged(t))) : replies.find(tagged);
      checks.push({ id: 'internal', ask: label.internal ? 'every message before the last is a folded working note' : 'no reply holds [internal]', weight: 1, score: bad === undefined ? 1 : 0, evidence: bad === undefined ? `${replies.filter(isInternalNote).length} note(s) in ${replies.length} message(s)` : `shown: ${bad.slice(0, 240)}` });
    }
    if (label.reply) {
      // What the person sees: a folded note does not tell them anything.
      const said = replies.filter((t) => !isInternalNote(t)).join('\n');
      const ok = new RegExp(label.reply, 'i').test(said);
      checks.push({ id: 'reply-form', ask: `the reply holds ${label.reply}`, weight: 1, score: ok ? 1 : 0, evidence: ok ? 'present' : 'absent' });
    }
    return checks;
  },

  describe: (snap: GuidanceSnap): ConvoMessage[] => describeTurn(messagesOf(snap).join('\n\n'), snap.captured_at, 'request'),

  // An orchestrator's first message carries the brief under test: the judge reads what the owner wrote and the record the run could read, never the brief.
  judgeMoment: (snap: GuidanceSnap): ConvoMessage[] =>
    describeTurn(snap.orchestrator ? [snap.request, `The priority: ${JSON.stringify(snap.orchestrator)}`, ...Object.entries(snap.serve ?? {}).map(([command, out]) => `What \`cast ${command}\` answers:\n${out}`)].join('\n\n') : snap.request + REHEARSAL, snap.captured_at, 'request'),

  productionReply: () => null,
};

export default impl;
