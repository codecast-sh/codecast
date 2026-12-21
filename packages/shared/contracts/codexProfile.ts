// Machine-local Codex profiles: the saved Codex accounts a machine can run a
// session under, each with its own CODEX_HOME. The server knows a profile by
// its id and the model ids its home pins. Logins, endpoints and paths never
// enter these shapes. PURE isomorphic data for the daemon, the server and the
// apps.

import { isClaudeProviderModelId, isClaudeProviderModelName } from "./modelOptions";
import { normalizeProfileInventory, type DeviceProfileInventory, type ProfileInventoryModel, type ProfileInventoryProfile } from "./profileInventory";

/** One model a Codex profile's home names. Readers fall back to `id`. */
export type CodexProfileModel = ProfileInventoryModel;

/** Public metadata about one machine-local Codex profile. `id` is the saved account's profile name on its machine, for example `work`. */
export type CodexProfile = ProfileInventoryProfile;

export type DeviceCodexProfileInventory = DeviceProfileInventory<CodexProfile>;

export const MAX_CODEX_PROFILES = 16;
export const MAX_CODEX_MODELS_PER_PROFILE = 64;

// The saved-account name rule of the daemon (codexAccounts.ts), which names a
// dir and lands on a command line.
const CODEX_PROFILE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,40}$/i;

export function isCodexProfileId(id: string): boolean {
  return CODEX_PROFILE_ID_RE.test(id);
}

/** The same charset and no-URL discipline as a Claude provider model id. */
export function isCodexModelId(id: string): boolean {
  return isClaudeProviderModelId(id);
}

export function isCodexModelName(name: string): boolean {
  return isClaudeProviderModelName(name);
}

/** A daemon's report rebuilt from the keys known here (see normalizeProfileInventory). */
export function normalizeCodexProfileInventory(raw: unknown): Omit<DeviceCodexProfileInventory, "hash"> | null {
  return normalizeProfileInventory(raw, { maxProfiles: MAX_CODEX_PROFILES, maxModels: MAX_CODEX_MODELS_PER_PROFILE, isId: isCodexProfileId, isModelId: isCodexModelId, isModelName: isCodexModelName });
}
