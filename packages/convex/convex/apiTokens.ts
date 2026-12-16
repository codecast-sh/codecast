// API tokens: mint, hash, verify, revoke, and the device binding.
//
// The logic lives in @platform/auth/convex — it was extracted from this file.
// What stays here is codecast's: the change-tracking function builders, the
// analytics funnel events, and the two extra fields `cast login` needs back
// from a setup-token exchange.
//
// The export names below are the module's public surface. Convex resolves
// `api.apiTokens.*` and `internal.apiTokens.*` from them, and ~50 files import
// `hashToken` / `verifyApiToken` from here, so they must not move.
import { mutation, query, internalMutation, internalQuery } from "./functions";
import {
  makeApiTokenFunctions,
  type ApiTokenDefinitionParams,
  findTokenDoc,
  splitPresentedToken,
  verifyApiToken as verifyPlatformApiToken,
} from "@platform/auth/convex";
import type { RegisteredMutation, RegisteredQuery } from "convex/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

const CONVEX_URL = process.env.CONVEX_CLOUD_ORIGIN || process.env.CONVEX_CLOUD_URL || process.env.VITE_CONVEX_URL || "";

export { hashToken } from "@platform/auth/convex";

/**
 * Why a presented token was refused. The platform verifier answers only
 * null, and a daemon whose token stopped working once ran at ~10k refused
 * calls an hour with nothing in the logs saying whose it was or why.
 */
export type ApiTokenRejection = "not_found" | "expired" | "setup" | "device_mismatch";

/** The same rules, in the same order, as the platform `verifyApiToken`. Pure; exported for tests. */
export function classifyApiTokenRejection(
  tokenDoc: { expires_at?: number; name?: string; device_id?: string } | null,
  presentedDeviceId: string | undefined,
  now: number,
): ApiTokenRejection | null {
  if (!tokenDoc) return "not_found";
  if (tokenDoc.expires_at && tokenDoc.expires_at < now) return "expired";
  if (tokenDoc.name?.startsWith("setup-")) return "setup";
  if (tokenDoc.device_id && tokenDoc.device_id !== presentedDeviceId) return "device_mismatch";
  return null;
}

/**
 * Authenticate an api token. Every Convex function that takes `api_token`
 * reaches this one export, so a refusal is recorded here, once, as a single
 * log line naming the reason, the device the caller presented, and the token
 * row's owner and device when the row exists. Never the secret or its hash.
 * The success path costs nothing extra; a refusal costs one more index read.
 */
export async function verifyApiToken(
  ctx: any,
  token: string,
  updateLastUsed: boolean = false,
): Promise<{ userId: Id<"users">; tokenId: Id<"api_tokens"> } | null> {
  const auth = await verifyPlatformApiToken(ctx, token, updateLastUsed);
  if (!auth) await recordApiTokenRejection(ctx, token);
  return auth as { userId: Id<"users">; tokenId: Id<"api_tokens"> } | null;
}

async function recordApiTokenRejection(ctx: any, token: string): Promise<void> {
  try {
    const presentedDevice = splitPresentedToken(token).deviceId;
    const tokenDoc = await findTokenDoc(ctx, token);
    const reason = classifyApiTokenRejection(tokenDoc, presentedDevice, Date.now()) ?? "unknown";
    console.warn(
      `[auth] api token rejected ${JSON.stringify({
        reason,
        presented_device_id: presentedDevice ?? null,
        token_device_id: tokenDoc?.device_id ?? null,
        user_id: tokenDoc?.user_id ?? null,
        token_id: tokenDoc?._id ?? null,
        token_name: tokenDoc?.name ?? null,
      })}`,
    );
  } catch {
    // Diagnostics never change the answer: the caller still gets null.
  }
}

