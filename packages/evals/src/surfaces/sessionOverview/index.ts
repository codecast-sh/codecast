import type { ConvoMessage } from '@platform/evals';

import { gatherEvidence, overviewRequest, readOverview, type OverviewMessage, type OverviewReader } from '../../../../convex/convex/lib/sessionOverview';
import type { Evidence } from '../../../../convex/convex/lib/sessionOverviewShape';
import { toConvoMessages } from '../../adapters/convo';
import { readSessionMoment, SESSION_LINE_FORMS } from '../../adapters/moment';
import { gate, type SurfaceImpl } from '../../surface';

// The session overview (convex storyMode.generateOverview) replayed from a
// session's rows. Prod's gatherEvidence picks the excerpts and its
// overviewRequest prints them, so a freeze tests what is read as well as what
// is asked: a result the selection drops fails here the way it would in prod.

type Row = Pick<OverviewMessage, 'role' | 'content' | 'timestamp' | 'subtype'> & { line: number; tool_results?: OverviewMessage['tool_results'] };

export interface SessionOverviewSnap {
  /** Every row up to the moment, oldest first. */
  rows: Row[];
  /** The status the agent had pinned, as the prompt carries it. */
  status?: string;
  /** The clock the prompt reads. */
  now: number;
  approximate?: string[];
}

export interface SessionOverviewLabel {
  /** Session lines a step must cite: the original request and the turns that changed it. */
  cites?: number[];
  /** Patterns the overview (steps and now) must match, each with a finding it cannot leave out. */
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

const impl: SurfaceImpl = {
  refForms: REF_FORMS,

  async capture(ref) {
    const m = await readSessionMoment(ref, REF_FORMS);
    const snapshot: SessionOverviewSnap = {
      // Of a tool row the selection reads only that it is one.
      rows: m.rows.map((r) => ({ role: r.role as Row['role'], content: r.content, timestamp: r.timestamp, line: r.line, ...(r.tool_results?.length ? { tool_results: [{}] } : {}) })),
      now: m.at.timestamp,
      approximate: ['no pinned status: /cli/read has no history of it', 'message subtypes are not in /cli/read, so a system row can appear as a reply'],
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
    const r = await ctx.call(overviewRequest(lines, snap.status, snap.now));
    try {
      const parsed = readOverview(r.text, lines);
      const steps = parsed.steps.map((s) => `- [line ${lineOf(s)}, ${s.human ? 'the person' : 'progress'}] ${s.text}`);
      return { reply: [...steps, `Now: ${parsed.now}`].join('\n'), parsed };
    } catch {
      return { reply: r.text };
    }
  },

  gates(_snap, out, label?: SessionOverviewLabel) {
    const o = out.parsed as ReturnType<typeof readOverview> | undefined;
    if (!o) return [gate('parse', false, `prod's parser refuses: ${out.reply.slice(0, 120)}`)];
    const texts = [...o.steps.map((s) => s.text), o.now];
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

  describe(snap: SessionOverviewSnap): ConvoMessage[] {
    return toConvoMessages(snap.rows.filter((r) => r.content && !r.tool_results?.length).map((r) => ({ ...r, content: r.content ?? '' })));
  },

  productionReply: () => null,
};

export default impl;
