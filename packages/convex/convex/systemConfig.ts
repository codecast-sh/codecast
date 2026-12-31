import { query, mutation } from "./functions";
import { v } from "convex/values";
import { verifyApiToken } from "./apiTokens";
import { isStaff } from "./lib/staff";
import { effectiveMinCliVersion, getSystemConfig, highestFloor, JOB_QUEUE_CHECKS_KEY, OPTIONAL_WORK_KEY, VAULT_UNKNOWN_SESSION_KEY } from "./lib/systemConfigRead";
import { serverStamp } from "./lib/expoPushMessage";
import { normalizeRepository, parseOwnerRepo } from "@codecast/shared/contracts";

// The readers moved to lib/systemConfigRead so a module that only needs the
// floor (devices.ts) does not load this one, with its public functions and the
// staff and token checks they pull in. They stay importable from here.
export { effectiveMinCliVersion, getSystemConfig, highestFloor };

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

// Whether a Vault read naming a session the server does not know is refused (lib/systemConfigRead refusesUnknownSession).
export const setVaultUnknownSession = mutation({
  args: { rule: v.string(), api_token: v.string() },
  handler: async (ctx, args) => {
    const rule = args.rule.trim().replace(/\s+/g, " ");
    if (!/^(mark|refuse( (tr-\d+|[0-9a-f]{16}))*)$/.test(rule)) throw new Error('The rule is "mark", or "refuse" and the triggers (tr-N) and device ids it spares');
    return setSystemConfig(ctx, VAULT_UNKNOWN_SESSION_KEY, rule, args.api_token);
  },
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

/** Staff only: stops or starts the checks on the queue of scheduled jobs at once, with no deploy (JOB_QUEUE_CHECKS_KEY). */
export const setJobQueueChecks = mutation({
  args: { on: v.boolean(), api_token: v.string() },
  handler: async (ctx, args): Promise<{ on: boolean }> => {
    await setSystemConfig(ctx, JOB_QUEUE_CHECKS_KEY, args.on ? "on" : "off", args.api_token);
    return { on: args.on };
  },
});

/** Staff only: when session insights and fresh titles are left out, at once and with no deploy (OPTIONAL_WORK_KEY). */
export const setOptionalWorkSkip = mutation({
  args: { skip: v.union(v.literal("automatic"), v.literal("always"), v.literal("never")), api_token: v.string() },
  handler: async (ctx, args): Promise<{ skip: string }> => {
    await setSystemConfig(ctx, OPTIONAL_WORK_KEY, args.skip, args.api_token);
    return { skip: args.skip };
  },
});

/** Staff only: starts or stops recording changes, or Land refusing a head no review covers, at once and with no deploy (docs/architecture/changes.md CH15). */
export const setChangeSwitch = mutation({
  // `repositories`: record changes in these alone. Each press replaces the one before.
  args: { which: v.union(v.literal("minting"), v.literal("enforce")), on: v.boolean(), repositories: v.optional(v.array(v.string())), api_token: v.string() },
  handler: async (ctx, args): Promise<{ which: "minting" | "enforce"; on: boolean; repositories?: string[] }> => {
    const named = args.repositories?.map((r) => { const known = parseOwnerRepo(r); if (!known) throw new Error(`${r} is not a repository: name it owner/name`); return normalizeRepository(known); });
    if (named && !(args.on && args.which === "minting" && named.length)) throw new Error("Only recording changes can be turned on for some repositories");
    await setSystemConfig(ctx, `change_${args.which}`, named ? named.join(",") : args.on ? "on" : "off", args.api_token);
    return { which: args.which, on: args.on, ...(named ? { repositories: named } : {}) };
  },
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
