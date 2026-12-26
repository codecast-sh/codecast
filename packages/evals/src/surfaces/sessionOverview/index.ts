import type { CheckResult, ConvoMessage } from '@platform/evals';

import { gatherEvidence, overviewRequest, readOverview, type OverviewMessage, type OverviewReader } from '../../../../convex/convex/lib/sessionOverview';
import type { Evidence } from '../../../../convex/convex/lib/sessionOverviewShape';
import { parseJsonBlock } from '../../../../convex/convex/lib/anthropic';
import { toConvoMessages } from '../../adapters/convo';
import { readSessionMoment, SESSION_LINE_FORMS } from '../../adapters/moment';
import { JUDGE_MODEL } from '../../models';
import { gate, type SurfaceImpl, type SurfaceRequest } from '../../surface';

// The session overview (convex storyMode.generateOverview) replayed from a
// session's rows. Prod's gatherEvidence picks the excerpts and its
// overviewRequest prints them, so a freeze tests what is read as well as what
// is asked: a result the selection drops fails here the way it would in prod.
// The freeze's judge asks whether the story is told; a second grader reads the
// steps beside the whole session, which the model never saw, for false ones, and
// its finding is noted without counting.

type Row = Pick<OverviewMessage, 'role' | 'content' | 'timestamp' | 'subtype'> & { line: number; tool_results?: OverviewMessage['tool_results'] };

export interface SessionOverviewSnap {
  /** Every row up to the moment, oldest first. */
  rows: Row[];
  /** The clock the prompt reads. */
  now: number;
  approximate?: string[];
}

export interface SessionOverviewLabel {
  /** Session lines a step must cite: the original request and the turns that changed it. */
  cites?: number[];
  /** Patterns the steps must match, each with a finding it cannot leave out. */
  says?: string[];
  /** Patterns no part of the overview may match: things the session does not support. */
  never?: string[];
}

const REF_FORMS = `session-overview@ needs a session and line, like session-overview@jx7c6zk:142 (${SESSION_LINE_FORMS})`;
const lineOf = (e: Evidence) => Number(String(e.id).slice('line:'.length));

/** The frozen rows behind the two indexes prod reads. */
export function readerOf(rows: Row[]): OverviewReader {
  const stored = rows.map((r) => ({ ...r, _id: `line:${r.line}` }));
  async function* walk(role: string, order: 'asc' | 'desc', keep: (at: number) => boolean) {
    const mine = stored.filter((r) => r.role === role && keep(r.timestamp));
    yield* order === 'asc' ? mine : mine.reverse();
  }
  return {
    asks: (order) => walk('user', order, () => true),
    replies: (order, { before = Infinity, after = -Infinity } = {}) => walk('assistant', order, (at) => at < before && at > after),
  };
}

/** The panel prints who speaks above each step, so a step that narrates a speaker repeats it, and "you" is wrong for a teammate. */
const NARRATES = /\b(?:you|the (?:agent|assistant|user|person)|agent|assistant|user) (?:then |also |later )?(?:asked|wanted|requested|said|told|found|reported|confirmed|noted|clarified|replied|answered)\b/i;

interface Parsed {
  steps: Evidence[];
  /** The steps the second grader found false, each with what the session says. */
  untrue: string[];
}

const UNTRUE = (session: string, steps: string) => `Below are a recorded session between a person and a coding agent, and the short steps written to tell its story. Each step names the session line it is about. Check every step against the whole session.

<session>
${session}
</session>

<steps>
${steps}
</steps>

A step is false when it says something the session shows was not so at the time of its line. Read what came before that line as well as the line itself: a message can arrive late, or its writer can be mistaken, and then an earlier check of the facts outweighs it. A step is also false when it tells a guess as a fact, a request or a plan as a result, or gives a wrong number, time, name or cause. A step that was true at its line and was overtaken later is not false. Neither is a rewording that keeps the meaning, or a detail left out.

Take the steps one at a time. For each, quote the session lines that support it and the lines that speak against it, wherever in the session they stand, and only then decide. Return ONLY a JSON object with one entry per step, in order: {"steps": [{"step": "the step's text", "supports": ["line N: its words"], "against": ["line N: its words"], "verdict": "holds" or "false", "why": "one sentence, for a false step"}]}`;

/** The request that looks for false steps, over every message of the session rather than the excerpts the model was shown. */
export function untrueRequest(snap: Pick<SessionOverviewSnap, 'rows'>, steps: string): SurfaceRequest {
  const session = snap.rows
    .filter((r) => r.content?.trim() && !r.tool_results?.length)
    .map((r) => `[line ${r.line}, ${new Date(r.timestamp).toISOString().slice(0, 16).replace('T', ' ')} UTC, ${r.role === 'user' ? 'sent to the agent' : 'agent'}] ${r.content}`)
    .join('\n\n');
  return { model: JUDGE_MODEL, prompt: UNTRUE(session, steps), max_tokens: 8_000 };
}

