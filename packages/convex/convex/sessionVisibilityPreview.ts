// Who a new session in a folder would reach, before it exists: the composer's
// Personal / Team switch names the team and offers Team only where that team
// has Team sessions on; its Hidden / Summary / Full picker starts on what the
// team would see by default (`visibility`): Hidden where the folder rule keeps
// it private, else the member's own level for the team, the level a shared
// session without one of its own reads at. The same resolves createSession
// runs (resolveTeamForPath for the default, buildCreationShare for a pick),
// read-only.
//
// A session has no remote until its machine reports the checkout, so a share
// written on another clone of the folder's repository is read through the
// sessions already recorded in the folder (lib/checkoutRepository.ts
// newSessionRepository). That is a guess, and it is used two ways only: the
// menu opens on where the session settles once its machine reports the
// remote (the create itself resolves by path and starts private, and the
// report shares it: buildPathRestampUpdate), and a pick made in the menu goes
// to the team the menu named (privacy.ts buildCreationShare). Nothing is
// shared on it without a pick.
import { v } from "convex/values";
import { query } from "./functions";
import { getAuthenticatedUserId } from "./pendingMessages";
import { buildShareUpdate, matchDirectoryMapping, resolveTeamForPath, type DirectoryMapping } from "./privacy";
import { startWorkspace } from "./dispatchHelpers";
import { newSessionRepository } from "./lib/checkoutRepository";
import { canUseTeamSessions } from "./lib/teamFeatureGuard";
import { currentMembershipVisibility, type TeamVisibilityLevel } from "./teamVisibility";

export const creationTeam = query({
  // `priority`: a milestone's Start, which routes a session in an unmapped folder to the priority's team (dispatch createSession).
  args: { path: v.optional(v.string()), api_token: v.optional(v.string()), priority: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ team_id: string; team_name: string; team_sessions: boolean; visibility: "private" | TeamVisibilityLevel } | null> => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return null;
    const mappings = await ctx.db
      .query("directory_team_mappings")
      .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
      .collect();
    const path = args.path || undefined;
    // A Start in a folder no rule names goes where its priority is: that team, or no team for the person's own.
    const startIn = args.priority && !matchDirectoryMapping(mappings as DirectoryMapping[], path) ? await startWorkspace(ctx as any, userId, args.priority) : null;
    if (startIn && !startIn.team) return null;
    // A Start its priority routes is shown as its create resolves it, by path: its link to the priority is decided
    // then, and a pick lands on the priority's team. A priority that routes nothing (unknown, merged) changes nothing.
    const repository = startIn ? undefined : await newSessionRepository(ctx, userId, mappings as DirectoryMapping[], path);
    let { teamId, isPrivate } = resolveTeamForPath(mappings as DirectoryMapping[], path, undefined, undefined, repository);
    if (startIn?.team) teamId = startIn.team;
    const share = await buildShareUpdate(ctx as any, { team_id: teamId, git_root: path }, userId);
    if (!share.team_id) return null;
    const team = await ctx.db.get(share.team_id);
    if (!team) return null;
    return {
      team_id: String(team._id),
      team_name: team.name,
      team_sessions: await canUseTeamSessions(ctx as any, team._id),
      // A sharing folder rule names this same team (buildShareUpdate keeps it).
      visibility: isPrivate ? "private" : currentMembershipVisibility(await ctx.db
        .query("team_memberships")
        .withIndex("by_user_team", (q: any) => q.eq("user_id", userId).eq("team_id", team._id))
        .first()),
    };
  },
});
