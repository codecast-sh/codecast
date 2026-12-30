/**
 * The auth.json identity decoder, a leaf: codexAccounts.ts
 * re-exports it for the accounts commands, and remote/agentAuth.ts reads it
 * directly so the agent logins bundle (on the daemon's and session-move's
 * static graph) does not drag the codex usage cluster along. Its one local
 * import is the sign-in expiry rule, itself a leaf the web shares. It also
 * holds the identity of the login a CODEX_HOME carries (codexAuthIdentity).
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { signInExpired } from "@codecast/shared/contracts/cloudAgents";

/** Whether the login's access token has run out (a login with no expiry has not). */
export function codexAccessExpired(summary: Pick<CodexAuthSummary, "access_expires_at">, now = Date.now()): boolean {
  return signInExpired(summary.access_expires_at, now);
}

export interface CodexAuthSummary {
  email?: string;
  account_id?: string;
  plan?: string; // chatgpt_plan_type from the id_token ("pro", "plus", …)
  last_refresh?: number; // epoch ms of the last token rotation
  /** Real OAuth tokens present — an account worth snapshotting/probing.
   * API-key-only logins have no rotating grant and no per-account limits. */
  usable: boolean;
  /** Epoch ms the access token stops working (its `exp` claim). Codex
   * refreshes it on its own; a reader that never refreshes (the Codex Cloud
   * mirror) treats a past value as a signed-out machine. */
  access_expires_at?: number;
  /** Signed in with an API key (OPENAI_API_KEY), not a ChatGPT account: no tokens, no plan, no cloud tasks. */
  api_key?: true;
}

/** A JWT's claims, unverified: we only read our own machine's file for display metadata and expiry. */
export function jwtClaims(token: unknown): Record<string, any> | null {
  const payload = typeof token === "string" ? token.split(".")[1] : undefined;
  if (!payload) return null;
  try {
    const pad = payload + "=".repeat((4 - (payload.length % 4)) % 4);
    const claims = JSON.parse(Buffer.from(pad, "base64url").toString("utf-8"));
    return claims && typeof claims === "object" ? claims : null;
  } catch {
    return null; // malformed token: identity stays partial
  }
}

/** Whether Codex has no credential here at all: an API key, in auth.json or the environment, still runs it. */
export function codexCliSignedOut(raw: string | null, env: Record<string, string | undefined> = process.env): boolean {
  const auth = decodeCodexAuth(raw);
  return !auth.usable && !auth.api_key && !env.CODEX_API_KEY && !env.OPENAI_API_KEY;
}

/** Decode identity from an auth.json blob. The id_token is a JWT whose payload
 * carries the login email and ChatGPT plan; no verification needed — we only
 * ever read our own machine's file for display metadata. */
export function decodeCodexAuth(raw: string | null): CodexAuthSummary {
  if (!raw) return { usable: false };
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { usable: false };
  }
  const tokens = parsed?.tokens;
  const summary: CodexAuthSummary = {
    usable: !!(tokens && (tokens.refresh_token || tokens.access_token)),
  };
  if (!summary.usable && typeof parsed?.OPENAI_API_KEY === "string" && parsed.OPENAI_API_KEY) summary.api_key = true;
  if (typeof tokens?.account_id === "string" && tokens.account_id) {
    summary.account_id = tokens.account_id;
  }
  const lastRefresh = Date.parse(parsed?.last_refresh ?? "");
  if (Number.isFinite(lastRefresh)) summary.last_refresh = lastRefresh;
  const claims = jwtClaims(tokens?.id_token);
  if (typeof claims?.email === "string" && claims.email) summary.email = claims.email;
  const plan = claims?.["https://api.openai.com/auth"]?.chatgpt_plan_type;
  if (typeof plan === "string" && plan) summary.plan = plan;
  const exp = jwtClaims(tokens?.access_token)?.exp;
  if (typeof exp === "number" && Number.isFinite(exp)) summary.access_expires_at = exp * 1000;
  return summary;
}

/** The home the machine's own Codex runs in, which is the one place every "the machine's home" answer comes from
 *  (the daemon's own app-server, the login that decides which profile is active, usage, and a thread's rollout copies):
 *  CODECAST_CODEX_HOME (an override for Codecast and the server it starts), else the CODEX_HOME Codex itself honors,
 *  else ~/.codex. */
export function machineCodexHome(): string {
  return process.env.CODECAST_CODEX_HOME || process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
}

/** Codex caches the login identity when app-server starts. A later `codex
 * login` can replace auth.json while that process still holds the old account.
 * Only the identity matters here: ordinary token rotation for the same account
 * is handled by Codex itself. Undefined means an unreadable or partial file,
 * which is not evidence that the account changed. */
export function codexAuthIdentity(home = machineCodexHome()): string | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(home, "auth.json"), "utf-8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "signed-out" : undefined;
  }
  try {
    const auth = JSON.parse(raw);
    if (!auth || typeof auth !== "object") return undefined;
    const accountId = auth.tokens?.account_id;
    if (auth.auth_mode === "chatgpt" || (auth.auth_mode == null && typeof accountId === "string" && accountId)) {
      if (typeof accountId !== "string" || !accountId) return undefined;
      const email = decodeCodexAuth(raw).email;
      return `chatgpt:${accountId}${email ? ":" + email : ""}`;
    }
    return typeof auth.auth_mode === "string" ? auth.auth_mode : undefined;
  } catch {
    return undefined;
  }
}
