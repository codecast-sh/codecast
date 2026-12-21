import type { Doc, Id } from "../_generated/dataModel";
import { PAUSE_AUTHORITY_ID, PAUSE_AUTHORITY_KIND } from "@codecast/shared/contracts/deployPause";

/** A role's pause grant, when it holds one that has not expired. */
export function holdsPauseAuthority(role: Doc<"org_roles"> | null | undefined, now: number): boolean {
  return !!role && role.status === "active" && (role.authority ?? []).some((a) => a.id === PAUSE_AUTHORITY_ID && a.kind === PAUSE_AUTHORITY_KIND && (a.expires_at === undefined || a.expires_at > now));
}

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
