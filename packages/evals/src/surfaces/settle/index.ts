import type { ConvoMessage, GateResult } from '@platform/evals';

import { parseSettleReply, SETTLE_TAIL_MESSAGES, settleRequest, settleRequests, settleTailDone, shapeSettleTail, withAskSource, type SettleContext, type SettleVerdict } from '../../../../convex/convex/idleSummary';
import type { SettleNeed } from '../../../../shared/contracts/settleAsk';
import { isNavigableUserMessage } from '../../../../convex/convex/userMessagesFilter';
import { isMachineDeliveredMessage } from '../../../../shared/contracts/machineMessages';
import { toConvoMessages, type MessageRow } from '../../adapters/convo';
import { readSessionMoment, SESSION_LINE_FORMS, type SessionMoment } from '../../adapters/moment';
import type { Captured, SurfaceImpl } from '../../surface';

// Settle: when a session goes quiet, prod reads its newest rows, shapes them
// (shapeSettleTail) and asks the cheap model who acts next (settleRequest).
// The snapshot is exactly the shaper's input, newest first, so a replay sends
// the bytes prod would send for that moment. A fixture's row may omit the
// stored fields the shaper never reads (timestamp, line, ids).

type SettleRow = Pick<MessageRow, 'role' | 'content'> & Partial<Omit<MessageRow, 'role' | 'content'>>;

export interface SettleSnap {
  /** The rows prod's getMessagesForSummary hands shapeSettleTail: the newest SETTLE_TAIL_MESSAGES, or more past turns the agent passed on, newest first. */
  newestFirst: SettleRow[];
  /** The rows an earlier check read, newest first, when it found an ask no person has answered and named no wording. */
  rowsThen?: SettleRow[];
  /** What prod reads beside the tail: the person's requests and the agent's pin. */
  context?: SettleContext;
}

export interface SettleLabel {
  /** Several when each places the moment the same way (done with an armed trigger, or machine_wait behind it). */
  verdict: SettleVerdict | SettleVerdict[];
  /** What the card may ask of the person: a kind of need, or none (the row holds no ask of theirs). */
  need?: SettleNeed | 'none';
}

const REF_FORMS = `settle@ takes a fixture or a session line, like settle@fixture:<case> or settle@jx7c6zk:142 (${SESSION_LINE_FORMS})`;

/** The pin standing at the moment, read back from the agent's last `cast state` call; a later message from the person takes it down. */
function pinAt(newestFirst: MessageRow[]): SettleContext['pin'] {
  for (const row of newestFirst) {
    if (row.role === 'user' && isNavigableUserMessage(row as never) && !isMachineDeliveredMessage(row.content)) return null;
    for (const call of row.tool_calls ?? []) {
      const m = JSON.stringify(call.input ?? '').match(/cast state --status (\w+)\s+(?:-\s*<<\W*EOF\W*?n(.*?)\\+nEOF|\\*"(.*?)\\*")/);
      if (m) return { status: m[1], text: (m[2] ?? m[3] ?? '').replace(/\\+n/g, '\n').replace(/\\+"/g, '"') };
    }
  }
  return null;
}

/** The request prod posts for this moment. */
export const settleRequestFor = (snap: SettleSnap) => settleRequest(withAskSource(shapeSettleTail(snap.newestFirst), snap.rowsThen ?? []), snap.context);

/** Fixtures carry no clock; their rows read as a minute apart, ending here. */
const FIXTURE_CLOCK = Date.parse('2026-09-01T12:00:00.000Z');

/**
 * A session moment as prod's settle query reads it: the newest
 * SETTLE_TAIL_MESSAGES rows up to the moment, newest first, and further back
 * past turns the agent passed on (settleTailDone). /cli/read numbers
 * only non-empty rows, so the window can reach a few stored rows further back
 * than prod's; the shaper drops empty rows either way.
 */
export function settleCapture(moment: SessionMoment): Captured {
  const id = moment.conversation.id;
  const newestFirst = [...moment.rows].reverse();
  let read = SETTLE_TAIL_MESSAGES;
  while (read < newestFirst.length && !settleTailDone(newestFirst.slice(0, read))) read += SETTLE_TAIL_MESSAGES;
  const snapshot: SettleSnap = {
    newestFirst: newestFirst.slice(0, read),
    context: { requests: settleRequests(newestFirst, moment.rows.find((r) => isNavigableUserMessage(r as never))), pin: pinAt(newestFirst) },
  };
  return {
    snapshot,
    subject: { kind: 'session', id, title: moment.conversation.title ?? id },
    asOf: new Date(moment.at.timestamp).toISOString(),
    anchor: { kind: 'message', id: moment.at._id },
    name: `settle ${id.slice(0, 7)}:${moment.line}`,
    meta: { conversation_id: id, line: moment.line, ...(moment.conversation.model ? { model: moment.conversation.model } : {}) },
  };
}

const gate = (id: string, pass: boolean, summary: string): GateResult => ({ id, pass, decidedBy: 'mechanical', evidence: { summary } });

const settle: SurfaceImpl = {
  refForms: REF_FORMS,

  async capture(ref) {
    return settleCapture(await readSessionMoment(ref, REF_FORMS));
  },

  async replay(snap: SettleSnap, ctx) {
    const r = await ctx.call(settleRequestFor(snap));
    return { reply: r.text, parsed: parseSettleReply(r.text) };
  },

  gates(_snap: SettleSnap, out, label?: SettleLabel) {
    const parsed = out.parsed as ReturnType<typeof parseSettleReply> | undefined;
    const verdict = parsed?.verdict ?? null;
    const gates = [gate('parse', verdict !== null, verdict ? `VERDICT: ${verdict}` : `no VERDICT line parsed from: ${out.reply.slice(0, 120)}`)];
    if (label?.verdict) {
      const accepted = [label.verdict].flat();
      gates.push(gate('label-match', !!verdict && accepted.includes(verdict), `expected ${accepted.join(' or ')}, got ${verdict ?? 'nothing'}`));
    }
    if (label?.need) gates.push(gate('need-match', (parsed?.need ?? 'none') === label.need, `expected need ${label.need}, got ${parsed?.need ?? 'none'}`));
    return gates;
  },

  describe(snap: SettleSnap): ConvoMessage[] {
    const rows = [...snap.newestFirst].reverse();
    return toConvoMessages(rows.map((r, i) => ({ ...r, line: r.line ?? i + 1, timestamp: r.timestamp ?? FIXTURE_CLOCK - (rows.length - 1 - i) * 60_000 })));
  },

  productionReply: () => null,
};

export default settle;
