import { agentAnswersRow, underOwnersModel } from "@codecast/shared/contracts";

// Whether a row asks the viewer: its own open prompt, a pending decision in
// their queue, or a child's ask. Under the owners model a child's ask is its
// parent session's to answer, and a row an agent owner answers asks the viewer
// only through a decision that reached them (the agent passed it up). The
// replica's twin is the store's deriveInboxAsking.
export function rowAsks(conv: any, own: boolean, decision: boolean, child: boolean): boolean {
  if (!underOwnersModel(conv)) return own || decision || child;
  return decision || (own && !agentAnswersRow(conv));
}
