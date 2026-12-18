// Machine-local OpenCode profiles: the isolated OpenCode setups a machine can
// run a session under, each with its own data, config and state dirs. The
// server knows a profile by its id and the model ids it lists. Keys, base URLs
// and paths never enter these shapes. PURE isomorphic data for the daemon, the
// server and the apps. Import it by path, never through a barrel.

import { isClaudeProviderModelId, isClaudeProviderModelName } from "./modelOptions";

/** One model an OpenCode profile lists, as `<provider>/<model>`. Readers fall back to `id`. */
export interface OpencodeProfileModel {
  id: string;
  name?: string;
}

/** Public metadata about one machine-local OpenCode profile. */
export interface OpencodeProfile {
  /** The profile's name on its machine, for example `go`. */
  id: string;
  models: OpencodeProfileModel[];
}

export interface DeviceOpencodeProfileInventory {
  /** Change detector for `profiles`: the daemon's over what it sent, the
   *  server's over what it stored. */
  hash: string;
  collected_at: number;
  profiles: OpencodeProfile[];
  /** The reporting daemon starts a session under one of these profiles. A
   *  daemon that only reports them would run the machine's login instead. */
  can_launch?: boolean;
  /** The daemon reads a session's profile from the server at every launch and
   *  honors the one a resume carries. */
  live_profile?: boolean;
}

export const MAX_OPENCODE_PROFILES = 16;
export const MAX_OPENCODE_MODELS_PER_PROFILE = 200;
/** Across every profile of one report, so sixteen full profiles cannot make a 3,200 model row. */
export const MAX_OPENCODE_MODELS_TOTAL = 400;

// The profile id rule of the daemon's profile dirs: an id names a dir and lands in a
// launch file, so no slash, no dot-dot start, no spaces. Lowercase only, unlike
// Codex's rule, because `Work` and `work` are one folder on a case-insensitive disk
// (macOS, Windows) and two profiles with one login between them is a bug.
const OPENCODE_PROFILE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,40}$/;

export function isOpencodeProfileId(id: string): boolean {
  return OPENCODE_PROFILE_ID_RE.test(id);
}

/** The same charset and no-URL discipline as a Claude provider model id. */
export function isOpencodeModelId(id: string): boolean {
  return isClaudeProviderModelId(id);
}

export function isOpencodeModelName(name: string): boolean {
  return isClaudeProviderModelName(name);
}

/**
 * Rebuild a daemon's untrusted report from the keys known here: an invalid
 * profile or model is dropped alone, ids repeat once, counts are capped, and
 * null comes back when there is no profile list. Nothing the daemon adds
 * survives, so a path or a key it names by mistake is never stored.
 */
export function normalizeOpencodeProfileInventory(raw: unknown): Omit<DeviceOpencodeProfileInventory, "hash"> | null {
  const report = raw as { collected_at?: unknown; profiles?: unknown; can_launch?: unknown; live_profile?: unknown } | null | undefined;
  if (!Array.isArray(report?.profiles)) return null;
  const profiles = new Map<string, OpencodeProfile>();
  let modelTotal = 0;
  for (const profile of report.profiles) {
    if (profiles.size >= MAX_OPENCODE_PROFILES) break;
    const id: unknown = profile?.id;
    if (typeof id !== "string" || !isOpencodeProfileId(id) || profiles.has(id) || !Array.isArray(profile.models)) continue;
    const models = new Map<string, OpencodeProfileModel>();
    for (const model of profile.models) {
      if (models.size >= MAX_OPENCODE_MODELS_PER_PROFILE || modelTotal >= MAX_OPENCODE_MODELS_TOTAL) break;
      const modelId: unknown = model?.id;
      if (typeof modelId !== "string" || !isOpencodeModelId(modelId) || models.has(modelId)) continue;
      const name: unknown = model.name;
      models.set(modelId, { id: modelId, ...(typeof name === "string" && isOpencodeModelName(name) ? { name } : {}) });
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
