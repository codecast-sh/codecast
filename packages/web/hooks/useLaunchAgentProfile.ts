import { useMemo } from "react";
import { agentProfilesWithLooks, isAgentProfileAgent, launchAgentProfilePick, type AgentProfileAgent, type AgentProfileDevice } from "@codecast/shared/contracts/agentProfile";
import { launchDeviceId } from "@codecast/shared/contracts/claudeProfileLook";
import type { ClaudeProfileScope } from "../components/ClaudeProfileRows";
import { agentProfileRowSig, agentProfileScopeMode, commitAgentProfilePick } from "../lib/agentProfilePick";
import { viewerRunsSession } from "../lib/claudeProfilePick";
import { useInboxStore } from "../store/inboxStore";

type LiveProfiles = Parameters<typeof launchDeviceId>[0] & {
  codexProfile?: string | null; codexProfileModel?: string | null;
  opencodeProfile?: string | null; opencodeProfileModel?: string | null;
};

/**
 * The profile choice of a blank Codex or OpenCode session (the agent is the
 * session's own), when the machine it will run on can start one (its daemon
 * says so). A profile the machine does not have reads as the default, which is
 * what starts: the picker shows what runs. A session the server already has and
 * that runs under a profile gets the same scope locked and read-only (a pill
 * that names its profile, nothing to change). Any other agent gets nothing.
 */
export function useLaunchAgentProfile(
  conversationId: string,
  agentType: string,
  live: LiveProfiles | undefined,
): ClaudeProfileScope | undefined {
  const agent: AgentProfileAgent | null = isAgentProfileAgent(agentType) ? agentType : null;
  const deviceId = launchDeviceId(live);
  // The roster row churns with every heartbeat, and this runs under every agent pill:
  // subscribe to what the profile rows branch on, and read the row once that changes.
  const sig = useInboxStore((s) => (agent ? agentProfileRowSig(deviceId ? s.machineRoster.find((d) => d.device_id === deviceId) : undefined, agent) : ""));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const device = useMemo(() => (deviceId ? useInboxStore.getState().machineRoster.find((d) => d.device_id === deviceId) : undefined) as AgentProfileDevice | undefined, [deviceId, sig]);
  // Only the runner picks, and a stub is always its own runner.
  const runner = useInboxStore((s) => viewerRunsSession((s.conversations[conversationId] ?? s.sessions[conversationId]) as any, (s as any).currentUser?._id));
  if (!agent || !runner) return undefined;
  const [profile, model] = agent === "codex" ? [live?.codexProfile, live?.codexProfileModel] : [live?.opencodeProfile, live?.opencodeProfileModel];
  const current = launchAgentProfilePick(device, agent, profile, model);
  const scope = agentProfileScopeMode(agent, conversationId, device, current.profile);
  if (!scope) return undefined;
  return {
    profiles: agentProfilesWithLooks(device, agent),
    ...current,
    ...(scope === "locked" ? { locked: true, readOnly: true } : {}),
    onPick: (next) => commitAgentProfilePick({ agent, conversationId, next }),
  };
}
