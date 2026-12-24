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
  })
    .index("by_secret", ["secret_id", "rotated_at"])
    .index("by_expires_at", ["expires_at"]),

  // Every ciphertext a secret holds, current or kept: the payload JSON
  // encrypted under the deployment's connection key with the workspace in its
  // derivation (secrets.ts), so a value moved to another workspace no longer
  // decrypts. A row of its own so that a metadata read never loads up to
  // SECRET_PAYLOAD_MAX of ciphertext per secret: only the value paths (reveal,
  // cliRead, the redaction feed, a rotate's merge) read it, by id. No query
  // returns it.
  secret_values: defineTable({
    secret_id: v.id("secrets"),
    workspace: v.string(),
    value_enc: v.string(),
  }).index("by_secret", ["secret_id"]),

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
    outside: v.optional(v.array(v.id("users"))), // whose input made this read ask (lib/outsideInput.ts); none may approve it
  })
    .index("by_secret_conversation", ["secret_id", "conversation_id"])
    .index("by_decision", ["decision_id"]),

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

  // What `vault scrub` (storedRedaction.ts) took out of messages already
  // stored: which item, in which session and line, when. Never the value.
  // Kept after the session and the secret are gone.
  stored_redactions: defineTable({
    user_id: v.id("users"),
    conversation_id: v.id("conversations"),
    item: v.string(),
    table: v.string(),
    row_id: v.string(),
    path: v.string(),
    line: v.optional(v.number()), // as `cast read` numbers it; absent on a copy of the text
    count: v.number(),
    at: v.number(),
    // On a message: what the mark replaced, by keyed digest, to know it when it is sent again (lib/keepMarks.ts).
    was: v.optional(v.object({ key: v.string(), start: v.string(), digest: v.string(), length: v.number(), spans: v.array(v.object({ start: v.number(), end: v.number(), name: v.string() })) })),
  })
    .index("by_user_at", ["user_id", "at"])
    .index("by_conversation_start", ["conversation_id", "was.start"])
    .index("by_row", ["row_id"])
    .index("by_conversation", ["conversation_id"]),
};
