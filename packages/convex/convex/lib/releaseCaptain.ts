import type { Doc, Id } from "../_generated/dataModel";
import { holdsPauseAuthority } from "@codecast/shared/contracts/deployPause";

/**
 * The team's Release Captain: an active role holding the pause authority, `@release` first. The one rule for who it
 * is: rollback tasks and pause reminders go to it, and an approval card with no session of its own is asked from its seat.
 */
export async function releaseCaptainOf(ctx: { db: any }, teamId: Id<"teams">): Promise<Doc<"org_roles"> | null> {
  const now = Date.now();
  const roles: Doc<"org_roles">[] = (await ctx.db.query("org_roles").withIndex("by_team", (q: any) => q.eq("team_id", teamId)).take(200))
    .filter((r: Doc<"org_roles">) => holdsPauseAuthority(r, now));
  return roles.find((r) => r.handle === "release") ?? roles[0] ?? null;
}
