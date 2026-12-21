// What a session that runs under a Claude provider profile shows about it: the
// profile's look (name, icon, color) and the display name of the model it runs
// as. Both are derived at render from the session's machine (its roster row:
// `claude_profiles` and `claude_profile_looks`); nothing is copied onto the
// session row. PURE isomorphic data for web and phone.

import { claudeProfileModelLabel, resolveClaudeProfileLook, type ClaudeProfileLooks, type ResolvedClaudeProfileLook } from "./claudeProfileLook";
import type { DeviceClaudeProfileInventory } from "./modelOptions";

export interface SessionClaudeProfile extends ResolvedClaudeProfileLook {
  /** The model id the session runs as: the profile's pick, else the row's model. */
  modelId: string | null;
  /** The model's display name from the profile's list; null when the list gives none different from the id. */
  modelName: string | null;
}

type ProfileDevice = {
  claude_profiles?: Pick<DeviceClaudeProfileInventory, "profiles"> | null;
  claude_profile_looks?: ClaudeProfileLooks | null;
};

/**
 * The profile a session runs under, as its machine reports and the person
 * dressed it. Null for a session with no profile (it renders as it always
 * did). A machine the roster does not hold, or a profile it no longer reports,
 * still names the profile: the id, the neutral icon and no color.
 */
export function sessionClaudeProfile(
  device: ProfileDevice | null | undefined,
  profileId: string | null | undefined,
  modelId?: string | null,
): SessionClaudeProfile | null {
  if (!profileId) return null;
  const look = resolveClaudeProfileLook(profileId, device?.claude_profile_looks?.[profileId]);
  const model = modelId ?? null;
  const listed = model ? device?.claude_profiles?.profiles.find((p) => p.id === profileId)?.models.find((m) => m.id === model) : undefined;
  return { ...look, modelId: model, modelName: listed ? claudeProfileModelLabel(listed).name : null };
}
