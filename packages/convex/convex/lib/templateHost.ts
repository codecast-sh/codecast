// Where a role hired from a template runs from, read for the session moves
// that must keep it there (lib/sessionMigrationPlan templateHostRefusal).
import { templateHostRefusal, type TemplateHost } from "./sessionMigrationPlan";

/** The checkout a role hired from a template runs from, when this session is that role's standing session. */
export async function templateHostOf(ctx: { db: any }, c: { standing_role_id?: any } | null | undefined): Promise<TemplateHost | null> {
  if (!c?.standing_role_id) return null;
  const rows: any[] = await ctx.db.query("org_template_instances").withIndex("by_role", (q: any) => q.eq("role_id", c.standing_role_id)).collect();
  const row = rows.find((r) => r.phase !== "retired" && r.host);
  return row ? { machine: row.host.machine, dir: row.host.dir, ...(row.host.device_id ? { device_id: row.host.device_id } : {}) } : null;
}

type PinnedRow = { standing_role_id?: any; user_id?: any } | null | undefined;

/** The planner's rule for one session, read once and asked of any number of devices: why it may not move there, or null. */
export async function templateMoveRefusals(ctx: { db: any }, conv: PinnedRow): Promise<(targetDeviceId: string) => string | null> {
  const host = await templateHostOf(ctx, conv);
  if (!host) return () => null;
  // The home is one of the session owner's machines; a team machine is never it unless the instance names its id.
  const devices: any[] = conv?.user_id ? await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", conv.user_id)).collect() : [];
  return (targetDeviceId) => templateHostRefusal(host, targetDeviceId, devices);
}

/** Why this session may not move to that device, or null: the single-session moves' form of the planner's rule. */
export async function templateMoveRefusal(ctx: { db: any }, conv: PinnedRow, targetDeviceId: string): Promise<string | null> {
  return (await templateMoveRefusals(ctx, conv))(targetDeviceId);
}
