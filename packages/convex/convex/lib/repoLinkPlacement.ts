// Placing a new session by its owner's repo link (session-projects.md SP7). A leaf of its own so the entries that place
// (conversations.ts, dispatch) load only this and lib/access, never the move's scan (entryClosure.test.ts budgets).
import type { Id } from "../_generated/dataModel";
import { LINK_MARK_NEW, repoLinkTargetOf, type RepoLinkSession, type RepoLinkTarget } from "@codecast/shared/contracts/projectRepoLink";
import { canAccessProject } from "./access";

type Db = { db: any };

/** A session is new, for a link, for this long after it starts. */
export const NEW_SESSION_MS = 60 * 60 * 1000;

/** Whether a stored session has nothing that names its project: no pick or move (or a person's own "no project"), no task or
 *  plan, no parent. */
export const unplaced = (c: any): boolean =>
  !c.project_id && c.project_via_link !== "none" && !c.active_task_id && !c.active_plan_id && !c.parent_conversation_id && !c.spawned_by_conversation_id && !c.is_subagent;

/** Whether a project takes sessions a link sends it: a finished (done) project takes none, whether the link places a new session
 *  or the one-time move takes an old one. */
export const takesLinkedSessions = (project: any): boolean => project.status !== "done";

/** The person's link row for a target, or null. */
export async function linkFor(ctx: Db, userId: Id<"users">, t: RepoLinkTarget): Promise<any | null> {
  return t.kind === "repo"
    ? await ctx.db.query("project_repo_links").withIndex("by_user_repo", (q: any) => q.eq("user_id", userId).eq("repo_key", t.repo_key)).first()
    : await ctx.db.query("project_repo_links").withIndex("by_user_folder", (q: any) => q.eq("user_id", userId).eq("device_id", t.device_id).eq("folder_path", t.path)).first();
}

/** The readable project the person's link names for a session, or null. A finished (done) project places nothing new. */
export async function linkedProjectFor(ctx: Db, userId: Id<"users">, session: RepoLinkSession): Promise<Id<"projects"> | null> {
  const target = repoLinkTargetOf(session);
  const row = target ? await linkFor(ctx, userId, target) : null;
  const project = row ? await ctx.db.get(row.project_id) : null;
  return project && takesLinkedSessions(project) && (await canAccessProject(ctx as any, userId, project)) ? project._id : null;
}

/** The fields that place a new session by its link, or `{}`. `conv` is the row as it stands (or is about to be born).
 *  Only a session that started within NEW_SESSION_MS is placed, so learning a remote late never moves an old one. */
export async function placement(ctx: Db, userId: Id<"users">, conv: any, session: RepoLinkSession, now = Date.now()): Promise<{ project_id?: Id<"projects">; project_via_link?: string }> {
  if (!unplaced(conv) || (conv.started_at ?? now) < now - NEW_SESSION_MS) return {};
  const project = await linkedProjectFor(ctx, userId, session);
  return project ? { project_id: project, project_via_link: LINK_MARK_NEW } : {};
}
