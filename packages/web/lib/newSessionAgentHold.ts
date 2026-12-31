import { launchDeviceId } from "@codecast/shared/contracts/claudeProfileLook";
import { missingAgentReason } from "./installedAgents";

type LaunchState = { sessions: Record<string, any>; conversations: Record<string, any>; machineRoster: readonly any[] };

/** Why a new session cannot start on the machine and agent its pickers hold, or null. A session with messages has started. */
export function newSessionAgentHold(s: LaunchState, conversationId: string): string | null {
  const row = s.sessions[conversationId] ?? s.conversations[conversationId];
  if (!row?.agent_type || (row.message_count ?? 0) > 0) return null;
  const deviceId = launchDeviceId(row);
  return missingAgentReason(deviceId ? s.machineRoster.find((d) => d.device_id === deviceId) : undefined, row.agent_type);
}
