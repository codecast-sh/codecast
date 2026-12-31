// Whether the viewer can start a priority's orchestrator (its goal line and
// page, on web and the phone): the priority is theirs and open, none was ever
// started (a closed one is opened and written to instead), and they have a
// machine to run it.
import { isOpenPriority, type PriorityRow } from "@codecast/shared/contracts/priorities";
import { useOnlyHostedAgent } from "./usePinnedAgents";

export function useCanStartOrchestrator(row: Pick<PriorityRow, "mine" | "status" | "session_id">): boolean {
  const onlyHosted = useOnlyHostedAgent();
  return row.mine && !row.session_id && isOpenPriority(row) && !onlyHosted;
}
