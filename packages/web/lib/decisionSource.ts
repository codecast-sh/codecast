// What a decision came from and which step of its flow it is: the data half of
// DecisionSource, shared by web (components/decisions/DecisionSource.tsx) and the
// phone (packages/mobile/components/decisions/DecisionSource.tsx).
import { useMemo } from "react";
import { flowName } from "@codecast/shared/contracts/flowPool";
import type { DecisionOrigin } from "@codecast/shared/contracts/decisionOrigin";
import { useInboxStore, type SessionDecisionItem } from "../store/inboxStore";
import { useSyncDecisionDetail } from "../hooks/useSyncDecisionDetail";
import { useRunWorkflow, useWorkflowRun } from "../hooks/useSyncWorkflows";
import { flowContext, flowPlace, runStanding, type FlowContext, type FlowPlace } from "./flowContext";

export type SourceDecision = Pick<SessionDecisionItem, "_id" | "short_id" | "status" | "task_id" | "workflow_run_id" | "gate_node_id" | "conversation_id" | "session_title" | "created_at">;

/** The decision's origin from its detail row, asking for the row when no feed holds it. */
export function useDecisionOrigin(decisionId: string): DecisionOrigin | undefined {
  const held = useInboxStore((s) => !!s.decisionDetails[decisionId]);
  useSyncDecisionDetail(held ? undefined : decisionId);
  return useInboxStore((s) => s.decisionDetails[decisionId]?.origin);
}

export type DecisionFlowPlace = { run: any; name: string; ctx: FlowContext; place: FlowPlace | null; standing: string };

/** Where the card's run stands, counted from the card's own station. Null off a run. */
export function useDecisionFlowPlace(decision: SourceDecision): DecisionFlowPlace | null {
  const run = useWorkflowRun(decision.workflow_run_id ?? null);
  const graph = useRunWorkflow(run);
  return useMemo(() => {
    if (!run) return null;
    const ctx = flowContext(run, graph, { decisionId: decision._id, nodeId: decision.gate_node_id });
    const name = flowName({ label: graph?.label ?? run.workflow_label, name: graph?.name ?? run.workflow_name }) || "Flow";
    return { run, name, ctx, place: flowPlace(ctx, graph, decision.status === "pending"), standing: runStanding(run, ctx).words };
  }, [run, graph, decision._id, decision.gate_node_id, decision.status]);
}

/** "Ship, Revise or Dropped". */
const orWords = (xs: string[]) => (xs.length <= 1 ? xs[0] ?? "" : `${xs.slice(0, -1).join(", ")} or ${xs[xs.length - 1]}`);

/** What follows the step, in a few words. `picks`: the answer chooses between them; else it is the one station after. */
export function stepNext(p: FlowPlace): { picks: boolean; words: string } | null {
  if (!p.next.length) return null;
  const more = p.next.length > 4 ? ` (+${p.next.length - 4})` : "";
  return { picks: p.state === "waiting" && p.next.length > 1, words: `${orWords(p.next.slice(0, 4))}${more}` };
}
