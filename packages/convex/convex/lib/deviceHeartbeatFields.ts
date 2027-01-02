import { v } from "convex/values";

/**
 * Device row fields a daemon reports on its heartbeat and nothing else writes,
 * spread into the devices table (schema.ts).
 */
export const deviceHeartbeatFields = {
  // Managed-provider-key metadata (pl-207), heartbeat-reported. The public half
  // of the device's ECDH keypair — NOT a secret; the web encrypts a key to it so
  // Convex never sees plaintext. `managed_provider_ids` is which providers have a
  // key set here (ids only, never the keys) — drives the web's managed/unmanaged
  // status, mirroring how cc_accounts reports names-not-tokens.
  provider_key_pubkey: v.optional(v.string()),
  managed_provider_ids: v.optional(v.array(v.string())),
  // An OpenCode store here (its own or a profile's) has no tables this codecast
  // can read. Absent once readable.
  opencode_store_unreadable: v.optional(v.boolean()),
};
