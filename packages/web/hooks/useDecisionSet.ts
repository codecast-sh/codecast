import { useCallback, useMemo } from "react";
import { useQueries } from "convex/react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "../store/inboxStore";
import { decisionQueueRow, decisionRowOf } from "../lib/decisions/decisionRef";
import { useConvexSync } from "./useConvexSync";
import { useServerAuthenticated } from "./useServerAuthSettled";
import { syncDecisionDetails } from "./useSyncDecisionDetail";

const api = _api as any;

/** Where a decision of a set stands: `missing` when it does not exist or is not the viewer's to read. */
export type SetMemberState = "open" | "settled" | "missing" | "loading";

/** A named set's decisions, fed and read: one the viewer's own lists do not hold loads as its page's row does, and one
 *  whose read comes back empty is known missing, so nothing waits on it. A held copy yields to that answer only when
 *  a signed-in reader got it (useSyncDecisionDetail's `gone`). Web's set list and both apps' "next" read this. */
export function useDecisionSet(set: readonly string[]): ReadonlyMap<string, SetMemberState> {
  const key = set.join(",");
  const unlisted = useInboxStore((s) => (key ? key.split(",").filter((r) => !decisionQueueRow(s, r)).join(",") : ""));
  const queries = useMemo(
    () => Object.fromEntries((unlisted ? unlisted.split(",") : []).map((r) => [r, { query: api.sessionDecisions.getWithDoc, args: { decision_id: r } }])),
    [unlisted],
  );
  const results = useQueries(queries) as Record<string, any>;
  const payloads = useMemo(() => Object.values(results).filter((p) => p?.decision?._id), [results]);
  useConvexSync(
    payloads.length ? payloads : undefined,
    useCallback((rows: any[]) => syncDecisionDetails(rows.map((p) => ({ _id: p.decision._id, ...p }))), []),
  );
  const signedIn = useServerAuthenticated();
  const statuses = useInboxStore((s) => (key ? key.split(",").map((r) => decisionRowOf(s, r)?.status ?? "").join(",") : ""));
  return useMemo(() => {
    const status = statuses.split(",");
    return new Map((key ? key.split(",") : []).map((r, i): [string, SetMemberState] => {
      if (results[r] === null && signedIn) return [r, "missing"];
      if (status[i]) return [r, status[i] === "pending" ? "open" : "settled"];
      return [r, results[r] === null || results[r] instanceof Error ? "missing" : "loading"];
    }));
  }, [key, statuses, results, signedIn]);
}
