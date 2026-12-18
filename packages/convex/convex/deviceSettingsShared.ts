// Validator for the daemon-reported per-device agent-feature settings: which
// `cast install` snippets are enabled (keyed by canonical slug, so the backend
// and web never need the slug→config-key mapping) plus the tri-state stable
// mode. Stored on the device row, consumed by the web Settings page.
//
// Pure — no server/_generated imports — so schema.ts and the mutations can both
// import it. The slug keys themselves are defined once in
// @codecast/shared/contracts (SNIPPET_CATALOG); this validator is intentionally
// permissive about keys (v.record) so a new snippet doesn't require a schema
// migration to start reporting.

import { v } from "convex/values";
import { CLOUD_AGENT_SETUP_KINDS, CLOUD_SESSION_SOURCES, type CloudSessionSyncField } from "@codecast/shared/contracts";
import { CLAUDE_PROFILE_COLORS, CLAUDE_PROFILE_ICONS } from "@codecast/shared/contracts/claudeProfileLook";
import {
  MAX_CODEX_MODELS_PER_PROFILE,
  MAX_CODEX_PROFILES,
  isCodexModelId,
  isCodexModelName,
  isCodexProfileId,
  type CodexProfile,
  type CodexProfileModel,
  type DeviceCodexProfileInventory,
} from "@codecast/shared/contracts/codexProfile";
import {
  CLAUDE_PROVIDER_MODEL_ALIASES,
  MAX_CLAUDE_PROVIDER_MODELS_PER_PROFILE,
  MAX_CLAUDE_PROVIDER_PROFILES,
  isClaudeProviderModelId,
  isClaudeProviderModelName,
  isClaudeProviderProfileId,
  type ClaudeProviderModel,
  type ClaudeProviderProfile,
  type DeviceClaudeProfileInventory,
} from "@codecast/shared/contracts/modelOptions";

const optionalBoolean = v.optional(v.boolean());

/**
 * The account's cloud session sync settings, one optional boolean per
 * source in CLOUD_SESSION_SOURCES (unset = the source's default there): the
 * user row's fields and updateSyncSettings' arguments, so a new source is one
 * entry in the shared contract.
 */
export const cloudSessionSyncFields = Object.fromEntries(
  Object.values(CLOUD_SESSION_SOURCES).map(({ field }) => [field, optionalBoolean]),
) as Record<CloudSessionSyncField, typeof optionalBoolean>;

export const deviceSettingsValidator = v.object({
  snippets: v.optional(v.record(v.string(), v.boolean())),
  stable_mode: v.optional(
    v.union(v.literal("solo"), v.literal("team"), v.literal("off")),
  ),
  stable_global: v.optional(v.boolean()),
  // May the auto-switch loop spend one of this machine's Codex rate-limit reset
  // credits instead of switching accounts? Off unless the config says otherwise
  // — a credit is something the human earned, so nothing spends one on their
  // behalf until they say so (ct-49529, `codex_reset_credit_auto` in config.json).
  codex_reset_credit_auto: v.optional(v.boolean()),
  // Codecast's Claude Code hooks installed on this machine (hooks_enabled in
  // config.json, on unless turned off), and whether it may update itself.
  hooks_enabled: v.optional(v.boolean()),
  auto_update: v.optional(v.boolean()),
  // Does the session trailer hook add Codecast-Session to commits here?
  session_trailer: v.optional(v.boolean()),
  // This machine's `subagents.per_machine` (0 = no limit): the limit every
  // worker counting against it is judged by, whoever spawned it (subagentFleet.ts).
  subagents_per_machine: v.optional(v.number()),
});

// Daemon-reported model inventory for dynamic clients (opencode/pi): each
// client's own listing of launchable `provider/model` ids on this device.
// Hash-gated on both ends — the daemon resends only on change, the heartbeat
// mutation rewrites only on a hash mismatch — so the ~10KB list never churns.
// Keys are v.record so a future dynamic client needs no schema migration.
// What keeps a machine from reading each cloud agent provider, as its daemon's
// heartbeat reports it (CloudAgentSetupBlock): the provider, the kind of
// setup problem, the provider's reason, a limit's reset, and whether it holds
// sends alone. Never a credential.
export const cloudAgentBlocksValidator = v.array(v.object({
  provider: v.string(),
  kind: v.union(...CLOUD_AGENT_SETUP_KINDS.map((k) => v.literal(k))),
  reason: v.optional(v.string()),
  resets_at: v.optional(v.number()),
  sends_only: v.optional(v.boolean()),
  cli_signed_out: v.optional(v.boolean()),
}));

export const modelInventoryValidator = v.object({
  hash: v.string(),
  collected_at: v.number(),
  clients: v.record(v.string(), v.array(v.string())),
});

/** Machine-local Claude provider metadata, carried outside model_inventory so
 *  an older server ignores the whole field rather than rejecting that object. */
