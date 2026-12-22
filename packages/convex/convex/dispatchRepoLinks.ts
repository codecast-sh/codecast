// A person's project-to-repo links behind dispatch (convex/dispatch.ts spreads
// these into SIDE_EFFECTS), and the placement of a new session by its link at
// createSession. No Convex functions here, so dispatch imports it without a cycle.
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { RepoLinkSession } from "@codecast/shared/contracts/projectRepoLink";
import { recordedRepoForFolder } from "./lib/checkoutRepository";
import { isServerId, type HandlerCtx } from "./dispatchHelpers";
import { placement } from "./lib/repoLinkPlacement";

type Target = { repo_key?: string; device_id?: string; folder_path?: string };
type Sides = Record<string, (ctx: HandlerCtx, userId: Id<"users">, args: any) => Promise<any>>;

export const REPO_LINK_SIDE_EFFECTS: Sides = {
  // "This project is this repo" (projects.setRepoLink): the store paints the row, this is the authoritative write.
  setProjectRepoLink: async (ctx, _userId, [projectId, target]: [string, Target]) => {
    if (!isServerId(projectId)) return undefined;
    return await (ctx as any).runMutation(api.projects.setRepoLink, { project_id: projectId, ...target });
  },
  removeProjectRepoLink: async (ctx, _userId, [projectId, target]: [string, Target]) => {
    if (!isServerId(projectId)) return undefined;
    return await (ctx as any).runMutation(api.projects.removeRepoLink, { project_id: projectId, ...target });
  },
  // The explicit one-time move of the repo's earlier sessions, its undo and the count behind its review: each only starts a run,
  // whose pages the scheduler drives (projects.repoLinkPage) and whose progress is the link row's.
  moveSessionsToProjectRepoLink: async (ctx, _userId, [projectId, target]: [string, Target]) =>
    isServerId(projectId) ? await (ctx as any).runMutation(api.projects.moveSessionsToRepoLink, { project_id: projectId, ...target }) : undefined,
  undoProjectRepoLinkMove: async (ctx, _userId, [projectId, target]: [string, Target]) =>
    isServerId(projectId) ? await (ctx as any).runMutation(api.projects.undoRepoLinkMove, { project_id: projectId, ...target }) : undefined,
  previewProjectRepoLinkMove: async (ctx, _userId, [projectId, target, nonce]: [string, Target, string]) =>
    isServerId(projectId) ? await (ctx as any).runMutation(api.projects.previewRepoLinkMove, { project_id: projectId, ...target, nonce }) : undefined,
};

/** The fields a link puts on a session being created, when its creator named no project and nothing else places it. Where the
 *  composer sent no remote, the repo the person's earlier sessions recorded for the folder stands in. A link is its owner's:
 *  a session that runs for someone else (a teammate's shared machine) belongs to its runner, and is never placed by the author's. */
export async function placeByLinkOnCreate(
  ctx: HandlerCtx,
  userId: Id<"users">,
  opts: { project: unknown; parent: unknown; task: unknown; plan: unknown; session: RepoLinkSession; folder: string | null | undefined; runner?: Id<"users"> },
) {
  if (opts.project || opts.parent || opts.task || opts.plan) return {};
  if (opts.runner && String(opts.runner) !== String(userId)) return {};
  // Most people hold no link: that costs one indexed read, never the earlier-sessions lookup below.
  if (!(await (ctx as any).db.query("project_repo_links").withIndex("by_user_repo", (q: any) => q.eq("user_id", userId)).first())) return {};
  const remote = opts.session.git_remote_url || (await recordedRepoForFolder(ctx as any, userId, opts.folder ?? null))?.git_remote_url;
  return await placement(ctx, userId, {}, { ...opts.session, git_remote_url: remote });
}
