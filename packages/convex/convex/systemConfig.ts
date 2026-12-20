import { query, mutation } from "./functions";
import { v } from "convex/values";
import { verifyApiToken } from "./apiTokens";
import { isStaff } from "./lib/staff";
import { userTeams } from "./lib/teamFeatureGuard";
import { isBelowMinimum } from "@platform/flags";
import type { Id } from "./_generated/dataModel";
import { serverStamp } from "./lib/expoPushMessage";

// Admin-gated upsert of a single system_config row. Shared by every "minimum
// version" lever (CLI binary, desktop app) so the auth + upsert lives once.
async function setSystemConfig(
  ctx: any,
  key: string,
  value: string,
  apiToken: string,
): Promise<{ success: true; version: string }> {
  const result = await verifyApiToken(ctx, apiToken);
  if (!result) {
    throw new Error("Unauthorized");
  }

  const user = await ctx.db.get(result.userId);
  if (!user || !isStaff(user)) {
    throw new Error("Admin access required");
  }

  const existing = await ctx.db
    .query("system_config")
    .withIndex("by_key", (q: any) => q.eq("key", key))
    .unique();

  if (existing) {
    await ctx.db.patch(existing._id, {
      value,
      updated_at: Date.now(),
      updated_by: result.userId,
    });
  } else {
    await ctx.db.insert("system_config", {
      key,
      value,
      updated_at: Date.now(),
      updated_by: result.userId,
    });
  }

  return { success: true, version: value };
}

export async function getSystemConfig(ctx: any, key: string): Promise<string | null> {
  const config = await ctx.db
    .query("system_config")
    .withIndex("by_key", (q: any) => q.eq("key", key))
    .unique();
  return config?.value ?? null;
}

/** The highest of the given floors; null when none is set. */
export function highestFloor(floors: Array<string | null | undefined>): string | null {
  return floors.reduce<string | null>((top, f) => (f && (!top || isBelowMinimum(top, f)) ? f : top), null);
}

/**
 * The CLI floor a user's machines are held to: the global min_cli_version
 * raised by the floor of every team they belong to. A team floor never lowers
 * the global one. Null when nothing is set.
 */
export async function effectiveMinCliVersion(ctx: any, userId: Id<"users"> | null | undefined): Promise<string | null> {
  const global = await getSystemConfig(ctx, "min_cli_version");
  if (!userId) return global;
  const teams = await userTeams(ctx, userId);
  return highestFloor([global, ...teams.map((t) => t?.min_cli_version)]);
}

// A daemon that sends its token gets its owner's floor (team floors included);
// one that predates that sends no args and gets the global floor.
export const getMinCliVersion = query({
  args: { api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const auth = args.api_token ? await verifyApiToken(ctx, args.api_token) : null;
    return effectiveMinCliVersion(ctx, auth?.userId);
  },
});

export const setMinCliVersion = mutation({
  args: {
    version: v.string(),
    api_token: v.string(),
  },
  handler: async (ctx, args) =>
    setSystemConfig(ctx, "min_cli_version", args.version, args.api_token),
});

// Minimum desktop (Electron) app version. When a client's installed app is
// below this, the daemon applies the published update EVEN WHILE THE APP IS
// RUNNING (quit + swap + relaunch) instead of deferring — the only way an
// always-open client ever converges. release.sh sets this on each desktop
// release, mirroring how deploy.sh force-updates the CLI.
export const getMinDesktopVersion = query({
  args: {},
  handler: async (ctx) => getSystemConfig(ctx, "min_desktop_version"),
});

export const setMinDesktopVersion = mutation({
  args: {
    version: v.string(),
    api_token: v.string(),
  },
  handler: async (ctx, args) =>
    setSystemConfig(ctx, "min_desktop_version", args.version, args.api_token),
});

// The API level this deployment serves. The phone app compares it against the
// level it needs, so a client newer than its server can say "this server needs
// an update" instead of breaking screens. Bump it when a change ships functions
// or behavior the app depends on and a server without them would break the
// app; additive changes the app already degrades around don't need a bump.
export const SERVER_API_LEVEL = 1;

// `serverStamp` is the identity this deployment puts on every phone push and
// call (lib/expoPushMessage serverStamp, the same function). A phone signed in
// to several servers stores it when the server is added and matches pushes and
// calls on it, not on the address that was typed, which can be a proxy or an
// alias. Null when the deployment does not know its own address.
export type ServerInfo = { apiLevel: number; webOrigin: string | null; serverStamp: string | null };

/** The web origin from a SITE_URL value: trailing slashes stripped, null when unset or blank. */
export function normalizeWebOrigin(siteUrl: string | undefined | null): string | null {
  const trimmed = (siteUrl ?? "").trim().replace(/\/+$/, "");
  return trimmed || null;
}

// Public and unauthenticated: an app asks it before signing in to learn which
// API level this server speaks, where its web app lives and what it stamps on
// its pushes. It reads only the deployment's environment, never a user or a row.
export const getServerInfo = query({
  args: {},
  handler: async (): Promise<ServerInfo> => ({
    apiLevel: SERVER_API_LEVEL,
    webOrigin: normalizeWebOrigin(process.env.SITE_URL),
    serverStamp: serverStamp(),
  }),
});
