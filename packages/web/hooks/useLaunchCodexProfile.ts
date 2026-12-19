import { useMemo } from "react";
import { agentProfilesWithLooks, launchAgentProfilePick, type AgentProfileDevice } from "@codecast/shared/contracts/agentProfile";
import { launchDeviceId } from "@codecast/shared/contracts/claudeProfileLook";
import type { ClaudeProfileScope } from "../components/ClaudeProfileRows";
import { agentProfileRowSig, codexProfileScopeMode, commitCodexProfilePick } from "../lib/agentProfilePick";
import { viewerRunsSession } from "../lib/claudeProfilePick";
import { useInboxStore } from "../store/inboxStore";

/**
 * The profile choice of a blank Codex session, when the machine it will run on
 * can start one (its daemon says so). A profile the machine does not have reads
 * as the default, which is what starts: the picker shows what runs. A session
 * the server already has and that runs under a profile gets the same scope
 * locked and read-only (a pill that names its profile, nothing to change).
 */
export function useLaunchCodexProfile(
  conversationId: string,
  agentType: string,
  live: Parameters<typeof launchDeviceId>[0] & { codexProfile?: string | null; codexProfileModel?: string | null } | undefined,
): ClaudeProfileScope | undefined {
  const deviceId = launchDeviceId(live);
  // The roster row churns with every heartbeat, and this runs under every agent pill:
  // subscribe to what the profile rows branch on, and read the row once that changes.
  const sig = useInboxStore((s) => agentProfileRowSig(deviceId ? s.machineRoster.find((d) => d.device_id === deviceId) : undefined, "codex"));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const device = useMemo(() => (deviceId ? useInboxStore.getState().machineRoster.find((d) => d.device_id === deviceId) : undefined) as AgentProfileDevice | undefined, [deviceId, sig]);
  // Only the runner picks, and a stub is always its own runner.
  const runner = useInboxStore((s) => viewerRunsSession((s.conversations[conversationId] ?? s.sessions[conversationId]) as any, (s as any).currentUser?._id));
  if (agentType !== "codex" || !runner) return undefined;
  const current = launchAgentProfilePick(device, "codex", live?.codexProfile, live?.codexProfileModel);
  const scope = codexProfileScopeMode(conversationId, device, current.profile);
  if (!scope) return undefined;
  return {
    profiles: agentProfilesWithLooks(device, "codex"),
    ...current,
    ...(scope === "locked" ? { locked: true, readOnly: true } : {}),
    onPick: (next) => commitCodexProfilePick({ conversationId, next }),
  };
}
