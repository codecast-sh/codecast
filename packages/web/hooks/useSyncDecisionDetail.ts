import { useCallback, useMemo } from "react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore, type DecisionDetailItem } from "../store/inboxStore";
import { DECISION_ANSWER_FIELDS } from "../store/ackSettledLocks";
import { useConvexSync } from "./useConvexSync";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useServerAuthenticated } from "./useServerAuthSettled";

const api = _api as any;

/**
 * Store getWithDoc's payloads, and keep the decision's one home current: a
 * decision the store holds as a list row (sessionDecisions) takes the
 * payload's `decision`, which is the same row its list feeds send
 * (decisionRowsForViewer only adds the viewer's queue facts and a short
 * `passed_to`). So a page whose list feed is not mounted, such as an opened
 * decision, never draws a stale list row. A decision held only as a detail
 * stays there, and nothing joins the queue.
 */
export function syncDecisionDetails(rows: DecisionDetailItem[]): void {
  const s = useInboxStore.getState();
  s.syncTable("decisionDetails", rows);
  const held = rows.flatMap(({ decision }) => {
    const row = s.sessionDecisions[decision._id];
    if (!row) return [];
    const { passed_to: _short, ...fields } = decision as typeof decision & { passed_to?: unknown };
    // The payload is the whole row: an answer field it leaves out is unset on the server, never what this window painted.
    const kept = Object.fromEntries(Object.entries(row).filter(([k]) => !DECISION_ANSWER_FIELDS.includes(k)));
    return [{ ...kept, ...fields } as typeof row];
  });
  if (held.length) s.syncTable("sessionDecisions", held, { isDelta: true });
}

/**
 * Docs the server stopped showing this person: the store has closed their words
 * on every decision that carries one (store/closedDocCopies.ts). Somebody who is
 * asked may still read the doc through its decision, and only the server knows,
 * so each of those decisions is asked for once and its answer stored: the text
 * and the person's own rewrite again, or the fixed words. No answer leaves the
 * words closed.
 */
export async function refetchDecisionsOfDocs(convex: { query: (fn: any, args: any) => Promise<any> }, docIds: string[]): Promise<void> {
  const gone = new Set(docIds);
  const ids = Object.values(useInboxStore.getState().decisionDetails).flatMap((d) => (d.doc && gone.has(d.doc._id) ? [d._id] : []));
  for (let i = 0; i < ids.length; i += OPEN_DETAIL_CAP) {
    const payload = await convex.query(api.sessionDecisions.getWithDocMany, { decision_ids: ids.slice(i, i + OPEN_DETAIL_CAP) }).catch(() => null);
    if (!Array.isArray(payload) || !payload.length) continue;
    const rows: DecisionDetailItem[] = payload.map((p: any) => ({ _id: p.decision._id, ...p }));
    syncDecisionDetails(rows);
    useInboxStore.getState().reopenDecisionDocs(rows.map((r) => r._id));
  }
}

// The decision document page's per-view feeder (D4): getWithDoc by short id
// ("sd-N") or Convex id, stored under the decision's Convex id so the page
// paints from cache on the next visit. Returns readiness only; the page reads
// the store (useDecisionDetail). `missing` is any empty answer. `gone` is one
// given to a signed-in reader: the decision was deleted or is no longer theirs,
// so a page hides the copy it holds. An empty answer while the socket has no
// identity says nothing about the decision, and the copy stays on screen.
export function useSyncDecisionDetail(ref: string | undefined): { ready: boolean; missing: boolean; gone: boolean; error?: Error } {
  const signedIn = useServerAuthenticated();
  const { data, error } = useQueryNoThrow(api.sessionDecisions.getWithDoc, ref ? { decision_id: ref } : "skip");
  useConvexSync(
    data,
    useCallback((payload: any) => {
      if (!payload?.decision?._id) return;
      syncDecisionDetails([{ _id: payload.decision._id, ...payload }]);
    }, []),
  );
  return { ready: data !== undefined, missing: data === null, gone: data === null && signedIn, error };
}

/** Open decisions whose page context the host keeps cached, newest first; getWithDocMany reads at most this many. */
const OPEN_DETAIL_CAP = 200;

// Every open decision the store lists (the viewer's queue, and the Line's
// decision inbox) as a stable id list: re-subscribes only when one opens or
// closes, never on a field change.
const openIdsByCollection = new WeakMap<object, string>();
const openDecisionIds = (s: ReturnType<typeof useInboxStore.getState>): string => {
  const rows = s.sessionDecisions;
  let key = openIdsByCollection.get(rows);
  if (key === undefined) {
    key = computeOpenIds(rows);
    openIdsByCollection.set(rows, key);
  }
  return key;
};
const computeOpenIds = (rows: ReturnType<typeof useInboxStore.getState>["sessionDecisions"]): string =>
  Object.values(rows)
    .filter((d) => d.status === "pending")
    .sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0))
    .slice(0, OPEN_DETAIL_CAP)
    .map((d) => d._id)
    .sort()
    .join(",");

// The sync host's prefetch (HostFeeders): the page context of every open
// decision the store lists, so a decision opened from the inbox or the Line
// paints its document, facts and ladder from cache at once.
export function useSyncOpenDecisionDetails(): void {
  const key = useInboxStore(openDecisionIds);
  const args = useMemo(() => (key ? { decision_ids: key.split(",") } : "skip"), [key]);
  const { data } = useQueryNoThrow(api.sessionDecisions.getWithDocMany, args as any);
  useConvexSync(
    data,
    useCallback((payload: any) => {
      if (!Array.isArray(payload) || !payload.length) return;
      syncDecisionDetails(payload.filter((p: any) => p?.decision?._id).map((p: any) => ({ _id: p.decision._id, ...p })));
    }, []),
  );
}

// The detail row for a short id or Convex id, from the store.
export function useDecisionDetail(ref: string | undefined): DecisionDetailItem | undefined {
  return useInboxStore((s) => {
    if (!ref) return undefined;
    const direct = s.decisionDetails[ref];
    if (direct) return direct;
    for (const row of Object.values(s.decisionDetails)) {
      if (row.decision.short_id === ref) return row;
    }
    return undefined;
  });
}
