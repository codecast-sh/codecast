import { useCallback, useRef } from "react";
import { useConvex } from "convex/react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore, type DecisionDetailItem } from "../store/inboxStore";
import { DECISION_ANSWER_FIELDS } from "../store/ackSettledLocks";
import { principalOf } from "./useBootstrapCollection";
import { useConvexSync } from "./useConvexSync";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useServerAuthenticated, useServerAuthState } from "./useServerAuthSettled";
import { useCoarseNow } from "./useCoarseNow";
import { useMountEffect } from "./useMountEffect";
import { useWatchEffect } from "./useWatchEffect";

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
// so a page hides the copy it holds. `decision` is the server's answer this
// view got, for a reader that must not act on a cached copy. An empty answer while the socket has no
// identity says nothing about the decision, and the copy stays on screen.
export function useSyncDecisionDetail(ref: string | undefined): { ready: boolean; missing: boolean; gone: boolean; decision?: DecisionDetailItem["decision"]; error?: Error } {
  const signedIn = useServerAuthenticated();
  const { data, error } = useQueryNoThrow(api.sessionDecisions.getWithDoc, ref ? { decision_id: ref } : "skip");
  useConvexSync(
    data,
    useCallback((payload: any) => {
      if (!payload?.decision?._id) return;
      syncDecisionDetails([{ _id: payload.decision._id, ...payload }]);
    }, []),
  );
  return { ready: data !== undefined, decision: data?.decision, missing: data === null, gone: data === null && signedIn, error };
}

/** Open decisions whose page context the host keeps cached, newest first; getWithDocMany reads at most this many. */
const OPEN_DETAIL_CAP = 200;

/** How often every open decision is read again whatever its row says: what else a detail joins (its task, its stack, a role's name) changes without the row. An opened decision has its own live read. */
const OPEN_DETAIL_REFRESH_MS = 10 * 60_000;

/** One open decision to hold the detail of: `row` changes with what its list row says of the detail, `docAt` with its document. */
type OpenDecision = { id: string; row: string; docAt: number };

/** What one account's window has read between two refreshes. An account change, a cleared store or a refresh starts another. */
type Round = { principal: string; epoch: number; refresh: number; asked: Map<string, OpenDecision> };

// Every open decision the store lists (the viewer's queue, and the Line's
// decision inbox), as a stable text: it moves only when one opens, closes or
// changes, never on another row's or a live field's change.
let openHeld: { rows: object; docs: object; key: string } | undefined;
const openDecisions = (s: ReturnType<typeof useInboxStore.getState>): string => {
  if (openHeld?.rows !== s.sessionDecisions || openHeld.docs !== s.docs) {
    openHeld = { rows: s.sessionDecisions, docs: s.docs, key: JSON.stringify(readOpenDecisions(s)) };
  }
  return openHeld.key;
};
const readOpenDecisions = (s: ReturnType<typeof useInboxStore.getState>): OpenDecision[] =>
  Object.values(s.sessionDecisions)
    .filter((d) => d.status === "pending")
    .sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0))
    .slice(0, OPEN_DETAIL_CAP)
    .map((d) => ({
      id: d._id,
      row: JSON.stringify([d.updated_at, d.doc_id, d.task_id, d.stack_id, d.holder_key, d.asked_user_ids, d.hops, d.grant_id, d.passed_to, d.escalated, d.until, d.run]),
      docAt: (d.doc_id && s.docs[d.doc_id]?.updated_at) || 0,
    }));

// The sync host's prefetch (HostFeeders): the page context of every open
// decision the store lists, so a decision opened from the inbox or the Line
// paints its document, facts and ladder from cache at once. Read once per
// change, never held live: each answer joins the sessions that asked, so every
// heartbeat of any of them ran the whole batch again for the same words (one
// window, 1,984 times an hour, 2027-01-01).
export function useSyncOpenDecisionDetails(): void {
  const convex = useConvex();
  const { settled, identityLost } = useServerAuthState();
  const key = useInboxStore(openDecisions);
  const refresh = useCoarseNow(OPEN_DETAIL_REFRESH_MS);
  const principal = useInboxStore(principalOf);
  const epoch = useInboxStore((s) => s.syncLogFloorEpoch);
  const round = useRef<Round | null>(null);
  useMountEffect(() => () => { round.current = null; });
  const ready = settled && !identityLost;
  useWatchEffect(() => {
    if (!ready || !principal) return;
    const last = round.current;
    const r: Round = last && last.principal === principal && last.epoch === epoch && last.refresh === refresh
      ? last : { principal, epoch, refresh, asked: new Map() };
    round.current = r;
    const open = JSON.parse(key) as OpenDecision[];
    // One that closed is read again if it reopens: its answer, still on the way, was dropped.
    const ids = new Set(open.map((d) => d.id));
    for (const id of r.asked.keys()) if (!ids.has(id)) r.asked.delete(id);
    const held = useInboxStore.getState().decisionDetails;
    const need = open.filter((d) => {
      const before = r.asked.get(d.id);
      if (!before || before.row !== d.row) return true;
      return d.docAt > before.docAt && d.docAt > (held[d.id]?.doc?.updated_at ?? 0);
    });
    if (!need.length) return;
    for (const d of need) r.asked.set(d.id, d);
    convex.query(api.sessionDecisions.getWithDocMany, { decision_ids: need.map((d) => d.id) }).then(
      (payload: any) => {
        const s = useInboxStore.getState();
        // Another account, a cleared store or a newer round: none of it lands.
        if (round.current !== r || s.syncLogFloorEpoch !== r.epoch || principalOf(s) !== r.principal || !Array.isArray(payload)) return;
        // Nor does a decision that closed, changed or was read again since: a late answer would put it back as it was.
        const now = new Map((JSON.parse(openDecisions(s)) as OpenDecision[]).map((d) => [d.id, d.row]));
        const current = new Set(need.filter((d) => r.asked.get(d.id) === d && now.get(d.id) === d.row).map((d) => d.id));
        const rows = payload.filter((p: any) => current.has(p?.decision?._id)).map((p: any) => ({ _id: p.decision._id, ...p }));
        if (rows.length) syncDecisionDetails(rows);
      },
      // Asked again at the next change or refresh; the details held stay.
      () => { for (const d of need) if (r.asked.get(d.id) === d) r.asked.delete(d.id); },
    );
  }, [convex, ready, principal, epoch, key, refresh]);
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
