import { getAuthSessionId, getAuthUserId } from "@convex-dev/auth/server";
import { v } from "convex/values";
import { hostBrowserPosition, type HostBrowserPosition } from "@codecast/shared/contracts/hostBrowser";
import type { Id } from "./_generated/dataModel";
import { mutation, query } from "./functions";
import { ownDevice } from "./lib/startQueue";
import { getAuthenticatedUserId } from "./permissions";
import { isTeamAdmin } from "./privacy";

// Whether agents may use a cloud machine's own Chrome (devices.host_browser),
// and the list of times they did. A person sets it in Settings > Devices; the
// CLI on the machine reads it and reports each opening.

const ONLY_A_PERSON = "Only a person signed in to codecast sets this: Settings, Devices";
const OPENINGS_KEPT_MS = 90 * 24 * 60 * 60 * 1000;
const PRUNED_PER_OPENING = 50;

/** The signed-in person, or an error: an api token, and a session a tool made for itself (lib/toolSessions.ts), are not one. */
async function requirePerson(ctx: any): Promise<Id<"users">> {
  const userId = await getAuthUserId(ctx);
  const sessionId = userId && (await getAuthSessionId(ctx));
  const session = sessionId && (await ctx.db.get(sessionId));
  if (!session || session.userId !== userId || session.made_by) throw new Error(ONLY_A_PERSON);
  return userId;
}

/** The store's setHostBrowser side effect. `ownerUserId` names an agent box's bot account, which an admin of its team sets for. */
export async function performSetHostBrowser(ctx: any, deviceId: string, position: HostBrowserPosition, ownerUserId?: Id<"users">) {
  const userId = await requirePerson(ctx);
  const ownerId = ownerUserId ?? userId;
  if (ownerId !== userId) {
    const owner = await ctx.db.get(ownerId);
    if (!owner?.is_bot || !owner.team_id || !(await isTeamAdmin(ctx, userId, owner.team_id))) {
      throw new Error("Only an admin of the bot's team can set this for an agent box");
    }
  }
  const device = await ownDevice(ctx, ownerId, deviceId);
  if (!device) throw new Error("Unknown device");
  const next = hostBrowserPosition(position);
  if (next !== position) throw new Error("Unknown position");
  await ctx.db.patch(device._id, { host_browser: next === "off" ? undefined : next });
}

/** What agents on this machine may open. Anything but a stored yes is off. */
export const position = query({
  args: { api_token: v.optional(v.string()), device_id: v.string() },
  handler: async (ctx, args): Promise<HostBrowserPosition> => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    const device = userId && (await ownDevice(ctx, userId, args.device_id));
    return hostBrowserPosition(device ? device.host_browser : undefined);
  },
});

/** One line for a page opened in the machine's own Chrome: the machine, the time and the position then, never the address. Off writes nothing. */
export const recordOpening = mutation({
  args: { api_token: v.optional(v.string()), device_id: v.string() },
  handler: async (ctx, args): Promise<HostBrowserPosition> => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    const device = userId && (await ownDevice(ctx, userId, args.device_id));
    const position = hostBrowserPosition(device ? device.host_browser : undefined);
    if (!userId || position === "off") return "off";
    const now = Date.now();
    await ctx.db.insert("host_browser_openings", { user_id: userId, device_id: args.device_id, at: now, position });
    const old = await ctx.db
      .query("host_browser_openings")
      .withIndex("by_device_at", (q) => q.eq("user_id", userId).eq("device_id", args.device_id).lt("at", now - OPENINGS_KEPT_MS))
      .take(PRUNED_PER_OPENING);
    for (const row of old) await ctx.db.delete(row._id);
    return position;
  },
});
