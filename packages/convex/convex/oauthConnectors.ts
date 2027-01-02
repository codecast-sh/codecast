// Generic OAuth connectors — Linear, Notion, and whatever comes next.
//
// Google's connector (googleOAuth.ts) worked out the hard parts: HMAC-signed
// state, AES-GCM refresh-token storage keyed off the client secret, and the
// two-phase confirm that stops a relay attack (the redirect lands in SOME
// browser; only the authenticated session that started the flow may finish
// it). This module reuses those exports and adds nothing to the security
// design — it only parameterizes the URLs, scopes and profile fetch, so a new
// provider is one entry in PROVIDERS and one env var pair.
//
// Every provider here binds to ONE workspace: a team (one connection serves
// every member, matching Slack) or a person (their own credential, which a
// resolver falls back to in every workspace they work in — appDescriptors.ts
// SCOPE). Mail stays on its own, personal-only path (googleOAuth.ts).

import { v } from "convex/values";
import { action, internalAction, internalMutation, internalQuery } from "./_generated/server";
import { httpAction } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { getAuthUserId } from "@convex-dev/auth/server";
import { getAuthenticatedUserId } from "./pendingMessages";
import { convexSiteUrl, webBaseUrl } from "./lib/slackOAuth";
import { decryptUnder, encryptRefreshToken } from "./googleOAuth";
import { openOr, readyToSeal, sealOr, type KeyCtx } from "./lib/sealed";
import { orKeyServiceError } from "./lib/keyService";
import { connectionPlace, type ConnectionField } from "./lib/sealedPlaces";
import { signStateWith, verifyStateWith } from "./lib/hmac";
import { readUnder } from "./lib/previousSecret";
import { claimRefreshOn, writeRefreshOutcomeOn, singleFlightRefresh, storedRefreshFailure } from "./lib/tokenRefresh";
import { sha256Hex } from "./lib/hash";
import { activeTeamMembershipFor } from "./lib/access";

/* ==========================================================================
 * The provider table
 * ========================================================================== */

export type ConnectorId = "linear" | "notion";

export interface ProviderConfig {
  id: ConnectorId;
  name: string;
  authorizeUrl: string;
  tokenUrl: string;
  /** Scopes requested at connect. Kept minimal on purpose — the same
   *  incremental-grant instinct as Gmail's readonly-first. */
  scopes: string[];
  /** Env var names carrying the client id / secret. */
  env: { clientId: string; clientSecret: string };
  /** How the token endpoint wants credentials. */
  tokenAuth: "body" | "basic";
  /** Fetch the connected account's label after exchange. Total: a failed
   *  profile read stores the connection unlabeled rather than failing it. */
  profile: (accessToken: string) => Promise<{ label?: string; id?: string; appUserId?: string }>;
  /** Extra authorize params some providers require. */
  authorizeExtra?: Record<string, string>;
}

const linear: ProviderConfig = {
  id: "linear",
  name: "Linear",
  authorizeUrl: "https://linear.app/oauth/authorize",
  tokenUrl: "https://api.linear.app/oauth/token",
  // write is what lets outbound push a title/state/label back onto an issue
  // (S5); read + issues:create alone can only ever create, never update.
  scopes: ["read", "write", "comments:create", "app:assignable"],
  env: { clientId: "LINEAR_OAUTH_CLIENT_ID", clientSecret: "LINEAR_OAUTH_CLIENT_SECRET" },
  tokenAuth: "body",
  // actor: "app" attributes our writes to the Codecast app rather than to
  // whoever happened to connect the workspace — the person who clicked
  // Connect should not appear as the author of every synced comment.
  authorizeExtra: { prompt: "consent", actor: "app" },
  profile: async (accessToken) => {
    try {
      const r = await fetch("https://api.linear.app/graphql", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ query: "{ organization { id name urlKey } viewer { id } }" }),
        signal: AbortSignal.timeout(10_000),
      });
      const j: any = await r.json();
      const org = j?.data?.organization;
      const appUserId = j?.data?.viewer?.id;
      return { ...(org ? { label: org.name ?? org.urlKey, id: org.id } : {}), ...(appUserId ? { appUserId } : {}) };
    } catch {
      return {};
    }
  },
};

