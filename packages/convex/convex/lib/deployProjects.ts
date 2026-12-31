// Who and what a deploy request names: the project a line profile points at,
// read through the caller's access, and the person asking. Split out of deploys.ts.

import { personNameFor } from "./personNaming";
import type { Doc, Id } from "../_generated/dataModel";
import { canAccessProject } from "./access";
import { resolveWorkspaceProject } from "./projectRef";

/** A project by name in any of the caller's workspaces, when a profile names no team; two matches ask for the team. */
async function projectByNameAnywhere(ctx: any, userId: Id<"users">, name: string): Promise<Doc<"projects"> | null> {
  const memberships = await ctx.db.query("team_memberships").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).take(50);
  const keys = [`user:${userId}`, ...memberships.map((m: any) => `team:${m.team_id}`)];
  const found: Doc<"projects">[] = [];
  for (const k of keys) {
    // A workspace without the project answers by throwing; only a match counts.
    const p = await resolveWorkspaceProject(ctx, k, name).catch(() => null);
    if (p) found.push(p);
  }
  if (found.length > 1) throw new Error(`More than one of your workspaces has a project named ${name}; set [line] team in .codecast/line.toml`);
  return found[0] ?? null;
}

/** A project by id, short id, or (with the profile's team) its name. */
export async function readableProjectFor(ctx: any, userId: Id<"users">, projectRef: string, teamId?: Id<"teams">): Promise<Doc<"projects">> {
  const id = ctx.db.normalizeId("projects", projectRef);
  const project = id
    ? await ctx.db.get(id)
    : (await ctx.db.query("projects").withIndex("by_short_id", (q: any) => q.eq("short_id", projectRef)).first())
      ?? (teamId ? await resolveWorkspaceProject(ctx, `team:${teamId}`, projectRef) : await projectByNameAnywhere(ctx, userId, projectRef));
  if (!project || !(await canAccessProject(ctx, userId, project))) throw new Error(`No project ${projectRef} you can read`);
  return project;
}

/** The asker's display name on a deploy request. */
export async function personName(ctx: any, userId: Id<"users">): Promise<string> {
  const u = await ctx.db.get(userId);
  return u ? personNameFor(u, null) : "someone";
}

/** The project and every project in its workspace whose line profile publishes from the same checkout. */
export async function projectsSharingRoot(ctx: any, project: Doc<"projects">, workspace: string): Promise<Set<string>> {
  const out = new Set([String(project._id)]);
  const root = (project as any).line_profile?.root;
  if (!root) return out;
  const rows = await ctx.db.query("projects").withIndex("by_workspace", (q: any) => q.eq("workspace", workspace)).take(500);
  for (const p of rows) if (p.line_profile?.root === root) out.add(String(p._id));
  return out;
}
