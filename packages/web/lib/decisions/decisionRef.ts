import type { DecisionDetailItem, SessionDecisionItem } from "../../store/inboxStore";

// A decision's row from the ref an address or a message names it by. Both homes
// a row lives in (the queue's, and a decision page's own) are keyed by Convex id
// and refs are mostly short ids, so each collection keeps an index by both.
type State = { sessionDecisions: Record<string, SessionDecisionItem>; decisionDetails: Record<string, DecisionDetailItem> };

const queueIndex = new WeakMap<object, Map<string, SessionDecisionItem>>();
const detailIndex = new WeakMap<object, Map<string, SessionDecisionItem>>();

function byRef<T>(cache: WeakMap<object, Map<string, SessionDecisionItem>>, rows: Record<string, T>, row: (r: T) => SessionDecisionItem | undefined): Map<string, SessionDecisionItem> {
  let idx = cache.get(rows);
  if (!idx) {
    idx = new Map();
    for (const r of Object.values(rows)) {
      const d = row(r);
      if (!d) continue;
      idx.set(d._id.toLowerCase(), d);
      if (d.short_id) idx.set(d.short_id.toLowerCase(), d);
    }
    cache.set(rows, idx);
  }
  return idx;
}

export const decisionQueueRow = (s: State, ref: string) => byRef(queueIndex, s.sessionDecisions, (d) => d).get(ref.toLowerCase());
export const decisionRowOf = (s: State, ref: string) => decisionQueueRow(s, ref) ?? byRef(detailIndex, s.decisionDetails, (d) => d?.decision).get(ref.toLowerCase());
