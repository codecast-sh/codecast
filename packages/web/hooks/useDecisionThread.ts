import { useCallback } from "react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore, isConvexId } from "../store/inboxStore";
import type { DecisionThreadItem } from "../store/decisionThreadTypes";
import { useConvexSync } from "./useConvexSync";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useServerAuthSettled } from "./useServerAuthSettled";
import { useFeederError } from "./useSyncCollection";

const api = _api as any;

/** Who a decision's talk goes to (the server's decisionOwner), fed into
 *  decisionThreads from decisionThread.owner, which carries no comments. */
export function useDecisionOwner(decisionId: string): { ready: boolean; owner: DecisionThreadItem["owner"] } {
  const authSettled = useServerAuthSettled();
  const args = authSettled && isConvexId(decisionId) ? { decision_id: decisionId } : "skip";
  const { data, error } = useQueryNoThrow(api.decisionThread.owner, args);
  useFeederError("decisionThread.owner", error);
  useConvexSync(data, useCallback((d: any) => {
    if (!d) return;
    useInboxStore.getState().syncTable("decisionThreads", [{ _id: String(d._id), decision_short_id: d.decision_short_id, owner: d.owner }]);
  }, []));
  const owner = useInboxStore((s) => (s.decisionThreads[decisionId]?.owner ?? null) as DecisionThreadItem["owner"]);
  return { ready: data !== undefined, owner };
}