const notion: ProviderConfig = {
  id: "notion",
  name: "Notion",
  authorizeUrl: "https://api.notion.com/v1/oauth/authorize",
  tokenUrl: "https://api.notion.com/v1/oauth/token",
  scopes: [], // Notion grants access per page the user shares; no scope string.
  env: { clientId: "NOTION_OAUTH_CLIENT_ID", clientSecret: "NOTION_OAUTH_CLIENT_SECRET" },
  tokenAuth: "basic",
  authorizeExtra: { owner: "user" },
  profile: async () => ({}), // Notion returns workspace_name IN the token response.
};

export const PROVIDERS: Record<ConnectorId, ProviderConfig> = { linear, notion };

const CONFIRM_TTL_MS = 15 * 60 * 1000;

export function providerEnv(p: ProviderConfig): { clientId: string; clientSecret: string } | null {
  const clientId = process.env[p.env.clientId];
  const clientSecret = process.env[p.env.clientSecret];
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

function notConfigured(p: ProviderConfig): string {
  return `${p.name} OAuth not configured (${p.env.clientId} / ${p.env.clientSecret})`;
}

function redirectUri(): string {
  return `${convexSiteUrl()}${CONNECTOR_CALLBACK_PATH}`;
}

export function isConnectorId(v: unknown): v is ConnectorId {
  return typeof v === "string" && v in PROVIDERS;
}

/* ==========================================================================
 * Connect
 * ========================================================================== */

// api_token is what lets `cast integrations connect linear` reach the same
// flow as the web button (googleOAuth.getConnectUrl and slack.getInstallUrl
// take it for the same reason). The signed state is identical either way, so
// the CLI and the browser cannot drift apart on what a callback carries.
export const getConnectUrl = action({
  args: {
    provider: v.string(),
    /** "team" (default) binds the connection to the caller's active team;
     *  "personal" to the caller alone. */
    scope: v.optional(v.string()),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<{ ok: boolean; url?: string; error?: string }> => {
    if (!isConnectorId(args.provider)) return { ok: false, error: "unknown provider" };
    const p = PROVIDERS[args.provider];
    const env = providerEnv(p);
    if (!env) return { ok: false, error: notConfigured(p) };
    const scope: AppConnectionScope = isAppConnectionScope(args.scope) ? args.scope : "team";
    const me: any = await ctx.runQuery(internal.oauthConnectors.resolveTeam, {
      api_token: args.api_token,
    });
    if (!me?.user_id) return { ok: false, error: "not signed in" };
    if (scope === "team" && !me?.team_id) {
      return { ok: false, error: `Join or create a team first, or connect ${p.name} personally` };
    }

    const state = await signStateWith(env.clientSecret, {
      provider: p.id,
      user_id: String(me.user_id),
      scope,
      ...(scope === "team" ? { team_id: String(me.team_id) } : {}),
      nonce: crypto.randomUUID(),
      // `ts`, not `iat`: verifyStateWith REQUIRES this exact field and rejects
      // any state without it, so an `iat` state failed every callback with
      // bad_state. Freshness (5 minutes) is enforced there, which is why no
      // second expiry check exists below.
      ts: Date.now(),
    });
    const url = new URL(p.authorizeUrl);
    url.searchParams.set("client_id", env.clientId);
    url.searchParams.set("redirect_uri", redirectUri());
    url.searchParams.set("response_type", "code");
    url.searchParams.set("state", state);
    // Linear wants its scopes comma-joined; everyone else space-joined.
    if (p.scopes.length > 0) url.searchParams.set("scope", p.scopes.join(p.id === "linear" ? "," : " "));
    for (const [k, val] of Object.entries(p.authorizeExtra ?? {})) url.searchParams.set(k, val);
    return { ok: true, url: url.toString() };
  },
});

/** The caller and the team a connector binds to: the team they work in and
 *  still belong to (lib/access.activeTeamMembershipFor), the same one
 *  appConnections.listConnections uses — resolving differently here would
 *  connect one team while the card reports another. */
export const resolveTeam = internalQuery({
  args: { api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return null;
    return {
      user_id: userId,
      team_id: (await activeTeamMembershipFor(ctx, userId))?.teamId ?? null,
    };
  },
});

/* ==========================================================================
 * Token endpoint + refresh
 * ========================================================================== */

/** One POST to the provider's token endpoint, in the shape it wants: Notion
 *  takes JSON with HTTP basic auth, Linear takes a form with the client pair
 *  in the body. Shared by the code exchange and the refresh. */
async function tokenRequest(
  p: ProviderConfig,
  env: { clientId: string; clientSecret: string },
  params: Record<string, string>,
): Promise<{ ok: boolean; status: number; tok: any }> {
  const signal = AbortSignal.timeout(15_000);
  const resp =
    p.tokenAuth === "basic"
      ? await fetch(p.tokenUrl, {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            Authorization: `Basic ${btoa(`${env.clientId}:${env.clientSecret}`)}`,
          },
          body: JSON.stringify(params),
          signal,
        })
      : await fetch(p.tokenUrl, {
          method: "POST",
          headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ ...params, client_id: env.clientId, client_secret: env.clientSecret }).toString(),
          signal,
        });
  let tok: any = null;
  try {
    tok = await resp.json();
  } catch {
    tok = null;
  }
  return { ok: resp.ok, status: resp.status, tok };
}

