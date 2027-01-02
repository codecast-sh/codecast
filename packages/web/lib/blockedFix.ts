// What "Fix everything" on the blocked banner does past the continue its rows
// already offer: sessions stopped on a spent Codex login carry on with Claude
// where their own machine has a Claude account with room.
import { runsInParentProcess } from "@codecast/shared/contracts/runsInParent";
import { tActive } from "@codecast/shared/i18n";
import { toast } from "sonner";
import { useInboxStore, type InboxSession } from "../store/inboxStore";
import { isParkedDispatchError } from "../store/mutativeMiddleware";
import { blockedLanes, type LaneDevice } from "./blockedLanes";
import { lacksAgent, type AgentMachine } from "./installedAgents";
import { isCodexAgent } from "./limitContinue";
import { laneExecutor } from "./needsPerson";
import { switchSessionAgent } from "./sessionAgentActions";

/** The stopped Codex sessions Claude can take over where they run. Workers are
 *  left to their parent, and a machine that is offline cannot switch one. */
export function claudeMoves(stopped: readonly InboxSession[], devices: readonly LaneDevice[], machineOf: (deviceId: string) => AgentMachine, now: number): InboxSession[] {
  const movable = stopped.filter((s) =>
    isCodexAgent(s.agent_type) && !runsInParentProcess(s) && !!s.owner_device_id
    && devices.some((d) => d.device_id === s.owner_device_id && d.online)
    && !lacksAgent(machineOf(s.owner_device_id), "claude_code"));
  const asClaude = movable.map((s) => ({ _id: s._id, owner_device_id: s.owner_device_id, agent_type: "claude_code", pending_api_error_kind: "limit" }));
  const executorFor = laneExecutor(devices);
  const open = new Set(blockedLanes({ sessions: asClaude, executorFor, pool: [], now })
    .filter((lane) => lane.state === "continue" || lane.state === "switch")
    .flatMap((lane) => lane.sessionIds));
  return movable.filter((s) => open.has(s._id));
}

/** Switch each session to Claude in place, then tell it to go on: a switch by
 *  itself only starts the agent. The continue is sent after its switch is
 *  taken, since one that reached the old Codex process would be lost. */
export async function carryOnWithClaude(sessions: readonly InboxSession[]): Promise<void> {
  const store = useInboxStore.getState();
  store.markBlockedReviveRequested(sessions.map((s) => s._id));
  const refused: string[] = [];
  for (const sess of sessions) {
    try {
      await switchSessionAgent(sess, "claude_code");
      const clientId = store.addOptimisticMessage(sess._id, "continue");
      store.sendMessage(sess._id, "continue", undefined, clientId);
    } catch (err) {
      if (isParkedDispatchError(err)) continue;
      refused.push(sess._id);
      store.clearBlockedReviveRequested([sess._id]);
    }
  }
  const moved = sessions.length - refused.length;
  if (moved > 0) toast.success(tActive("{count, plural, one {# Codex session continues} other {# Codex sessions continue}} on Claude", { count: moved }));
  if (refused.length > 0) toast.error(tActive("{count, plural, one {# session} other {# sessions}} could not switch to Claude", { count: refused.length }));
}
