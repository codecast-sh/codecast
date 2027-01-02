// Who may report on a deploy (deploys.report): the account that sends it. A report ends a deploy, stops its run and
// says what is live, so another member's token does not write one. Nothing here defines functions (convex/CLAUDE.md).
import type { Doc, Id } from "../_generated/dataModel";
import { ownDevice } from "./ownDevice";

/**
 * Whether `userId` reports on `d`: who asked for it, the account its command or its run is on, who publishes its target
 * or its line's profile, the owner of a machine it was sent to, or a team admin. A deploy that names none of these (a
 * row from before they were recorded) takes any reader's report, as it always did.
 */
export async function mayReportDeploy(ctx: { db: any }, userId: Id<"users">, d: Doc<"deploys">): Promise<boolean> {
  if (!d.team_id) return true;
  const membership = await ctx.db.query("team_memberships").withIndex("by_user_team", (q: any) => q.eq("user_id", userId).eq("team_id", d.team_id)).first();
  if (membership?.role === "admin") return true;
  const [command, run, project, targets] = await Promise.all([
    d.send_command ? ctx.db.get(d.send_command) : null,
    d.run_id ? ctx.db.get(d.run_id) : null,
    d.project_id ? ctx.db.get(d.project_id) : null,
    d.repository ? ctx.db.query("deploy_targets").withIndex("by_workspace_repository", (q: any) => q.eq("workspace", d.workspace).eq("repository", d.repository)).collect() : [],
  ]);
  const senders = [
    d.started_by?.user_id, command?.user_id, run?.user_id, project?.line_profile?.publisher_user_id,
    ...targets.filter((t: Doc<"deploy_targets">) => t.name === d.target).map((t: Doc<"deploy_targets">) => t.publisher_user_id),
  ].filter(Boolean).map(String);
  if (senders.includes(String(userId))) return true;
  const devices = [d.device_id, ...(d.moves ?? []).flatMap((m) => [m.from, m.to])].filter((id): id is string => !!id);
  for (const id of new Set(devices)) if (await ownDevice(ctx, userId, id)) return true;
  return !senders.length && !devices.length;
}