import { accessExpiresAt, needsRefresh, REFRESH_MARGIN_MS, REFRESH_LEASE_MS } from "./lib/tokenRefresh";
import { githubInstallTicketIntent, isAppConnectionScope, type AppConnectionScope } from "@codecast/shared/contracts";
import { CONNECTOR_CALLBACK_PATH } from "./lib/httpPaths";
export { accessExpiresAt, needsRefresh, REFRESH_MARGIN_MS, REFRESH_LEASE_MS };

/* ==========================================================================
 * Callback — code exchange, encrypted store, PENDING until confirmed
 * ========================================================================== */

export const callbackHandler = async (ctx: any, request: Request): Promise<Response> => {
  const url = new URL(request.url);
  const errorRedirect = (provider: string, reason: string) =>
    Response.redirect(`${webBaseUrl()}/settings/integrations?${provider}=error&reason=${encodeURIComponent(reason)}`, 302);

  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  if (!state || !code) {
    if (url.searchParams.get("error")) return errorRedirect("connector", url.searchParams.get("error")!);
    return new Response("bad_state", { status: 400 });
  }

  // The provider is inside the signed state, so try each secret until one
  // verifies — a state signed by Linear's secret cannot verify under Notion's.
  let st: Record<string, any> | null = null;
  let p: ProviderConfig | undefined;
  let env: { clientId: string; clientSecret: string } | null = null;
  for (const candidate of Object.values(PROVIDERS)) {
    const e = providerEnv(candidate);
    if (!e) continue;
    const verified = await readUnder(candidate.env.clientSecret, (secret) => verifyStateWith(secret, state));
    if (verified && verified.provider === candidate.id) {
      st = verified;
      p = candidate;
      env = e;
      break;
    }
  }
  // States minted before scopes existed carry only a team: they read as team
  // installs. A personal state names no team; a team state must.
  const scope: AppConnectionScope = isAppConnectionScope(st?.scope) ? st!.scope : "team";
  if (!st || !p || !env || typeof st.user_id !== "string" || (scope === "team" && typeof st.team_id !== "string")) {
    return new Response("bad_state", { status: 400 });
  }

  // Exchange the code.
  let tok: any;
  try {
    const res = await tokenRequest(p, env, { code, redirect_uri: redirectUri(), grant_type: "authorization_code" });
    tok = res.tok;
    if (!res.ok) return errorRedirect(p.id, tok?.error ?? `token_${res.status}`);
  } catch (err) {
    return errorRedirect(p.id, "token_exchange_failed");
  }
  if (typeof tok?.access_token !== "string") return errorRedirect(p.id, "no_access_token");

  const profile = await p.profile(tok.access_token);
  const label = profile.label ?? tok.workspace_name ?? undefined; // Notion puts it in the token response
  const accountId = profile.id ?? tok.workspace_id ?? undefined;
  const scopes: string[] =
    typeof tok.scope === "string" ? tok.scope.split(/[ ,]+/).filter(Boolean) : Array.isArray(tok.scope) ? tok.scope : p.scopes;

  const holder = scope === "team" ? { team_id: st.team_id } : { scope_user_id: st.user_id };
  const sealed = await orKeyServiceError(async () => ({
    access_token_enc: await sealOAuth(ctx, p.id, holder, "access_token_enc", tok.access_token, env.clientSecret),
    refresh_token_enc: typeof tok.refresh_token === "string" ? await sealOAuth(ctx, p.id, holder, "refresh_token_enc", tok.refresh_token, env.clientSecret) : undefined,
  }));
  if ("error" in sealed) return errorRedirect(p.id, "store_failed");
  const confirmToken = crypto.randomUUID();
  const confirmHash = await sha256Hex(confirmToken);
  const stored: any = await ctx.runMutation(internal.oauthConnectors.storeConnection, {
    provider: p.id,
    user_id: st.user_id,
    team_id: scope === "team" ? st.team_id : undefined,
    account_label: label,
    account_id: accountId,
    app_user_id: profile.appUserId,
    ...sealed,
    access_expires_at: accessExpiresAt(tok, Date.now()),
    granted_scopes: scopes,
    pending_confirm_hash: confirmHash,
  });
  if (!stored?.ok) return errorRedirect(p.id, stored?.error ?? "store_failed");

  // Two-phase: hand the confirm token to the browser in the fragment (never
  // sent to any server by the redirect), and let the authenticated session
  // finish it. See googleOAuth.ts for the relay-attack reasoning.
  return Response.redirect(
    `${webBaseUrl()}/settings/integrations?${p.id}=pending#installation=${encodeURIComponent(stored.id)}&confirm=${confirmToken}&provider=${p.id}`,
    302,
  );
};

