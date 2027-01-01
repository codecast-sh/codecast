import { defineTable } from "convex/server";
import { v } from "convex/values";
import { SECRET_EVENT_KINDS } from "@codecast/shared/contracts/secrets";

/**
 * A secret's satellite tables (vault.md): its kept values, its ciphertexts,
 * its Ask first approvals and its audit trail. The secrets table itself stays
 * in schema.ts.
 */
export const secretValueTables = {

  // A secret's previous values: rotate (and a fulfill over a stored value)
  // keeps the old ciphertext here for 7 days so a person can restore it
  // (secrets.restore); a cron purges the expired ones. A sign-in's cookie
  // refresh writes no version. Bound to its workspace like the row's own.
  secret_versions: defineTable({
    secret_id: v.id("secrets"),
    workspace: v.string(),
    // The kept value (secret_values); value_enc is the LEGACY inline copy.
    value_id: v.optional(v.id("secret_values")),
    value_enc: v.optional(v.string()),
    fingerprint: v.optional(v.string()),
    signin_expires_at: v.optional(v.number()),
    has_otp: v.optional(v.boolean()),
    exposed_at: v.optional(v.number()), // the value's exposure mark (secrets.exposed_at) when rotated away: a restore puts it back
    value_digest: v.optional(v.string()), // and its digest (secrets.value_digest), likewise
    current_from: v.optional(v.number()), // when this value became current (its value_updated_at): its window runs to rotated_at
    earlier_windows: v.optional(v.array(v.object({ from: v.number(), before: v.number() }))), // and its spans before that, when it was restored (secrets.earlier_windows)
    rotated_at: v.number(),
    rotated_by: v.id("users"),
    expires_at: v.number(),
    // Past expires_at and being kept (lib/recordsKept): already off the secret's version_count, so nothing offers it any more.
    kept: v.optional(v.literal(true)),
  })
    .index("by_secret", ["secret_id", "rotated_at"])
    .index("by_expires_at", ["expires_at"]),

  // Every ciphertext a secret holds, current or kept: the payload JSON sealed
  // for its workspace and its secret (lib/secretCrypto.ts), so a value moved
  // to another one no longer opens. A row of its own so that a metadata read never loads up to
  // SECRET_PAYLOAD_MAX of ciphertext per secret: only the value paths (reveal,
  // cliRead, the redaction feed, a rotate's merge) read it, by id. No query
  // returns it.
  secret_values: defineTable({
    secret_id: v.id("secrets"),
    workspace: v.string(),
    value_enc: v.string(),
  }).index("by_secret", ["secret_id"]),

  // A workspace's data keys, wrapped by the key service (dataKeys.ts,
  // lib/sealed.ts). `scope` is the workspace key, or the outside account a
  // provider token belongs to; `master` the key service's key that wrapped it.
  // Kept for good: `recovery`, the same key encrypted to the offline recovery
  // key, is the way to open a backup without the AWS account.
  data_keys: defineTable({
    scope: v.string(),
    purpose: v.union(v.literal("value"), v.literal("digest")),
    master: v.string(),
    wrapped: v.string(),
    recovery: v.optional(v.string()),
    created_at: v.number(),
  }).index("by_scope", ["scope", "purpose", "master"]),

  // The hashes of the random parts of refresh tokens handed out for one row of
  // the sign-in library (lib/refreshSecrets.ts). `used_at`: when one of them
  // was first sent back, after which its session takes none from before.
  refresh_secrets: defineTable({
    refresh_token_id: v.id("authRefreshTokens"),
    session_id: v.id("authSessions"),
    hashes: v.array(v.string()),
    used_at: v.optional(v.number()),
  })
    .index("by_token", ["refresh_token_id"])
    .index("by_session", ["session_id", "used_at"]),

  // Ask first, per session: an agent's read of an ask_first secret files a
  // decision on its conversation (pending); a person's Approve makes it
  // approved for that conversation while it is active, for
  // SECRET_APPROVAL_TTL_MS at most (`at` is when it was approved), Deny
  // denied. A new value or an Ask first switch clears a secret's approvals.
  // The decision is the audit.
  secret_approvals: defineTable({
    secret_id: v.id("secrets"),
    workspace: v.string(),
    conversation_id: v.id("conversations"),
    decision_id: v.id("session_decisions"),
    status: v.union(v.literal("pending"), v.literal("approved"), v.literal("denied")),
    approved_by: v.optional(v.id("users")),
    at: v.number(),
    via: v.optional(v.literal("give")), // a manager's Give for this session on an access ask (lib/secretAccessAsks.ts)
    outside: v.optional(v.array(v.id("users"))), // no longer read or written; on rows from before 2026-12-28
    // What the read was for and the reason it gave, so the card can be written again. Absent on rows from before 2026-12-27.
    purpose: v.optional(v.union(v.literal("get"), v.literal("run"), v.literal("env"), v.literal("otp"), v.literal("signin"))),
    why: v.optional(v.string()),
  })
    .index("by_secret_conversation", ["secret_id", "conversation_id"])
    .index("by_decision", ["decision_id"]),

  // How often a secret was read, and last when and from which session: at most
  // one row per secret, written by secrets.tallyReads (lib/secretUses.ts). Apart
  // from the secret's row, which every read loads, so a count conflicts with no
  // read. The same fields on `secrets` are LEGACY: read until the first count here.
  secret_uses: defineTable({
    secret_id: v.id("secrets"),
    last_used_at: v.number(),
    last_used_by_conversation: v.optional(v.id("conversations")),
    use_count: v.number(),
  }).index("by_secret", ["secret_id"]),

  // One row: the _creationTime of the last secret_events row folded into secret_uses, where secrets.tallyReads goes on from.
  secret_tally_state: defineTable({ cursor: v.number() }),

  // Vault's audit trail: every create, change, reveal, agent read and request
  // of a secret, with who and from which session. Kept after the secret is
  // deleted (secret_name says what it was). Only the secret's panel reads it.
  // Rows with no secret are the workspace-wide redaction_sync counts of
  // earlier daemon fetches: none are written now, and nothing reads them.
  secret_events: defineTable({
    secret_id: v.optional(v.id("secrets")),
    workspace: v.string(),
    secret_name: v.optional(v.string()),
    // So the trail stays findable by sec-N after the secret is deleted.
    secret_short_id: v.optional(v.string()),
    kind: v.union(...SECRET_EVENT_KINDS.map((k) => v.literal(k))),
    actor_user_id: v.optional(v.id("users")),
    conversation_id: v.optional(v.id("conversations")),
    // What an agent read it for: get, run, env, otp or signin.
    purpose: v.optional(v.string()),
    // Where a read came from: the machine, and the trigger (tr-N) of a scheduled job.
    device_id: v.optional(v.string()),
    trigger: v.optional(v.string()),
    unknown_session: v.optional(v.boolean()), // it named a session that is none of the caller's
    // The approval decision an ask_first read filed or that settled it.
    decision_id: v.optional(v.id("session_decisions")),
    // Those old workspace-wide rows: how many values the daemon received.
    count: v.optional(v.number()),
    restricted: v.optional(v.boolean()), // on `deleted`: the secret was restricted, so its trail stays with its admins
    detail: v.optional(v.string()), // on access events: what changed ("Payments: can use → removed")
    at: v.number(),
  })
    .index("by_secret_at", ["secret_id", "at"])
    // Whether a value reached a user since it was written (secrets.ts reachedUser).
    .index("by_secret_actor_kind_at", ["secret_id", "actor_user_id", "kind", "at"])
    .index("by_short_id_at", ["secret_short_id", "at"])
    .index("by_workspace_at", ["workspace", "at"]),
};
