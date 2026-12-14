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
import {
  CLAUDE_PROVIDER_MODEL_ALIASES,
  MAX_CLAUDE_PROVIDER_MODELS_PER_PROFILE,
  MAX_CLAUDE_PROVIDER_PROFILES,
  isClaudeProviderModelId,
  isClaudeProviderModelName,
  isClaudeProviderProfileId,
  type DeviceClaudeProfileInventory,
  type DeviceModelInventory,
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
  profiles: v.array(v.object({
    id: v.string(),
    models: v.array(v.object({
      id: v.string(),
      name: v.optional(v.string()),
      aliases: v.array(v.union(...CLAUDE_PROVIDER_MODEL_ALIASES.map((alias) => v.literal(alias)))),
    })),
  })),
});

/** v.object rejects unknown keys. These bounds and charsets cover the values.
 *  Errors deliberately name no input value, which could be machine-local data. */
export function validateClaudeProfileInventory<T extends DeviceClaudeProfileInventory | undefined>(inventory: T): T {
  if (!inventory) return inventory;
  const valid = /^[a-f0-9]{16}$/.test(inventory.hash) &&
    Number.isFinite(inventory.collected_at) && inventory.collected_at >= 0 &&
    inventory.profiles.length <= MAX_CLAUDE_PROVIDER_PROFILES &&
    new Set(inventory.profiles.map((profile) => profile.id)).size === inventory.profiles.length &&
    inventory.profiles.every((profile) =>
      isClaudeProviderProfileId(profile.id) &&
      profile.models.length <= MAX_CLAUDE_PROVIDER_MODELS_PER_PROFILE &&
      new Set(profile.models.map((model) => model.id)).size === profile.models.length &&
      profile.models.every((model) =>
        isClaudeProviderModelId(model.id) &&
        (model.name === undefined || isClaudeProviderModelName(model.name)) &&
        model.aliases.length <= CLAUDE_PROVIDER_MODEL_ALIASES.length &&
        new Set(model.aliases).size === model.aliases.length &&
        model.aliases.every((alias) => CLAUDE_PROVIDER_MODEL_ALIASES.includes(alias))
      )
    );
  if (!valid) throw new Error("Invalid Claude profile inventory");
  return inventory;
}

/** Hash-gate each independent heartbeat inventory. An absent field never
 *  clears a report written by a newer daemon. */
export function heartbeatInventoryPatch(
  args: { model_inventory?: DeviceModelInventory; claude_profiles?: DeviceClaudeProfileInventory },
  existingDevice: {
    model_inventory?: DeviceModelInventory;
    claude_profiles?: DeviceClaudeProfileInventory;
  } | null | undefined,
): { model_inventory?: DeviceModelInventory; claude_profiles?: DeviceClaudeProfileInventory } {
  return {
    ...(args.model_inventory !== undefined && args.model_inventory.hash !== existingDevice?.model_inventory?.hash
      ? { model_inventory: args.model_inventory }
      : {}),
    ...(args.claude_profiles !== undefined && args.claude_profiles.hash !== existingDevice?.claude_profiles?.hash
      ? { claude_profiles: args.claude_profiles }
      : {}),
  };
}