export const claudeProfileInventoryValidator = v.object({
  hash: v.string(),
  collected_at: v.number(),
  can_launch: v.optional(v.boolean()),
  live_profile: v.optional(v.boolean()),
  profiles: v.array(v.object({
    id: v.string(),
    models: v.array(v.object({
      id: v.string(),
      name: v.optional(v.string()),
      aliases: v.array(v.union(...CLAUDE_PROVIDER_MODEL_ALIASES.map((alias) => v.literal(alias)))),
    })),
  })),
});

/** The name, icon and color a person gave each Claude provider profile on this
 *  machine, by profile id. Web-set; the daemon's reports never touch it. The
 *  keys are the shared contract's, so the stored value is always drawable. */
export const claudeProfileLooksValidator = v.record(v.string(), v.object({
  name: v.optional(v.string()),
  icon: v.optional(v.union(...CLAUDE_PROFILE_ICONS.map((icon) => v.literal(icon)))),
  color: v.optional(v.union(...CLAUDE_PROFILE_COLORS.map((color) => v.literal(color)))),
}));

/** A daemon's report rebuilt from the keys known here, so nothing else is
 *  stored: a daemon newer than this server may send more. An invalid profile,
 *  model, name or alias is dropped alone. Null when there is no profile list to
 *  read, which leaves the stored report as it is. */
export function sanitizeClaudeProfileInventory(raw: unknown): Omit<DeviceClaudeProfileInventory, "hash"> | null {
  const report = raw as { collected_at?: unknown; profiles?: unknown; can_launch?: unknown; live_profile?: unknown } | null | undefined;
  if (!Array.isArray(report?.profiles)) return null;
  const profiles = new Map<string, ClaudeProviderProfile>();
  for (const profile of report.profiles) {
    if (profiles.size >= MAX_CLAUDE_PROVIDER_PROFILES) break;
    const id: unknown = profile?.id;
    if (typeof id !== "string" || !isClaudeProviderProfileId(id) || profiles.has(id) || !Array.isArray(profile.models)) continue;
    const models = new Map<string, ClaudeProviderModel>();
    for (const model of profile.models) {
      if (models.size >= MAX_CLAUDE_PROVIDER_MODELS_PER_PROFILE) break;
      const modelId: unknown = model?.id;
      if (typeof modelId !== "string" || !isClaudeProviderModelId(modelId) || models.has(modelId)) continue;
      const name: unknown = model.name;
      const aliases: unknown[] = Array.isArray(model.aliases) ? model.aliases : [];
      models.set(modelId, {
        id: modelId,
        ...(typeof name === "string" && isClaudeProviderModelName(name) ? { name } : {}),
        aliases: CLAUDE_PROVIDER_MODEL_ALIASES.filter((alias) => aliases.includes(alias)),
      });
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

/** Machine-local Codex profiles, carried beside claude_profiles for the same
 *  reason: an older server ignores the whole field. */
export const codexProfileInventoryValidator = v.object({
  hash: v.string(),
  collected_at: v.number(),
  can_launch: optionalBoolean,
  live_profile: optionalBoolean,
  profiles: v.array(v.object({
    id: v.string(),
    models: v.array(v.object({ id: v.string(), name: v.optional(v.string()) })),
  })),
});

/** Machine-local OpenCode profiles: the same shape as the Codex inventory,
 *  carried apart so an older server ignores the whole field. */
export const opencodeProfileInventoryValidator = v.object({
  hash: v.string(),
  collected_at: v.number(),
  can_launch: optionalBoolean,
  live_profile: optionalBoolean,
  profiles: v.array(v.object({
    id: v.string(),
    models: v.array(v.object({ id: v.string(), name: v.optional(v.string()) })),
  })),
});

/** sanitizeClaudeProfileInventory for Codex: rebuilt from the keys known here,
 *  an invalid profile or model dropped alone, null when there is no profile list. */
export function sanitizeCodexProfileInventory(raw: unknown): Omit<DeviceCodexProfileInventory, "hash"> | null {
  const report = raw as { collected_at?: unknown; profiles?: unknown; can_launch?: unknown; live_profile?: unknown } | null | undefined;
  if (!Array.isArray(report?.profiles)) return null;
  const profiles = new Map<string, CodexProfile>();
  for (const profile of report.profiles) {
    if (profiles.size >= MAX_CODEX_PROFILES) break;
    const id: unknown = profile?.id;
    if (typeof id !== "string" || !isCodexProfileId(id) || profiles.has(id) || !Array.isArray(profile.models)) continue;
    const models = new Map<string, CodexProfileModel>();
    for (const model of profile.models) {
      if (models.size >= MAX_CODEX_MODELS_PER_PROFILE) break;
      const modelId: unknown = model?.id;
      if (typeof modelId !== "string" || !isCodexModelId(modelId) || models.has(modelId)) continue;
      const name: unknown = model.name;
      models.set(modelId, { id: modelId, ...(typeof name === "string" && isCodexModelName(name) ? { name } : {}) });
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
