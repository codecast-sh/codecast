// Who answers for a decision, as the store holds it (convex decisionThread.owner):
// one `decisionThreads` row per decision a surface links from.

export type DecisionThreadOwnerVia = "asker" | "run" | "lead" | "workspace";

/** decisionThread.owner's answer, keyed by the decision's Convex id. */
export type DecisionThreadItem = {
  _id: string;
  decision_short_id?: string;
  owner: { conversation_id: string; short_id?: string; name: string; via: DecisionThreadOwnerVia } | null;
};
