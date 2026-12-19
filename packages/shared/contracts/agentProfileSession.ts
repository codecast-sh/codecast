// What a session that runs under a machine-local profile shows about it, for
// every agent that has profiles: the profile's look (name, icon, color) and the
// display name of the model it runs as. The agent only picks which row fields
// name the profile and which part of the machine's roster row holds its look
// and models (Claude's own claude_profile_looks, or the one shared
// agent_profile_looks of the agents after Claude). Derived at render from the
// session's machine; nothing is copied onto the session row. PURE isomorphic
// data. Import it by path, never through a barrel.

import { agentProfileInventory, isAgentProfileAgent, type AgentProfileAgent, type AgentProfileDevice } from "./agentProfile";
import { claudeProfileModelLabel, resolveClaudeProfileLook } from "./claudeProfileLook";
import { sessionClaudeProfile, type SessionClaudeProfile } from "./claudeProfileSession";

/** The look and model name a profile session shows: one shape for every agent's profile. */
export type SessionProfile = SessionClaudeProfile;

/** The row fields that name a session's profile, per agent. */
export interface SessionProfileRow {
  agent_type?: string | null;
  claude_profile?: string | null;
  claude_profile_model?: string | null;
  codex_profile?: string | null;
  codex_profile_model?: string | null;
  opencode_profile?: string | null;
  opencode_profile_model?: string | null;
  model?: string | null;
}

/** An agent whose sessions can run under a profile: the row fields that hold
 *  it, and where its machine's roster row keeps the looks. A new agent is one
 *  line here (OpenCode: `opencode: { profile: "opencode_profile", model: "opencode_profile_model", lookup: "opencode" }`). */
const SESSION_PROFILE_AGENTS: Record<string, { profile: keyof SessionProfileRow; model: keyof SessionProfileRow; lookup: "claude" | AgentProfileAgent }> = {
  claude_code: { profile: "claude_profile", model: "claude_profile_model", lookup: "claude" },
  codex: { profile: "codex_profile", model: "codex_profile_model", lookup: "codex" },
  opencode: { profile: "opencode_profile", model: "opencode_profile_model", lookup: "opencode" },
};

/** The profile a row runs under, whatever its agent: null for a session with none (or an agent with no profiles). */
export function sessionProfileIdOf(row: SessionProfileRow | null | undefined): string | null {
  const fields = SESSION_PROFILE_AGENTS[row?.agent_type || "claude_code"];
  return (fields && row?.[fields.profile]) || null;
}

/** The model id a profile session runs as: the profile's own pick, else the row's model. */
export function sessionProfileModelOf(row: SessionProfileRow | null | undefined): string | null {
  const fields = SESSION_PROFILE_AGENTS[row?.agent_type || "claude_code"];
  return (fields && row?.[fields.model]) || row?.model || null;
}

/** An agent after Claude's profile: the look the person gave it on this machine, the neutral one when they gave none. */
export function sessionAgentProfile(
  device: AgentProfileDevice | null | undefined,
  agent: AgentProfileAgent,
  profileId: string | null | undefined,
  modelId?: string | null,
): SessionProfile | null {
  if (!profileId) return null;
  const looks = device?.agent_profile_looks?.[agent];
  const look = resolveClaudeProfileLook(profileId, Object.prototype.hasOwnProperty.call(looks ?? {}, profileId) ? looks?.[profileId] : undefined);
  const model = modelId ?? null;
  const listed = model ? agentProfileInventory(device, agent)?.profiles.find((p) => p.id === profileId)?.models.find((m) => m.id === model) : undefined;
  return { ...look, modelId: model, modelName: listed ? claudeProfileModelLabel(listed).name : null };
}

/** A session's profile look and model name, read off its machine's roster row. Null when the row has no profile. */
export function sessionProfileFor(
  device: (AgentProfileDevice & Parameters<typeof sessionClaudeProfile>[0]) | null | undefined,
  row: SessionProfileRow | null | undefined,
): SessionProfile | null {
  const profileId = sessionProfileIdOf(row);
  if (!profileId) return null;
  const lookup = SESSION_PROFILE_AGENTS[row?.agent_type || "claude_code"]!.lookup;
  const modelId = sessionProfileModelOf(row);
  return lookup === "claude" ? sessionClaudeProfile(device, profileId, modelId) : isAgentProfileAgent(lookup) ? sessionAgentProfile(device, lookup, profileId, modelId) : null;
}