export const callback = httpAction(callbackHandler);

/** The one connection row a scope holds for a provider, pending or not. */
export async function connectionRowFor(
  ctx: { db: any },
  provider: string,
  scope: { team_id?: any; user_id?: any },
): Promise<any | null> {
  if (scope.team_id) {
    return await ctx.db
      .query("app_installations")
      .withIndex("by_provider_team", (q: any) => q.eq("provider", provider).eq("team_id", scope.team_id))
      .first();
  }
  if (scope.user_id) {
    return await ctx.db
      .query("app_installations")
      .withIndex("by_provider_user", (q: any) => q.eq("provider", provider).eq("scope_user_id", scope.user_id))
      .first();
  }
  return null;
}

export const storeConnection = internalMutation({
  args: {
    provider: v.string(),
    user_id: v.string(),
    /** The team the connection binds to; absent binds it to `user_id` alone. */
    team_id: v.optional(v.string()),
    account_label: v.optional(v.string()),
    account_id: v.optional(v.string()),
    app_user_id: v.optional(v.string()),
    access_token_enc: v.string(),
    refresh_token_enc: v.optional(v.string()),
    access_expires_at: v.optional(v.number()),
    granted_scopes: v.array(v.string()),
    pending_confirm_hash: v.string(),
  },
  handler: async (ctx, args): Promise<{ ok: boolean; id?: string; error?: string }> => {
    const userId = (ctx.db as any).normalizeId("users", args.user_id);
    const teamId = args.team_id ? (ctx.db as any).normalizeId("teams", args.team_id) : undefined;
    if (!userId || (args.team_id && !teamId)) return { ok: false, error: "bad_ids" };
    const now = Date.now();
    const existing = await connectionRowFor(ctx, args.provider, teamId ? { team_id: teamId } : { user_id: userId });
    if (existing) {
      // A RECONNECT onto a confirmed row does not touch the live credentials.
      // Overwriting them activated a grant nobody confirmed — the redirect
      // lands in whichever browser followed it, and finishConfirm had nothing
      // left to check — so a reconnect bypassed the confirmation first connect
      // requires. The new grant waits in `pending_replacement` until the
      // authenticated session that started it promotes it, and the old one
      // keeps working meanwhile.
      if (!existing.pending_confirm_hash) {
        await (ctx.db as any).patch(existing._id, {
          pending_replacement: {
            confirm_hash: args.pending_confirm_hash,
            expires_at: now + CONFIRM_TTL_MS,
            initiated_by: userId,
            access_token_enc: args.access_token_enc,
            refresh_token_enc: args.refresh_token_enc,
            access_expires_at: args.access_expires_at,
            granted_scopes: args.granted_scopes,
            account_label: args.account_label,
            account_id: args.account_id,
            app_user_id: args.app_user_id,
          },
          updated_at: now,
        });
        return { ok: true, id: existing._id.toString() };
      }
      // Still pending: there is no live grant to protect, so the newest
      // attempt replaces the older one whole.
      await (ctx.db as any).patch(existing._id, {
        connected_by: userId,
        access_token_enc: args.access_token_enc,
        refresh_token_enc: args.refresh_token_enc ?? existing.refresh_token_enc,
        access_expires_at: args.access_expires_at,
        last_error: undefined,
        last_error_kind: undefined,
        refresh_lease_id: undefined,
        refresh_lease_until: undefined,
        granted_scopes: args.granted_scopes,
        account_label: args.account_label ?? existing.account_label,
        account_id: args.account_id ?? existing.account_id,
        app_user_id: args.app_user_id ?? existing.app_user_id,
        updated_at: now,
        pending_confirm_hash: args.pending_confirm_hash,
        pending_expires_at: now + CONFIRM_TTL_MS,
      });
      return { ok: true, id: existing._id.toString() };
    }
    const id = await (ctx.db as any).insert("app_installations", {
      provider: args.provider,
      team_id: teamId,
      scope_user_id: teamId ? undefined : userId,
      connected_by: userId,
      account_label: args.account_label,
      account_id: args.account_id,
      app_user_id: args.app_user_id,
      access_token_enc: args.access_token_enc,
      refresh_token_enc: args.refresh_token_enc,
      access_expires_at: args.access_expires_at,
      granted_scopes: args.granted_scopes,
      pending_confirm_hash: args.pending_confirm_hash,
      pending_expires_at: now + CONFIRM_TTL_MS,
      created_at: now,
      updated_at: now,
    });
    return { ok: true, id: id.toString() };
  },
});

