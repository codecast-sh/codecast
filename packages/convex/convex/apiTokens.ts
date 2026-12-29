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
  verifyApiToken as verifyPlatformApiToken,
} from "@platform/auth/convex";
import { v } from "convex/values";
import { recordApiTokenRejection } from "./lib/apiTokenRejection";
import type { RegisteredMutation, RegisteredQuery } from "convex/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";

const CONVEX_URL = process.env.CONVEX_CLOUD_ORIGIN || process.env.CONVEX_CLOUD_URL || process.env.VITE_CONVEX_URL || "";

export { hashToken } from "@platform/auth/convex";

/**
 * Authenticate an api token, recording a refusal (lib/apiTokenRejection.ts).
 * Functions that authenticate through requireUserOrToken / getUserOrToken
 * record theirs in lib/auth.ts, so every refusal is logged once either way.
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

/**
 * Authenticate an API token and also return the `device_id` it is bound to (if
 * any). Callers acting on behalf of a specific device refuse when a bound token
 * names a different machine.
 */
export async function deviceTokenCaller(
  ctx: { db: any },
  apiToken?: string,
): Promise<{ userId: Id<"users">; boundDeviceId?: string } | null> {
  if (!apiToken) return null;
  const result = await verifyApiToken(ctx, apiToken);
  if (!result) return null;
  const row = await ctx.db.get(result.tokenId);
  return { userId: result.userId, boundDeviceId: row?.device_id ?? undefined };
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

/** The row stored under a hash. The index is not unique, so two rows under one hash are refused. */
async function rowByHash(ctx: { db: any }, tokenHash: string): Promise<Doc<"api_tokens"> | null> {
  // No error here quotes its input: an error lands in the server's log.
  if (!/^[0-9a-f]{64}$/.test(tokenHash)) throw new Error("Not a stored hash");
  const rows = await ctx.db
    .query("api_tokens")
    .withIndex("by_token_hash", (q: any) => q.eq("token_hash", tokenHash))
    .take(2);
  if (rows.length > 1) throw new Error("More than one row under this hash");
  return rows[0] ?? null;
}

type RowStatus = {
  exists: boolean;
  /** Not past its expiry, by the rule verifyApiToken applies. */
  valid: boolean;
  created_at: number | null;
  last_used_at: number | null;
  device_id: string | null;
};

/** How the row under a stored hash stands. Reads only, and names neither the row nor its owner. */
export const statusByHash = internalQuery({
  args: { token_hash: v.string() },
  handler: async (ctx, args): Promise<RowStatus> => {
    const row = await rowByHash(ctx, args.token_hash);
    return {
      exists: row !== null,
      valid: row !== null && !(row.expires_at && row.expires_at < Date.now()),
      created_at: row?.created_at ?? null,
      last_used_at: row?.last_used_at ?? null,
      device_id: row?.device_id ?? null,
    };
  },
});

/**
 * End the rows under one or two stored hashes. Without `confirm` it writes
 * nothing and says how many it would end. `left` is read back after the writes.
 */
export const endByHash = internalMutation({
  args: { token_hashes: v.array(v.string()), confirm: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<{ asked: number; found: number; ended: number; left: number }> => {
    const hashes = args.token_hashes;
    if (hashes.length < 1 || hashes.length > 2 || new Set(hashes).size !== hashes.length) {
      throw new Error("One or two different hashes");
    }
    const standing = async () => {
      const rows: Doc<"api_tokens">[] = [];
      for (const hash of hashes) {
        const row = await rowByHash(ctx, hash);
        if (row) rows.push(row);
      }
      return rows;
    };
    const found = await standing();
    if (args.confirm === true) for (const row of found) await ctx.db.delete(row._id);
    const left = (await standing()).length;
    return { asked: hashes.length, found: found.length, ended: found.length - left, left };
  },
});
