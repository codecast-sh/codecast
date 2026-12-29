// The GitHub connect step: the wider grant (`repo read:org`) that sign-in no
// longer asks for. Shaped on googleOAuth.ts: a signed-in action hands back the
// authorize URL, GitHub redirects to a callback on the convex host, the callback
// exchanges the code and stores the token with the scopes GitHub says it granted.
//
// Where it differs from Google:
//   The callback sits under the sign-in callback (`/api/auth/callback/github`),
//   so the proxy already forwards it (/api/auth/*). The router tries an exact
//   path before the auth library's prefix route, so this one wins. GitHub
//   matches a subdirectory of the registered callback URL only on apps with
//   wildcard matching on (older apps), so the OAuth app must register this URL
//   as well as the sign-in one (docs/SELF-HOSTING.md).
//   There is no pending row to confirm. A relayed authorize URL would bind a
//   victim's token to the attacker's row, so the callback stores nothing unless
//   the GitHub account behind the new token is the one already linked to the
//   user the signed state names (storeGithubGrant checks the id).
//
// The OAuth client is the sign-in one (AUTH_GITHUB_ID / AUTH_GITHUB_SECRET).
import { sealToken } from "./sealed";
import { githubUserPlace } from "./sealedPlaces";
import { httpAction } from "../_generated/server";
import { internal } from "../_generated/api";
import { signStateWith, verifyStateWith } from "./hmac";
import { GITHUB_CONNECT_SCOPES, parseGithubScopes } from "@codecast/shared/contracts/githubScopes";

import { GITHUB_CONNECT_CALLBACK_PATH } from "./httpPaths";
export { GITHUB_CONNECT_CALLBACK_PATH };

/** The in-app pages a connect may return to: the ones that offer it. */
export const GITHUB_RETURN_PATHS = ["/settings/accounts", "/settings/team"] as const;
export type GithubReturnPath = (typeof GITHUB_RETURN_PATHS)[number];

export function githubReturnPath(raw: unknown): GithubReturnPath | undefined {
  return (GITHUB_RETURN_PATHS as readonly unknown[]).includes(raw) ? (raw as GithubReturnPath) : undefined;
}

// A person needs a minute at GitHub's consent screen, not an hour.
const STATE_MAX_AGE_MS = 15 * 60 * 1000;

function githubEnv(): { clientId: string; clientSecret: string } | null {
  const clientId = process.env.AUTH_GITHUB_ID;
  const clientSecret = process.env.AUTH_GITHUB_SECRET;
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

// The base Convex Auth builds the sign-in callback from (callbackUrl in
// @convex-dev/auth server/oauth/convexAuth.js), so the connect callback sits
// under the same registered URL. The last fallback is for a runtime with neither set.
const siteUrl = () => process.env.CUSTOM_AUTH_SITE_URL ?? process.env.CONVEX_SITE_URL ?? "https://convex.codecast.sh";
const webUrl = () => process.env.SITE_URL || "https://codecast.sh";
export const githubConnectRedirectUri = () => `${siteUrl()}${GITHUB_CONNECT_CALLBACK_PATH}`;

/**
 * Revokes one token GitHub just issued (DELETE /applications/{client_id}/token, basic auth with the OAuth
 * client), best effort: the refusal that called this already stands, and a failure here is no reason to say
 * more. The token is never logged.
 */
export async function revokeGithubToken(token: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const env = githubEnv();
  if (!env) return;
  try {
    await fetchImpl(`https://api.github.com/applications/${encodeURIComponent(env.clientId)}/token`, {
      method: "DELETE",
      headers: {
        Authorization: `Basic ${btoa(`${env.clientId}:${env.clientSecret}`)}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "codecast",
      },
      body: JSON.stringify({ access_token: token }),
    });
  } catch {
    /* best effort */
  }
}

/** The authorize URL for a signed-in user, or an error code: `not_configured`, `bad_return`. */
export async function githubConnectUrl(userId: string, returnTo?: string): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const env = githubEnv();
  if (!env) return { ok: false, error: "not_configured" };
  const back = returnTo === undefined ? undefined : githubReturnPath(returnTo);
  if (returnTo !== undefined && !back) return { ok: false, error: "bad_return" };
  const state = await signStateWith(env.clientSecret, { user_id: userId, ts: Date.now(), ...(back ? { return_to: back } : {}) });
  const params = new URLSearchParams({
    client_id: env.clientId,
    redirect_uri: githubConnectRedirectUri(),
    scope: GITHUB_CONNECT_SCOPES.join(" "),
    state,
  });
  return { ok: true, url: `https://github.com/login/oauth/authorize?${params.toString()}` };
}

/** Exported for the test: the callback GitHub redirects to. */
export const githubConnectCallbackHandler = async (ctx: any, request: Request): Promise<Response> => {
  const env = githubEnv();
  if (!env) return new Response("GitHub OAuth not configured", { status: 503 });
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const st = state ? await verifyStateWith(env.clientSecret, state, STATE_MAX_AGE_MS) : null;
  const landing = `${webUrl()}${githubReturnPath(st?.return_to) ?? GITHUB_RETURN_PATHS[0]}`;
  // Reasons are stable codes; the page that lands describes them (web/components/settings/GithubAccess.tsx).
  const failed = (reason: string) => Response.redirect(`${landing}?github=failed&reason=${encodeURIComponent(reason)}`, 302);

  if (url.searchParams.get("error")) return failed("denied");
  // A missing, forged or stale state names no one to send back: nothing stored.
  if (!st || typeof st.user_id !== "string" || !code) return new Response("bad_state", { status: 400 });

  let token: string | undefined;
  let scopes: string[] = [];
  try {
    const resp = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ client_id: env.clientId, client_secret: env.clientSecret, code, redirect_uri: githubConnectRedirectUri() }),
    });
    const body: any = await resp.json();
    token = typeof body?.access_token === "string" ? body.access_token : undefined;
    scopes = parseGithubScopes(body?.scope);
  } catch {
    return failed("github_exchange_failed");
  }
  if (!token) return failed("github_exchange_failed");

  // From here a token exists at GitHub. Whatever stops it reaching a row, it must not stay live there.
  const issued: string = token;
  const refuse = async (reason: string) => {
    await revokeGithubToken(issued);
    return failed(reason);
  };

  let githubId: string | undefined;
  try {
    const resp = await fetch("https://api.github.com/user", {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "codecast" },
    });
    const profile: any = await resp.json();
    githubId = profile?.id != null ? String(profile.id) : undefined;
  } catch {
    /* handled below */
  }
  if (!githubId) return refuse("github_exchange_failed");

  let stored: { ok: boolean; error?: string };
  try {
    stored = await ctx.runMutation(internal.githubApi.storeGithubGrant, {
      user_id: st.user_id,
      github_id: githubId,
      token: await sealToken(ctx, token, githubUserPlace(githubId)),
      scopes,
    });
  } catch {
    return refuse("github_exchange_failed");
  }
  return stored.ok ? Response.redirect(`${landing}?github=connected`, 302) : refuse(stored.error ?? "github_exchange_failed");
};

export const githubConnectCallback = httpAction(githubConnectCallbackHandler);