/* ==========================================================================
 * Confirm — the authenticated half of the two-phase flow
 * ========================================================================== */

export const confirmConnection = action({
  args: { installation_id: v.string(), confirm_token: v.string() },
  handler: async (ctx, args): Promise<{ ok: boolean; error?: string }> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { ok: false, error: "not signed in" };
    const hash = await sha256Hex(args.confirm_token);
    const installIntent = githubInstallTicketIntent(args.installation_id);
    if (installIntent) {
      return await ctx.runAction(internal.githubApp.finishTicketInstall, { user_id: String(userId), intent_id: installIntent, ticket_hash: hash });
    }
    return await ctx.runMutation(internal.oauthConnectors.finishConfirm, {
      user_id: String(userId),
      installation_id: args.installation_id,
      token_hash: hash,
    });
  },
});

/** Is this person still allowed to hold this connection? Asked at CONFIRM, not
 *  only at connect: the fifteen minutes in between are enough to leave a team,
 *  and a grant activated after that answers for a workspace nobody in it
 *  authorised. Token connectors (tokenConnectors.ts) ask the same question
 *  before storing a pasted credential. */
export async function stillAuthorized(ctx: { db: any }, row: any, userId: any): Promise<boolean> {
  if (row.team_id) {
    const member = await ctx.db
      .query("team_memberships")
      .withIndex("by_user_team", (q: any) => q.eq("user_id", userId).eq("team_id", row.team_id))
      .first();
    return !!member;
  }
  return String(row.scope_user_id) === String(userId);
}

