// Machine-local profiles of the agents after Claude (Codex now, OpenCode next)
// as a person meets them: the profiles a machine can start, the name, icon and
// color they gave each one, and the profile and model a blank session is set
// to. Claude's own looks stay in claudeProfileLook.ts; the look shape, icons
// and colors are shared from there. PURE isomorphic data: the server validates
// with it, web and phone draw from it. Import it by path, never through a barrel.

import {
  resolveClaudeProfileLook,
  type ClaudeProfileLooks,
  type ResolvedClaudeProfileLook,
} from "./claudeProfileLook";
import { isCodexProfileId, MAX_CODEX_PROFILES } from "./codexProfile";
import { isOpencodeProfileId, MAX_OPENCODE_PROFILES } from "./opencodeProfile";
import type { DeviceProfileInventory, ProfileInventoryModel, ProfileInventoryProfile } from "./profileInventory";

/** The agents whose profile looks live in the one shared field, by the name the inventory field carries. */
export const AGENT_PROFILE_AGENTS = ["codex", "opencode"] as const;
export type AgentProfileAgent = (typeof AGENT_PROFILE_AGENTS)[number];

export function isAgentProfileAgent(value: unknown): value is AgentProfileAgent {
  return typeof value === "string" && (AGENT_PROFILE_AGENTS as readonly string[]).includes(value);
}

/** The one stored field: a look by profile id, under each agent. */
export type AgentProfileLooks = Partial<Record<AgentProfileAgent, ClaudeProfileLooks>>;

/** What a machine's row holds for these agents: each one's reported inventory and the looks. */
export interface AgentProfileDevice {
  codex_profiles?: Pick<DeviceProfileInventory, "profiles" | "can_launch" | "live_profile"> | null;
  opencode_profiles?: Pick<DeviceProfileInventory, "profiles" | "can_launch" | "live_profile"> | null;
  agent_profile_looks?: AgentProfileLooks | null;
}

const AGENT_RULES: Record<AgentProfileAgent, { isId: (id: string) => boolean; maxProfiles: number }> = {
  codex: { isId: isCodexProfileId, maxProfiles: MAX_CODEX_PROFILES },
  opencode: { isId: isOpencodeProfileId, maxProfiles: MAX_OPENCODE_PROFILES },
};

export function isAgentProfileId(agent: AgentProfileAgent, id: unknown): id is string {
  return typeof id === "string" && AGENT_RULES[agent].isId(id);
}

export function maxAgentProfiles(agent: AgentProfileAgent): number {
  return AGENT_RULES[agent].maxProfiles;
}

/** The inventory an agent's daemon reported for this machine. */
export function agentProfileInventory(device: AgentProfileDevice | null | undefined, agent: AgentProfileAgent) {
  return agent === "codex" ? device?.codex_profiles : device?.opencode_profiles;
}

/** The profiles a new session can start under on this machine: none unless its daemon says it can launch them. */
export function launchableAgentProfiles(device: AgentProfileDevice | null | undefined, agent: AgentProfileAgent): ProfileInventoryProfile[] {
  const report = agentProfileInventory(device, agent);
  return report?.can_launch ? report.profiles.slice(0, maxAgentProfiles(agent)) : [];
}

/** A profile row on a machine, with the look resolved, in the machine's order. */
export function agentProfilesWithLooks(
  device: AgentProfileDevice | null | undefined,
  agent: AgentProfileAgent,
): Array<ResolvedClaudeProfileLook & { models: ProfileInventoryModel[] }> {
  const looks = device?.agent_profile_looks?.[agent];
  return (agentProfileInventory(device, agent)?.profiles ?? []).map((p) => ({
    ...resolveClaudeProfileLook(p.id, Object.prototype.hasOwnProperty.call(looks ?? {}, p.id) ? looks?.[p.id] : undefined),
    models: p.models,
  }));
}

/** The profile a blank session is set to, when this machine can start it. */
export function launchableAgentProfileFor(
  device: AgentProfileDevice | null | undefined,
  agent: AgentProfileAgent,
  profileId: string | null | undefined,
): ProfileInventoryProfile | undefined {
  if (!profileId || !isAgentProfileId(agent, profileId)) return undefined;
  return launchableAgentProfiles(device, agent).find((p) => p.id === profileId);
}

/** The profile and model a blank session is set to, as this machine can start
 *  them: the default account (nulls) when it has no such profile, and the
 *  profile's own default model when it does not list the one asked for. */
export function launchAgentProfilePick(
  device: AgentProfileDevice | null | undefined,
  agent: AgentProfileAgent,
  profileId: string | null | undefined,
  modelId: string | null | undefined,
): { profile: string | null; model: string | null } {
  const profile = launchableAgentProfileFor(device, agent, profileId);
  if (!profile) return { profile: null, model: null };
  return { profile: profile.id, model: modelId && profile.models.some((m) => m.id === modelId) ? modelId : null };
}

/** Whether a picker offers profile rows for a session on this machine. A new
 *  session rides its create, which any daemon that can launch a profile
 *  follows; a session the server already has is not offered a change. */
export function agentProfileRowsOffered(device: AgentProfileDevice | null | undefined, agent: AgentProfileAgent, existing: boolean): boolean {
  return !existing && launchableAgentProfiles(device, agent).length > 0;
}