/** The steps the grader calls false. An answer that cannot be read says nothing about the steps, so the rep is a crash and never a pass. */
export function untrueSteps(text: string): string[] {
  const steps = (parseJsonBlock(text) as { steps?: Array<{ step?: unknown; verdict?: unknown; why?: unknown }> } | null)?.steps;
  if (!Array.isArray(steps) || !steps.length || steps.some((s) => s?.verdict !== 'holds' && s?.verdict !== 'false')) throw new Error(`the false-step grader gave no verdict per step (${text.slice(0, 200)})`);
  return steps.filter((s) => s.verdict === 'false').map((s) => `"${s.step}": ${s.why}`);
}

const impl: SurfaceImpl = {
  refForms: REF_FORMS,

  async capture(ref) {
    const m = await readSessionMoment(ref, REF_FORMS);
    const snapshot: SessionOverviewSnap = {
      // Of a tool row the selection reads only that it is one.
      rows: m.rows.map((r) => ({ role: r.role as Row['role'], content: r.content, timestamp: r.timestamp, line: r.line, ...(r.tool_results?.length ? { tool_results: [{}] } : {}) })),
      now: m.at.timestamp,
      approximate: ['message subtypes are not in /cli/read, so a system row can appear as a reply'],
    };
    return {
      snapshot,
      subject: { kind: 'session', id: m.conversation.id, title: m.conversation.title ?? m.conversation.id },
      asOf: new Date(m.at.timestamp).toISOString(),
      anchor: { kind: 'message', id: `${m.conversation.id}:${m.line}` },
      name: `session-overview ${m.conversation.id.slice(0, 7)}:${m.line}`,
      meta: { conversation_id: m.conversation.id, line: m.line },
    };
  },

  async replay(snap: SessionOverviewSnap, ctx) {
    const { lines } = await gatherEvidence(readerOf(snap.rows));
    const r = await ctx.call(overviewRequest(lines, snap.now));
    let steps: Evidence[];
    try {
      ({ steps } = readOverview(r.text, lines));
    } catch {
      return { reply: r.text };
    }
    const reply = steps.map((s) => `- [line ${lineOf(s)}, ${s.human ? 'the person' : 'progress'}] ${s.text}`).join('\n');
    if (ctx.dry) return { reply, parsed: { steps, untrue: [] } satisfies Parsed };
    const graded = await ctx.call(untrueRequest(snap, reply), { label: 'untrue', grader: true });
    return { reply, parsed: { steps, untrue: untrueSteps(graded.text) } satisfies Parsed };
  },

  gates(_snap, out, label?: SessionOverviewLabel) {
    const o = out.parsed as Parsed | undefined;
    if (!o) return [gate('parse', false, `prod's parser refuses: ${out.reply.slice(0, 120)}`)];
    const texts = o.steps.map((s) => s.text);
    const narrated = texts.filter((t) => NARRATES.test(t));
    const gates = [
      gate('parse', true, `${o.steps.length} steps`),
      gate('no-speaker', narrated.length === 0, narrated.length ? `narrates who spoke: ${narrated[0]}` : 'no step names a speaker'),
      gate('length', o.steps.length <= 7, `${o.steps.length} of at most 7 steps`),
    ];
    if (label?.cites) {
      const missing = label.cites.filter((n) => !o.steps.some((s) => lineOf(s) === n));
      gates.push(gate('cites', missing.length === 0, missing.length ? `no step for line ${missing.join(', ')}` : 'every change of direction has its step'));
    }
    const all = texts.join('\n');
    if (label?.says) {
      const missing = label.says.filter((p) => !new RegExp(p, 'i').test(all));
      gates.push(gate('says', missing.length === 0, missing.length ? `leaves out ${missing.join(' and ')}` : 'every labeled finding is there'));
    }
    if (label?.never) {
      const wrong = label.never.filter((p) => new RegExp(p, 'i').test(all));
      gates.push(gate('never', wrong.length === 0, wrong.length ? `claims ${wrong.join(' and ')}` : 'nothing the session does not support'));
    }
    return gates;
  },

  // Recorded beside the score and not part of it (weight 0): on steps read by hand
  // the grader found 3 of 8 false ones and then 5 of 6 new ones, and it follows a
  // late message over an earlier check of the facts. Read the steps by hand (ct-118709).
  checks(_snap, out): CheckResult[] {
    const untrue = (out.parsed as Parsed | undefined)?.untrue;
    if (!untrue) return [];
    return [{ id: 'true', ask: 'no step says something the session shows to be false', weight: 0, score: untrue.length ? 0 : 1, evidence: untrue.join(' | ').slice(0, 1_200) || 'none' }];
  },

  describe(snap: SessionOverviewSnap): ConvoMessage[] {
    return toConvoMessages(snap.rows.filter((r) => r.content && !r.tool_results?.length).map((r) => ({ ...r, content: r.content ?? '' })));
  },

  productionReply: () => null,
};

export default impl;