// NOTE: a public `createTokenForUser({ user_id, name })` mutation used to live
// here. It authenticated nobody and minted a working plaintext token for any
// supplied user_id — a one-call account takeover. It had zero callers (the CLI
// mints tokens through the authenticated relay in cliAuth.ts / createToken).
// Removed rather than internalized: nothing should ever mint a token for an
// arbitrary user without the caller proving they are that user.
//
// NOTE: a public `verifyToken({ token })` mutation used to live here. It took
// any token string and answered {userId, tokenId} when the token was valid.
// This backend has no global auth gate, so anyone able to reach the deployment
// could call it and learn whether a token was live and whose it was — a bearer
// credential oracle with no authenticated caller behind it. It had zero callers:
// every real path goes through `verifyApiToken`, which is deliberately a pure
// read. Removed rather than internalized, because `verifyApiToken` already
// serves every in-process caller and a wire-callable twin only re-opens this.
//
// `deviceBindingAllows` stays internal for the same reason: wire-callable, it
// would answer "is this token real, and which machine is it tied to?" for
// anyone who reaches the deployment. The binding itself is enforced inside
// `verifyApiToken`, from the device carried in `api_token`, so it holds on a
// direct Convex call as much as on an HTTP route.
// The wire contract, stated once. The factory builds these with the untyped
// builders it is handed, so without this annotation every export lands as
// `any`, `ApiFromModules` drops the whole module, and `api.apiTokens.*` stops
// existing. These are the same argument and return types the hand-written
// mutations had.
type ApiTokenFunctions = {
  createToken: RegisteredMutation<
    "public",
    { name: string; device_id?: string },
    Promise<{ token: string; userId: Id<"users"> }>
  >;
  createSetupToken: RegisteredMutation<
    "public",
    Record<string, never>,
    Promise<{ token: string; expiresAt: number }>
  >;
  listTokens: RegisteredQuery<
    "public",
    Record<string, never>,
    Promise<
      Array<{
        _id: Id<"api_tokens">;
        name: string;
        created_at: number;
        last_used_at: number;
        expires_at?: number;
      }>
    >
  >;
  revokeToken: RegisteredMutation<"public", { token_id: Id<"api_tokens"> }, Promise<void>>;
  renameToken: RegisteredMutation<
    "public",
    { token_id: Id<"api_tokens">; name: string },
    Promise<void>
  >;
  // A token for a remote host, bound to the host's device, minted by the
  // caller's own bearer (the laptop's token, presented with its device when
  // bound). Named "Host - <label> - <date>" so it is visible and revocable in
  // the token list.
  mintForDevice: RegisteredMutation<
    "public",
    { api_token: string; device_id: string; label: string },
    Promise<{ token: string }>
  >;
  exchangeSetupToken: RegisteredMutation<
    "internal",
    { setupToken: string; device_id?: string },
    Promise<{
      auth_token: string;
      user_id: Id<"users">;
      team_id: string | undefined;
      convex_url: string;
    } | null>
  >;
  deviceBindingAllows: RegisteredQuery<
    "internal",
    { api_token: string },
    Promise<boolean>
  >;
};

// Funnel: the callers of createToken are the /auth/cli authorize page (and
// managedDevices.completeEnrollment, the same page for a managed device), so a
// mint there IS a completed browser-based `cast auth`; a setup-token exchange
// is a completed `cast login <token>`.
export const apiTokenEvents: NonNullable<ApiTokenDefinitionParams["onEvent"]> = async (ctx, event) => {
  await ctx.scheduler.runAfter(0, internal.analytics.capture, {
    event: event.name,
    distinctId: event.userId,
    ...(event.name === "cli_authed" ? { properties: { method: event.method } } : {}),
  });
};

export const {
  createToken,
  createSetupToken,
  listTokens,
  revokeToken,
  renameToken,
  mintForDevice,
  exchangeSetupToken,
  deviceBindingAllows,
}: ApiTokenFunctions = makeApiTokenFunctions({
  mutation,
  query,
  internalMutation,
  internalQuery,
  onEvent: apiTokenEvents,
  // `cast login` needs the team and the deployment it just joined, alongside
  // the token it exchanged for.
  exchangeExtras: async (ctx, userId) => {
    const user = await ctx.db.get(userId);
    const userDoc = user as { team_id?: string } | null;
    return { team_id: userDoc?.team_id, convex_url: CONVEX_URL };
  },
});
