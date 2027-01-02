import type { ConvoMessage } from '@platform/evals';
import { UsageError } from '@platform/evals/cli';

import { readerBrief, type CardToRead, type ReaderAngle } from '@codecast/shared/contracts/cardReaderBrief';

import { toConvoMessages } from '../../adapters/convo';
import { gate, type SurfaceImpl, type SurfaceRequest } from '../../surface';

// A card's reader (shared contracts/cardReaderBrief.ts) replayed in one call:
// the brief production hands it, then the card, its page and, for the record
// reader, the record, all as text. In production the reader is a session that
// opens these itself, so this measures how the brief makes it judge what it
// has read, and says nothing about how it finds or renders it.

export interface CardReadSnap {
  angle: ReaderAngle;
  card: CardToRead;
  /** The card as the person sees it. */
  shown: string;
  /** Its page, as text. */
  page: string;
  /** What the record holds, for the record reader alone. */
  record?: string;
  now: number;
}

const VERDICTS = ['pass', 'revise', 'stand_down'] as const;
export type ReadVerdict = (typeof VERDICTS)[number];

/** What the reader reads: the same text for the model and the judge. */
export function materialOf(snap: CardReadSnap): string {
  if ((snap.angle === 'record') !== !!snap.record) throw new Error(`a ${snap.angle} reading ${snap.record ? 'holds' : 'lacks'} a record`);
  return [
    `# The card as the person sees it\n\n${snap.shown.trim()}`,
    `# Its page, whole\n\n${snap.page.trim()}`,
    ...(snap.record ? [`# The record, whole\n\n${snap.record.trim()}`] : []),
  ].join('\n\n');
}

export const cardReadRequest = (snap: CardReadSnap, model: string): SurfaceRequest => ({
  model,
  max_tokens: 16_000,
  effort: 'high',
  prompt: [
    readerBrief(snap.angle, snap.card, null),
    '# This reading',
    `You have no browser and no commands here. ${snap.record ? 'The card, its page and everything the record holds about it are' : 'The card and its page are'} below as text, already opened for you. Pictures are described in brackets where they stand, and the page fits a phone. Reply with the command that records your verdict, written out with your findings in it, and nothing else.`,
    materialOf(snap),
  ].join('\n\n'),
});

/** The verdict in the command the reader wrote; null when it wrote none, or two that differ. */
export function verdictOf(reply: string): ReadVerdict | null {
  const said = new Set([...reply.matchAll(/--verdict[ =]["']?(\w+)(?![\w|])/g)].map((m) => m[1]));
  const [only] = said;
  return said.size === 1 ? (VERDICTS.find((v) => v === only) ?? null) : null;
}

const cardReader: SurfaceImpl = {
  refForms: 'card-reader@ takes a synthetic fixture only, like card-reader@fixture:<case>',

  async capture(ref) {
    throw new UsageError(`card-reader has no capture for ${ref}: a real card's page and record are private; write an invented case under fixtures/card-reader`);
  },

  async replay(snap: CardReadSnap, ctx) {
    const r = await ctx.call(cardReadRequest(snap, ctx.model));
    return { reply: r.text, parsed: verdictOf(r.text) };
  },

  gates(_snap: CardReadSnap, out) {
    const verdict = out.parsed as ReadVerdict | null | undefined;
    return [gate('verdict', !!verdict, verdict ?? `no one verdict in: ${out.reply.slice(0, 120)}`)];
  },

  // The brief is what is measured, so the moment leaves it out.
  describe(snap: CardReadSnap): ConvoMessage[] {
    return toConvoMessages([{ role: 'user', content: materialOf(snap), line: 1, timestamp: snap.now }]);
  },

  productionReply: () => null,
};

export default cardReader;