export const finishConfirm = internalMutation({
  args: { user_id: v.string(), installation_id: v.string(), token_hash: v.string() },
  handler: async (ctx, args): Promise<{ ok: boolean; error?: string }> => {
    const rowId = (ctx.db as any).normalizeId("app_installations", args.installation_id);
    if (!rowId) return { ok: false, error: "no_such_installation" };
    const r = await (ctx.db as any).get(rowId);
    if (!r) return { ok: false, error: "no_such_installation" };
    const userId = (ctx.db as any).normalizeId("users", args.user_id);
    if (!userId) return { ok: false, error: "wrong_user" };
    const now = Date.now();

    if (r.pending_confirm_hash) {
      // First connect: nothing is live yet, so an expired attempt takes the
      // whole row with it.
      if (typeof r.pending_expires_at === "number" && now > r.pending_expires_at) {
        await (ctx.db as any).delete(rowId);
        return { ok: false, error: "expired" };
      }
      if (r.pending_confirm_hash !== args.token_hash) return { ok: false, error: "bad_token" };
      if (String(r.connected_by) !== String(userId)) return { ok: false, error: "wrong_user" };
      if (!(await stillAuthorized(ctx, r, userId))) return { ok: false, error: "not_authorized" };
      await (ctx.db as any).patch(rowId, {
        pending_confirm_hash: undefined,
        pending_expires_at: undefined,
        updated_at: now,
      });
      return { ok: true };
    }

    const replacement = r.pending_replacement;
    if (!replacement) return { ok: true }; // already confirmed, nothing staged

    // A reconnect: the live grant stays exactly as it is until this promotion
    // succeeds, and every refusal below leaves it working.
    if (now > replacement.expires_at) {
      await (ctx.db as any).patch(rowId, { pending_replacement: undefined, updated_at: now });
      return { ok: false, error: "expired" };
    }
    if (replacement.confirm_hash !== args.token_hash) return { ok: false, error: "bad_token" };
    if (String(replacement.initiated_by) !== String(userId)) return { ok: false, error: "wrong_user" };
    if (!(await stillAuthorized(ctx, r, userId))) return { ok: false, error: "not_authorized" };
    await (ctx.db as any).patch(rowId, {
      connected_by: userId,
      access_token_enc: replacement.access_token_enc,
      refresh_token_enc: replacement.refresh_token_enc,
      access_expires_at: replacement.access_expires_at,
      granted_scopes: replacement.granted_scopes,
      account_label: replacement.account_label ?? r.account_label,
      account_id: replacement.account_id ?? r.account_id,
      app_user_id: replacement.app_user_id ?? r.app_user_id,
      // The promotion is the newest word on this connection: a refresh that
      // was in flight against the old credentials must not land on top of it.
      last_error: undefined,
      last_error_kind: undefined,
      refresh_lease_id: undefined,
      refresh_lease_until: undefined,
      pending_replacement: undefined,
      updated_at: now,
    });
    return { ok: true };
  },
});

/* ==========================================================================
 * Read + disconnect
 * ========================================================================== */

