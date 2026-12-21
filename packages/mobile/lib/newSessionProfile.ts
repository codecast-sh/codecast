// The new-session sheet's profile choice for the agents that have profiles
// (Claude Code, Codex, OpenCode): which profiles the picked machine can start, what the
// pick resolves to there, and what the create carries. A profile the machine
// lacks reads as the default account, which is what starts. Kept free of React
// Native so it is testable.
import {
  claudeProfileRowsOffered,
  claudeProfilesWithLooks,
  launchClaudeProfilePick,
  type ClaudeProfileLooks,
  type ResolvedClaudeProfileLook,
} from '@codecast/shared/contracts/claudeProfileLook';
import { agentProfileRowsOffered, agentProfilesWithLooks, launchAgentProfilePick, type AgentProfileDevice } from '@codecast/shared/contracts/agentProfile';
import type { DeviceClaudeProfileInventory } from '@codecast/shared/contracts/modelOptions';

export type ProfileChoice = { profile: string | null; model: string | null };
export const NO_PROFILE: ProfileChoice = { profile: null, model: null };

export type ProfileMachine = AgentProfileDevice & { claude_profiles?: DeviceClaudeProfileInventory; claude_profile_looks?: ClaudeProfileLooks };

export interface NewSessionProfile {
  profiles: Array<ResolvedClaudeProfileLook & { models: Array<{ id: string; name?: string }> }>;
  /** What the pick resolves to on this machine. */
  pick: ProfileChoice;
  /** What the create carries for it: the profile (under its agent's field) and its model id, pinned to the machine that offered it. */
  stamps: { claude_profile?: string; codex_profile?: string; opencode_profile?: string; model?: string; target_device_id?: string };
}

/** The sheet's profile rows for `agentId` on `device`, or undefined when that agent has none to offer there. */
export function newSessionProfile(agentId: string, device: ProfileMachine | undefined, choice: ProfileChoice, deviceId: string | null): NewSessionProfile | undefined {
  if (agentId === 'claude' && claudeProfileRowsOffered(device, false)) {
    const pick = launchClaudeProfilePick(device, choice.profile, choice.model);
    return { profiles: claudeProfilesWithLooks(device), pick, stamps: pick.profile ? stamp('claude_profile', pick, deviceId) : {} };
  }
  if ((agentId === 'codex' || agentId === 'opencode') && agentProfileRowsOffered(device, agentId, false)) {
    const pick = launchAgentProfilePick(device, agentId, choice.profile, choice.model);
    return { profiles: agentProfilesWithLooks(device, agentId), pick, stamps: pick.profile ? stamp(`${agentId}_profile`, pick, deviceId) : {} };
  }
  return undefined;
}

// A profile runs on the machine whose profiles were offered, so that one is the pick; its model is the profile's own id.
function stamp(field: 'claude_profile' | 'codex_profile' | 'opencode_profile', pick: ProfileChoice, deviceId: string | null) {
  return { [field]: pick.profile!, model: pick.model ?? undefined, target_device_id: deviceId ?? undefined };
}
