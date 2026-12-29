import { useInboxStore } from "../store/inboxStore";
import { overviewEnabled } from "../store/overviewRailStore";

/** Whether this session's workspace has the overview on. */
export function useOverviewEnabled(conversationId: string | null): boolean {
  return useInboxStore((s) => overviewEnabled(s, conversationId));
}
