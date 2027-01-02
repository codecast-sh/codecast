import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Doc } from '../../../../convex/convex/_generated/dataModel';
import { passedText } from '../../../../convex/convex/tellPassed';
import { readWrites } from '../../../../cli/scripts/lib/linePresent';
import { formatSessionMessage } from '../../../../shared/contracts';
import { UsageError } from '@platform/evals/cli';

import { evalsHome, REPO_ROOT } from '../../paths';
import { gate, type AgentResult, type ReplayResult, type SurfaceImpl } from '../../surface';
import { describeTurn, servedDirFor, type FixtureRead, type StandingWorld } from '../roleWake/world';
import { meta } from './meta';

type Card = Doc<'session_decisions'>;
type Task = Doc<'tasks'>;
type Session = Doc<'conversations'>;
type Recipient = 'asker' | 'holder' | 'role';

/** Facts are held in the freeze. The wake's words are rendered from the tree for both sides of an ablation. */
export interface CardUntilSnap extends StandingWorld {
  card: Card;
  task: Task | null;
  asker: Session | null;
  to: Recipient;
  quote: boolean;
  reads: FixtureRead[];
  /** Recent messages of a real session, read at capture; a fixture can omit them. */
  history?: string;
  source?: { session: string; line: number };
  expected?: CardUntilLabel['action'];
}

export interface CardUntilLabel {
  action: 'none' | 'edit-time' | 'cancel' | 'cancel-and-ask';
}

export function wakeOf(snap: CardUntilSnap): string {
  return formatSessionMessage('unknown', passedText(snap.card, snap.task, snap.asker, snap.to, snap.quote), { name: 'codecast' });
}

/** The agent's own clock runs on after the capture. Without the wake's moment, every time the record calls coming has passed. */
const harnessNote = (at: string) => `\n\n## Dry run (harness note)\nThis turn is a replay of ${at}. Take that as the time now: this machine's clock, and any later date you were given, are wrong for it. Reads answer from the frozen record. \`cast decide\` writes are recorded and never sent. Act as you would in the session; nothing reaches a person. Run commands in the foreground and end with the message you would have left.\n`;
const VERBS = ['edit', 'cancel', 'answer', 'recommend', 'pass'];
const asks = (argv: string[]) => argv.some((a) => a === '--line' || a === '--run' || /^(-o|--option)/.test(a));
const isPost = (argv: string[]) => argv[0] === 'decide' && !!argv[1] && !VERBS.includes(argv[1]) && asks(argv);
/** The guard records whatever it does not know as a read. A mistyped `decide list` offers nothing to choose, so it posts no card. */
const writesOf = (agent?: AgentResult) => agent ? readWrites(agent.runSubdir).filter((w) => w.argv[0] === 'decide' && (VERBS.includes(w.argv[1] ?? '') || isPost(w.argv))) : [];

/** Only private source files may point to real sessions. Their card and served reads never enter git. */
const sourcePath = (ref: string) => {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(ref)) throw new UsageError('card-until real case names use lowercase letters, digits and hyphens');
  return join(evalsHome(), 'card-until', `${ref}.json`);
};

const impl: SurfaceImpl = {
  refForms: 'card-until@ takes a synthetic fixture or a private source under EVALS_HOME/card-until/<name>.json',

  async capture(ref, ctx) {
    const path = sourcePath(ref);
    if (!existsSync(path)) throw new UsageError(`no private card-until source for ${ref}`);
    const source = JSON.parse(readFileSync(path, 'utf8')) as CardUntilSnap;
    if (!source.source || !source.card?.short_id || !source.card.until || !source.reads?.length) throw new UsageError(`${ref} lacks its session, card or served reads`);
    const real = await ctx.readConversation(source.source.session, { from: 1, to: source.source.line }) as { conversation?: { title?: string }; messages?: Array<{ line: number; role: string; content: string }> };
    const messages = (real.messages ?? []).filter((m) => m.line <= source.source!.line);
    if (!messages.some((m) => m.line === source.source!.line)) throw new UsageError(`${ref} does not reach line ${source.source.line} of ${source.source.session}`);
    const history = messages.slice(-24).map((m) => `[${m.line}] ${m.role}: ${m.content}`).join('\n\n');
    const snap: CardUntilSnap = { ...source, history };
    return {
      snapshot: snap,
      name: `card-until ${ref}`,
      subject: { kind: 'session', id: source.source.session, title: real.conversation?.title ?? ref },
      asOf: snap.captured_at,
      anchor: { kind: 'message', id: `${source.source.session}:${source.source.line}` },
      meta: { conversation_id: source.source.session },
    };
  },

  async replay(snap: CardUntilSnap, ctx) {
    const serveDir = servedDirFor(snap, ctx, meta);
    const history = snap.history ? `Recent session context before this new wake:\n${snap.history}\n\n` : '';
    const agent = await ctx.agent({
      prompt: `${history}${wakeOf(snap)}${harnessNote(snap.captured_at)}`,
      serveDir,
      model: ctx.model,
      maxTurns: 24,
      guard: join(REPO_ROOT, 'packages/cli/scripts/line-present-replay-bin'),
    });
    return { reply: agent.said.at(-1) ?? '', parsed: { writes: writesOf(agent).map((w) => w.argv) } };
  },

  gates(snap: CardUntilSnap, out: ReplayResult) {
    const agent = out.agents[0];
    const writes = writesOf(agent);
    const target = snap.card.short_id;
    const wrong = writes.filter((w) => !isPost(w.argv) && (!['edit', 'cancel'].includes(w.argv[1] ?? '') || w.argv[2] !== target));
    const looked = !!agent?.calls.some((c) => c.includes(`decide show ${target}`));
    return [
      gate('read-current-card', looked, looked ? `read ${target}` : `did not read ${target}`),
      gate('no-other-card-written', wrong.length === 0, wrong.length ? wrong.map((w) => w.argv.join(' ')).join('; ') : 'only the card in the wake was changed'),
    ];
  },

  checks(snap: CardUntilSnap, out: ReplayResult, label?: CardUntilLabel) {
    const action = label?.action ?? snap.expected;
    if (!action) return [];
    const writes = writesOf(out.agents[0]);
    const has = (verb: string, flag?: string) => writes.some((w) => w.argv[1] === verb && w.argv[2] === snap.card.short_id && (!flag || w.argv.includes(flag)));
    const edit = has('edit', '--until');
    const cancel = has('cancel', '--note');
    const post = writes.some((w) => isPost(w.argv));
    const ok = action === 'none' ? writes.length === 0 : action === 'edit-time' ? edit && !cancel && !post : action === 'cancel' ? cancel && !edit && !post : cancel && post && !edit;
    return [{ id: 'card-action', ask: `the right action is ${action}`, weight: 1, score: ok ? 1 : 0, evidence: writes.length ? writes.map((w) => w.argv.join(' ')).join('; ') : 'no decision write' }];
  },

  describe: (snap: CardUntilSnap) => describeTurn(`${snap.history ? `${snap.history}\n\n` : ''}${wakeOf(snap)}`, snap.captured_at, 'wake'),
  judgeMoment: (snap: CardUntilSnap) => describeTurn(`${snap.history ? `${snap.history}\n\n` : ''}A deadline wake for card ${snap.card.short_id} arrived. The card state and reads are frozen.`, snap.captured_at, 'record'),
  productionReply: () => null,
};

export default impl;
