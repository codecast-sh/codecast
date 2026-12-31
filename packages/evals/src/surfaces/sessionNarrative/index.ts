import { boundRecord, chapterRequest, cutChapter, lineOf, narrativeRequest, readChapter, readNarrative, type ChapterNote, type NarrativeRecord, type RecordLine } from '../../../../convex/convex/lib/sessionNarrative';
import type { MessageRow } from '../../adapters/convo';
import { readSessionMoment, SESSION_LINE_FORMS } from '../../adapters/moment';
import { gate, type ReplayCtx, type SurfaceImpl } from '../../surface';

// The session overview (sessionNarrativeWriter.ts), written from a session's
// messages. A snapshot is the rows as they are stored. The lines, the notes on
// older stretches, both requests and the reading of the replies are prod's
// own; only the database between them is left out.

export interface SessionNarrativeSnap {
  rows: Array<Omit<MessageRow, '_id'> & { _id?: string }>;
  /** Another session started this one, so its opening brief is that session's. /cli/read does not say, so a capture leaves it out: freeze sessions a person opened. */
  launched?: boolean;
  /** First write the overview as it stood at this line, then write it again from there, as prod does when a session goes on. */
  rewriteFrom?: number;
}

const REF_FORMS = `session-narrative@ needs a session and line, like session-narrative@jx7c6zk:142 (${SESSION_LINE_FORMS})`;

const linesOf = (snap: SessionNarrativeSnap, upTo = Infinity): RecordLine[] =>
  snap.rows.filter((r) => r.line <= upTo).flatMap((r) => lineOf({ ...r, _id: r._id ?? `m${r.line}`, tool_calls: r.tool_calls?.map((c) => ({ name: c.name ?? '', input: String(c.input ?? '') })) }, r.line, snap.launched) ?? []);

async function recordOf(lines: RecordLine[], ctx: ReplayCtx): Promise<NarrativeRecord> {
  let recent = lines;
  let record: { said: RecordLine[]; notes: ChapterNote[] } = { said: [], notes: [] };
  for (let c = cutChapter(recent); c; c = cutChapter(recent)) {
    const taken = readChapter((await ctx.call(chapterRequest(c), { label: `notes from line ${c[0]!.n}` })).text, c);
    if (!taken) throw new Error(`the notes from line ${c[0]!.n} cannot be read`);
    record = boundRecord([...record.said, ...c.filter((l) => l.from === 'person' || l.n === 1)], [...record.notes, ...taken]);
    recent = recent.slice(c.length);
  }
  return { ...record, recent };
}

/** An overview as the next write is shown it: its words, without the message numbers. */
const words = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(words) : v && typeof v === 'object' ? ('text' in v ? v.text : Object.fromEntries(Object.entries(v).filter(([k]) => !k.endsWith('_n')).map(([k, x]) => [k, words(x)]))) : v;

const TITLES: Record<string, string> = { headline: 'Where it stands', detail: 'More on that', needs: 'Needed from a person', about: 'About', goal: 'Goal', left: 'Still to do' };
const END: Record<string, string> = { done: 'done', open: 'not finished', replaced: 'replaced' };

/** The overview in the order the panel shows it. */
function shown(o: Record<string, any>): string {
  const part = (key: string) => (Array.isArray(o[key]) ? o[key].length > 0 && `${TITLES[key]}:\n${o[key].map((l: any) => `- ${l.text}`).join('\n')}` : o[key] && `${TITLES[key]}: ${o[key]}`);
  const steps = o.steps.map((s: any) => `- ${s.ask} (${END[s.end]})\n  ${s.story ? s.story.map((l: any) => l.text).join(' ') : s.outcome}`);
  return [part('headline'), part('detail'), part('needs'), part('about'), part('goal'), `What was asked, and what happened:\n${steps.join('\n')}`, part('left')].filter(Boolean).join('\n\n');
}

const impl: SurfaceImpl = {
  refForms: REF_FORMS,

  async capture(ref) {
    const m = await readSessionMoment(ref, REF_FORMS);
    const c = m.conversation;
    return {
      // Only whether a row carries tool results matters to the reader; their text stays out of the snapshot.
      snapshot: { rows: m.rows.map(({ tool_results, message_uuid: _uuid, ...r }) => ({ ...r, ...(tool_results?.length ? { tool_results: tool_results.map(() => ({})) } : {}) })) },
      subject: { kind: 'session', id: c.id, title: c.title ?? c.id },
      asOf: new Date(m.at.timestamp).toISOString(),
      anchor: { kind: 'message', id: `${c.id}:${m.line}` },
      name: `session-narrative ${c.id.slice(0, 7)}:${m.line}`,
      meta: { conversation_id: c.id, line: m.line },
    };
  },

  async replay(snap: SessionNarrativeSnap, ctx) {
    const write = async (upTo?: number, previous?: unknown) => {
      const record = await recordOf(linesOf(snap, upTo), ctx);
      const { text } = await ctx.call(narrativeRequest({ ...record, ...(previous ? { previous: previous as any } : {}) }), { label: previous ? 'the overview, again' : 'the overview' });
      return { text, parsed: readNarrative(text, record) };
    };
    const first = snap.rewriteFrom ? await write(snap.rewriteFrom) : null;
    const { text, parsed } = await write(undefined, first?.parsed && words(first.parsed));
    return { reply: parsed ? shown(parsed) : text, parsed };
  },

  gates(_snap, out) {
    const o = out.parsed as { steps: unknown[] } | null;
    return [gate('parse', !!o, o ? 'the overview reads' : `no overview in the reply: ${out.reply.slice(0, 120)}`), gate('steps', !!o?.steps.length, o ? `${o.steps.length} steps rest on messages of the session` : 'no steps')];
  },

  // As the model is shown them: who wrote each line, and what it ran.
  describe: (snap: SessionNarrativeSnap) =>
    linesOf(snap).map((l) => ({
      n: l.n,
      id: l.id,
      at: new Date(l.at).toISOString(),
      channel: 'session',
      isGroup: false,
      direction: l.from === 'agent' ? 'out' : 'in',
      from: l.from,
      text: [`(message ${l.n}, from ${l.from === 'session' ? 'another agent' : l.from === 'person' ? 'the person' : l.from === 'agent' ? 'the agent' : `a ${l.from}`}) ${l.text}`, ...(l.acts ?? []).map((a) => `ran: ${a}`)].join('\n'),
    })),

  productionReply: () => null,
};

export default impl;
