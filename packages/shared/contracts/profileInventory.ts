// What every agent after Claude reports for its machine-local profiles: an id
// and the model ids that profile lists, with one rule for reading an untrusted
// report. Codex and OpenCode differ only in their profile id and model rules and
// their caps, so a new agent passes those and copies nothing. PURE isomorphic data
// for the daemon, the server and the apps. Import it by path, never through a
// barrel.

/** One model a profile lists. Readers fall back to `id`. */
export interface ProfileInventoryModel {
  id: string;
  name?: string;
}

/** Public metadata about one machine-local profile. */
export interface ProfileInventoryProfile {
  id: string;
  models: ProfileInventoryModel[];
}

export interface DeviceProfileInventory<P extends ProfileInventoryProfile = ProfileInventoryProfile> {
  /** Change detector for `profiles`: the daemon's over what it sent, the
   *  server's over what it stored. */
  hash: string;
  collected_at: number;
  profiles: P[];
  /** The reporting daemon starts a session under one of these profiles. A
   *  daemon that only reports them would run the machine's login instead. */
  can_launch?: boolean;
  /** The daemon reads a session's profile from the server at every launch and
   *  honors the one a resume carries. */
  live_profile?: boolean;
}

export interface ProfileInventoryRules {
  maxProfiles: number;
  /** Models kept per profile. */
  maxModels: number;
  /** Models kept across every profile of one report, when the agent has one. */
  maxModelsTotal?: number;
  /** The agent's profile id rule. */
  isId: (id: string) => boolean;
  /** The agent's model id rule. */
  isModelId: (id: string) => boolean;
  /** The agent's model display name rule. */
  isModelName: (name: string) => boolean;
}

/**
 * Rebuild a daemon's untrusted report from the keys known here: an invalid
 * profile or model is dropped alone, ids repeat once, counts are capped, and
 * null comes back when there is no profile list. Nothing the daemon adds
 * survives, so a path or a key it names by mistake is never stored. A model id
 * and name pass the agent's own rule.
 */
export function normalizeProfileInventory(raw: unknown, rules: ProfileInventoryRules): Omit<DeviceProfileInventory, "hash"> | null {
  const report = raw as { collected_at?: unknown; profiles?: unknown; can_launch?: unknown; live_profile?: unknown } | null | undefined;
  if (!Array.isArray(report?.profiles)) return null;
  const profiles = new Map<string, ProfileInventoryProfile>();
  let modelTotal = 0;
  for (const profile of report.profiles) {
    if (profiles.size >= rules.maxProfiles) break;
    const id: unknown = profile?.id;
    if (typeof id !== "string" || !rules.isId(id) || profiles.has(id) || !Array.isArray(profile.models)) continue;
    const models = new Map<string, ProfileInventoryModel>();
    for (const model of profile.models) {
      if (models.size >= rules.maxModels || modelTotal >= (rules.maxModelsTotal ?? Infinity)) break;
      const modelId: unknown = model?.id;
      if (typeof modelId !== "string" || !rules.isModelId(modelId) || models.has(modelId)) continue;
      const name: unknown = model.name;
      models.set(modelId, { id: modelId, ...(typeof name === "string" && rules.isModelName(name) ? { name } : {}) });
      modelTotal++;
    }
    profiles.set(id, { id, models: [...models.values()] });
  }
  const at = report.collected_at;
  return {
    collected_at: typeof at === "number" && Number.isFinite(at) && at >= 0 ? at : Date.now(),
    profiles: [...profiles.values()],
    ...(report.can_launch === true ? { can_launch: true } : {}),
    ...(report.live_profile === true ? { live_profile: true } : {}),
  };
}
