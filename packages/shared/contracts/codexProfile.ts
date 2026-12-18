// Machine-local Codex profiles: the saved Codex accounts a machine can run a
// session under, each with its own CODEX_HOME. The server knows a profile by
// its id and the model ids its home pins. Logins, endpoints and paths never
// enter these shapes. PURE isomorphic data for the daemon, the server and the
// apps.

import { isClaudeProviderModelId, isClaudeProviderModelName } from "./modelOptions";

/** One model a Codex profile's home names. Readers fall back to `id`. */
export interface CodexProfileModel {
  id: string;
  name?: string;
}

/** Public metadata about one machine-local Codex profile. */
export interface CodexProfile {
  /** The saved account's profile name on its machine, for example `work`. */
  id: string;
  models: CodexProfileModel[];
}

export interface DeviceCodexProfileInventory {
  /** Change detector for `profiles`: the daemon's over what it sent, the
   *  server's over what it stored. */
  hash: string;
  collected_at: number;
  profiles: CodexProfile[];
  /** The reporting daemon starts a session under one of these profiles. A
   *  daemon that only reports them would run the machine's login instead. */
  can_launch?: boolean;
  /** The daemon reads a session's profile from the server at every launch and
   *  honors the one a resume carries. */
  live_profile?: boolean;
}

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
