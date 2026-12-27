import { workspaceKeyHasFeatureIn } from "../lib/teamFeatureRule";
import { useInboxStore } from "../store/inboxStore";
import { sessionWorkspaceOf } from "./useRepoFlows";

/** Whether this session's workspace has the overview on, as the server asks it. */
export function useOverviewEnabled(conversationId: string | null): boolean {
  return useInboxStore((s) => !!conversationId && workspaceKeyHasFeatureIn(s.teams, sessionWorkspaceOf(s, conversationId), "session_overview"));
}