export const disconnect = action({
  args: { installation_id: v.string() },
  handler: async (ctx, args): Promise<{ ok: boolean; error?: string }> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { ok: false, error: "not signed in" };
    return await ctx.runMutation(internal.oauthConnectors.deleteConnection, {
      user_id: String(userId),
      installation_id: args.installation_id,
    });
  },
});

export const deleteConnection = internalMutation({
  args: { user_id: v.string(), installation_id: v.string() },
  handler: async (ctx, args): Promise<{ ok: boolean; error?: string }> => {
    const rowId = (ctx.db as any).normalizeId("app_installations", args.installation_id);
    if (!rowId) return { ok: false, error: "no_such_installation" };
    const r = await (ctx.db as any).get(rowId);
    if (!r) return { ok: true };
    const userId = (ctx.db as any).normalizeId("users", args.user_id);
    if (!userId) return { ok: false, error: "not_a_member" };
    if (r.team_id) {
      // Any team member may disconnect a team connection: it is the team's,
      // and a departed connector must not leave a live grant nobody can revoke.
      const member = await (ctx.db as any)
        .query("team_memberships")
        .withIndex("by_user_team", (q: any) => q.eq("user_id", userId).eq("team_id", r.team_id))
        .first();
      if (!member) return { ok: false, error: "not_a_member" };
    } else if (String(r.scope_user_id) !== String(userId)) {
      // A personal connection is its owner's alone.
      return { ok: false, error: "not_the_owner" };
    }
    await (ctx.db as any).delete(rowId);
    return { ok: true };
  },
});

/**
 * The connection a piece of work acts through: the work's team's, else the
 * acting user's personal one, while that person is on the team: a grant lent to
 * a team's work ends when its owner leaves. Credential fields only, for the
 * refresh action; nothing hands a token to a client. A pending (unconfirmed) row is no
 * connection.
 */
export async function connectionForWork(
  ctx: { db: any },
  provider: string,
  scope: { team_id?: Id<"teams">; user_id?: Id<"users"> },
): Promise<any | null> {
  const confirmed = (row: any) => (row && !row.pending_confirm_hash ? row : null);
  const team = scope.team_id ? confirmed(await connectionRowFor(ctx, provider, { team_id: scope.team_id })) : null;
  if (team) return team;
  if (scope.team_id && scope.user_id && !(await stillAuthorized(ctx, { team_id: scope.team_id }, scope.user_id))) return null;
  return scope.user_id ? confirmed(await connectionRowFor(ctx, provider, { user_id: scope.user_id })) : null;
}

export const getConnection = internalQuery({
  args: { provider: v.string(), team_id: v.optional(v.id("teams")), user_id: v.optional(v.id("users")) },
  handler: async (ctx, args) => {
    if (!isConnectorId(args.provider)) return null;
    const row = await connectionForWork(ctx, args.provider, args);
    if (!row) return null;
    return {
      _id: row._id,
      team_id: row.team_id as Id<"teams"> | undefined,
      scope_user_id: row.scope_user_id as Id<"users"> | undefined,
      access_token_enc: row.access_token_enc as string,
      refresh_token_enc: row.refresh_token_enc as string | undefined,
      access_expires_at: row.access_expires_at as number | undefined,
      refresh_lease_until: row.refresh_lease_until as number | undefined,
      refresh_lease_id: row.refresh_lease_id as string | undefined,
    };
  },
});

/** Transition: accept the released action's access-only stamp on this table
 *  only; remove in the release after the two-ciphertext stamp ships. */
const LEGACY_STAMP = { acceptLegacyAccessStamp: true } as const;

/** An OAuth token as it is stored for its connection. */
const sealOAuth = (ctx: KeyCtx, provider: string, holder: { team_id?: unknown; scope_user_id?: unknown }, field: ConnectionField, token: string, clientSecret: string): Promise<string> =>
  sealOr(ctx, token, connectionPlace(provider, holder, field), () => encryptRefreshToken(token, clientSecret));

