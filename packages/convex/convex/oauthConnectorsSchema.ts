// One table for every OAuth-connected app that is not Slack, GitHub or Google
// (those three predate this and keep their own tables). Keyed by provider so a
// new connector is a config row in oauthConnectors.ts, not a new table.
//
// Spliced into schema.ts with one spread, like the capability tables.

import { defineTable } from "convex/server";
import { v } from "convex/values";
import { storedRefreshFailure } from "./lib/tokenRefresh";

export const oauthConnectorTables = {
  app_installations: defineTable({
    /** "linear" | "notion" | … — a ConnectorId from oauthConnectors.ts. A bare
     *  string so adding a provider needs no schema migration. */
    provider: v.string(),
    /** Team-scoped connectors (Linear, Notion) bind to a workspace; personal
     *  ones to a user. Exactly one of these is set. */
    scope_user_id: v.optional(v.id("users")),
    team_id: v.optional(v.id("teams")),
    /** Who clicked Connect. */
    connected_by: v.id("users"),
    /** The external account (a Linear workspace name, a Notion workspace). */
    account_label: v.optional(v.string()),
    account_id: v.optional(v.string()),
    app_user_id: v.optional(v.string()),
    /** Encrypted with the same AES-GCM/HKDF scheme googleOAuth uses. Notion
     *  issues no refresh token (its access tokens do not expire); Linear does.
     *  So access_token_enc is always present and refresh_token_enc is optional. */
    access_token_enc: v.string(),
    refresh_token_enc: v.optional(v.string()),
    /** When the access token stops working, from the provider's expires_in.
     *  Linear rotates 24h tokens (since 2026-04-01); getFreshAccessTokenForTeam
     *  refreshes ahead of this. Absent with a refresh token present means
     *  "unknown", which refreshes on first use. */
    access_expires_at: v.optional(v.number()),
    /** Single flight for the refresh: the caller that claimed it talks to the
     *  provider, the rest wait for the row to change. Same lease shape as
     *  agent task claims; a dead claimant's lease expires in seconds. */
    refresh_lease_until: v.optional(v.number()),
    /** The claimant's ticket: outcome writes that carry another id are late
     *  finishes of an expired claim and are refused. */
    refresh_lease_id: v.optional(v.string()),
    granted_scopes: v.array(v.string()),
    /** Same two-phase confirm as Google: the row is PENDING until the
     *  authenticated browser session confirms it owns the redirect. */
    pending_confirm_hash: v.optional(v.string()),
    pending_expires_at: v.optional(v.number()),
    /** A RECONNECT's credentials, held apart from the live ones until the
     *  authenticated session that started it confirms. Writing them straight
     *  onto the row would have activated a grant nobody confirmed, which is
     *  the confirmation first connect requires. Dropped whole on expiry, a
     *  wrong confirmer or a replacement of its own; promoted whole on confirm. */
    pending_replacement: v.optional(v.object({
      confirm_hash: v.string(),
      expires_at: v.number(),
      /** Who started the reconnect — the confirmer must be this person, who is
       *  not necessarily the original `connected_by`. */
      initiated_by: v.id("users"),
      access_token_enc: v.string(),
      refresh_token_enc: v.optional(v.string()),
      access_expires_at: v.optional(v.number()),
      granted_scopes: v.array(v.string()),
      account_label: v.optional(v.string()),
      account_id: v.optional(v.string()),
      app_user_id: v.optional(v.string()),
    })),
    /** Health stamps read by the integrations page. issue-sync.md S1.5 —
     *  the same three fields github_app_installations carries, so one card
     *  renderer serves both. */
    last_webhook_at: v.optional(v.number()),
    last_sync_at: v.optional(v.number()),
    last_error: v.optional(v.string()),
    /** What kind of refresh failure `last_error` records (lib/tokenRefresh). */
    last_error_kind: v.optional(storedRefreshFailure),
    /** Non-secret settings a token connector needs beside its secret: a
     *  Sentry org slug, a PostHog host, an app's base url (external-data.md
     *  X1). Secrets stay in access_token_enc. */
    config: v.optional(v.record(v.string(), v.string())),
    /** A self-hosted tracker's own address: an optional base URL and extra
     *  request headers, one encrypted JSON blob under the token key (issue-sync.md
     *  S11). Secret by treatment: no query returns it, and a reconnect
     *  replaces it with the credential. Absent means the provider's default. */
    endpoint_enc: v.optional(v.string()),
    /** Which parts of `endpoint_enc` are set, so a card can say "set" or "not
     *  set" without decrypting. Booleans only: no address, no header name. */
    endpoint_has: v.optional(v.object({ base_url: v.boolean(), headers: v.boolean() })),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_provider_user", ["provider", "scope_user_id"])
    .index("by_provider_team", ["provider", "team_id"])
    // An inbound Whisk event names the Whisk user it is for (whiskEvents.ts).
    .index("by_provider_account", ["provider", "account_id"]),

  /** New-mail events from Whisk already taken (whiskEvents.ts), one per
   *  person and Gmail message, so Whisk's retries and a history replay wake
   *  nobody twice. Ids only, never a sender or subject. Pruned after a week. */
  whisk_mail_receipts: defineTable({
    user_id: v.id("users"),
    message_id: v.string(),
    received_at: v.number(),
  })
    .index("by_user_message", ["user_id", "message_id"])
    .index("by_received", ["received_at"]),

  /** New-text envelopes from a person's Macs already taken (imsgEvents.ts),
   *  one per person and Messages guid, so two Macs on one Apple ID wake
   *  nobody twice. The guid only, never a sender or text. Pruned after a week. */
  imsg_event_receipts: defineTable({
    user_id: v.id("users"),
    message_guid: v.string(),
    received_at: v.number(),
  })
    .index("by_user_guid", ["user_id", "message_guid"])
    .index("by_received", ["received_at"]),
};
