// The checkout roots a person's devices report, read without loading devices.ts.
import type { Id } from "../_generated/dataModel";
import { resolveSessionLaunchDevice } from "../sessionLaunch";

/**
 * Every project folder any of the person's machines reports, online or not,
 * cloud hosts included: the new-session picker lists one set of projects for
 * the person across all their machines and routes each pick to a machine that
 * holds it. Roots are stored state, so a sleeping machine's folders count.
 */
export async function getAllDeviceRoots(
  ctx: { db: any },
  userId: Id<"users">,
): Promise<string[]> {
  const devices = await ctx.db
    .query("devices")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
    .collect();
  const roots = new Set<string>();
  for (const d of devices) for (const r of d.local_project_roots ?? []) roots.add(r);
  return Array.from(roots);
}

/**
 * One device's `local_project_roots`, or null if the user has no such device.
 *
 * Deliberately ignores `last_seen`: roots are stored state, and a session
 * targeted at a sleeping machine still routes (rung 6) or falls back to a live
 * one, so an offline machine's directories stay pickable.
 */
export async function getDeviceLocalRoots(
  ctx: { db: any },
  userId: Id<"users">,
  deviceId: string,
): Promise<string[] | null> {
  const device = await resolveSessionLaunchDevice(ctx, userId, deviceId);
  if (!device) return null;
  return device.local_project_roots ?? [];
}