/** Claim the refresh for one row (lib/tokenRefresh.claimRefreshOn). */
export const claimRefresh = internalMutation({
  args: { installation_id: v.id("app_installations"), expected_enc: v.string(), now: v.number() },
  // Linear rows always cache an access ciphertext, so the released action's
  // access-only stamp is still a proof here (lib/tokenRefresh.StampOptions).
  handler: async (ctx, args) => await claimRefreshOn(ctx.db, args.installation_id, args.expected_enc, args.now, LEGACY_STAMP),
});

/** Persist one refresh outcome, fenced (lib/tokenRefresh.writeRefreshOutcomeOn). */
export const updateStoredTokens = internalMutation({
  args: {
    installation_id: v.id("app_installations"),
    expected_enc: v.string(),
    lease: v.string(),
    access_token_enc: v.optional(v.string()),
    refresh_token_enc: v.optional(v.string()),
    access_expires_at: v.optional(v.number()),
    last_error: v.optional(v.string()),
    last_error_kind: v.optional(storedRefreshFailure),
  },
  handler: async (ctx, args) => {
    const { installation_id, ...outcome } = args;
    return await writeRefreshOutcomeOn(ctx.db, installation_id, outcome, LEGACY_STAMP);
  },
});

/**
 * The access token for the connection a piece of work acts through (the
 * team's, else the acting user's personal one), refreshed single flight when
 * it is expiring or of unknown age (lib/tokenRefresh.singleFlightRefresh).
 * `force` refreshes regardless of the recorded expiry, for a caller that
 * just got a 401 on a token this function considered fresh.
 */
export const getFreshAccessToken = internalAction({
  args: {
    provider: v.string(),
    team_id: v.optional(v.id("teams")),
    user_id: v.optional(v.id("users")),
    force: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<{ ok: boolean; token?: string; error?: string }> => {
    if (!isConnectorId(args.provider)) return { ok: false, error: "unknown provider" };
    const p = PROVIDERS[args.provider];
    const env = providerEnv(p);
    if (!env) return { ok: false, error: notConfigured(p) };
    let holder: { team_id?: Id<"teams">; scope_user_id?: Id<"users"> } = {};
    const res = await singleFlightRefresh({
      provider: p.name,
      read: async () => {
        const row = await ctx.runQuery(internal.oauthConnectors.getConnection, {
          provider: p.id,
          team_id: args.team_id,
          user_id: args.user_id,
        });
        if (row) holder = { team_id: row.team_id, scope_user_id: row.scope_user_id };
        return row;
      },
      claim: (installation_id, expected_enc, now) =>
        ctx.runMutation(internal.oauthConnectors.claimRefresh, { installation_id, expected_enc, now }),
      write: (installation_id, outcome) =>
        ctx.runMutation(internal.oauthConnectors.updateStoredTokens, { installation_id, ...outcome }),
      decrypt: (enc, field) => openOr(enc, connectionPlace(p.id, holder, field), () => decryptUnder(enc, p.env.clientSecret)),
      encrypt: (plain, field) => sealOAuth(ctx, p.id, holder, field, plain, env.clientSecret),
      ready: () => readyToSeal(ctx, connectionPlace(p.id, holder, "access_token_enc").scope),
      request: (refreshToken) => tokenRequest(p, env, { grant_type: "refresh_token", refresh_token: refreshToken }),
      force: args.force,
      errors: {
        noConnection: `no_connection: ${p.name} is not connected for this workspace or by you`,
        undecryptable: `${p.name} token undecryptable (${p.env.clientSecret} rotated?): reconnect ${p.name}`,
        reconnect: `reconnect ${p.name} from Settings > Integrations`,
      },
    });
    return res.ok ? { ok: true, token: res.token } : { ok: false, error: res.error };
  },
});
