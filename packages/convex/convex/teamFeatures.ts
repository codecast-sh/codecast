// Per-team opt-in features (chat, calls, org): the admin toggles. The catalog
// and the "absent = off" rule live in @codecast/shared/contracts/teamFeatures;
// the gate machinery (resolver, guard, offMessage, the per-user snippet
// availability the daemon heartbeat carries) is lib/teamFeatureGuard, a leaf
// re-exported here so existing importers keep one path.
import { v } from "convex/values";
import { mutation, internalMutation } from "./functions";
import { internal } from "./_generated/api";
import { getAuthUserId } from "@convex-dev/auth/server";
import { TEAM_FEATURE_KEYS, TEAM_FEATURES, teamFeatureEnabled, type TeamFeatures } from "@codecast/shared/contracts";
import { isStaff } from "./lib/staff";
import type { Id } from "./_generated/dataModel";
import { applyFeatureChange } from "@platform/flags";
import { TEAM_FEATURE_CATALOG } from "./lib/teamFeatureGuard";
import { changesFlagChanged } from "./lib/changesDirty";

export {
  TEAM_FEATURE_CATALOG,
  teamHasFeature,
  workspaceHasFeature,
  teamFeatureOffMessage,
  requireTeamFeature,
  requireWorkspaceFeature,
  gatedSnippetAvailability,
  userTeams,
} from "./lib/teamFeatureGuard";

const teamFeatureKeyValidator = v.union(
  ...(TEAM_FEATURE_KEYS.map((k) => v.literal(k)) as [any, ...any[]]),
);

/** What a feature change does beyond the flag. Calls going off takes every
 *  room of the team away from its people at once: the live room list drops
 *  them (and the REC mark with them), and every Stop is refused by the
 *  feature gate. So a room being filmed stops here, said in the room's
 *  thread, rather than filming people who can no longer see it or end it. */
async function afterFeatureChange(ctx: any, teamId: Id<"teams">, before: TeamFeatures | undefined, after: TeamFeatures) {
  if (!teamFeatureEnabled({ features: before }, "org") && teamFeatureEnabled({ features: after }, "org")) {
    await ctx.db.patch(teamId, { org_enabled_at: Date.now() });
  }
  await changesFlagChanged(ctx, teamId, before, after);
  // Priorities turned on: the team's first passes start now, not at the next sweep.
  if (!teamFeatureEnabled({ features: before }, "priorities") && teamFeatureEnabled({ features: after }, "priorities")) {
    await ctx.scheduler.runAfter(0, (internal as any).priorityPassSweep.sweepTeam, { team_id: teamId });
  }
  if (teamFeatureEnabled({ features: before }, "calls") && !teamFeatureEnabled({ features: after }, "calls")) {
    await ctx.runMutation(internal.callRecordings.stopTeamRecordingsNow, { team_id: teamId, reason: "calls_off" });
  }
}


/** Admin-only: turn one team feature on or off. Turning on a feature still in
 *  development (it spends codecast's vendor accounts) is staff-only; a team
 *  that already has one on keeps it and any admin can turn it off. */
export const setTeamFeature = mutation({
  args: {
    team_id: v.id("teams"),
    feature: teamFeatureKeyValidator,
    enabled: v.boolean(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    const membership = await ctx.db
      .query("team_memberships")
      .withIndex("by_user_team", (q) => q.eq("user_id", userId).eq("team_id", args.team_id))
      .unique();
    const team = await ctx.db.get(args.team_id);
    const turningOn = args.enabled && !teamFeatureEnabled(team, args.feature);
    if (turningOn && TEAM_FEATURES.find((f) => f.key === args.feature)?.inDevelopment && !isStaff(await ctx.db.get(userId))) {
      throw new Error("This feature is still in development; codecast turns it on for a team");
    }
    const features = applyFeatureChange(TEAM_FEATURE_CATALOG, {
      isAdmin: membership?.role === "admin",
      current: team?.features,
      scopeExists: !!team,
      key: args.feature,
      enabled: args.enabled,
    });
    await ctx.db.patch(args.team_id, { features });
    await afterFeatureChange(ctx, args.team_id, team?.features, features);
    return { features };
  },
});

/** Operator-only (run.sh): the same change as setTeamFeature without a
 *  member's login, for turning a feature on or off for a team from the shell.
 *  Usage: packages/convex/run.sh teamFeatures:setTeamFeatureInternal
 *  '{"team_id":"<id>","feature":"org","enabled":true}' */
export const setTeamFeatureInternal = internalMutation({
  args: {
    team_id: v.id("teams"),
    feature: teamFeatureKeyValidator,
    enabled: v.boolean(),
  },
  handler: async (ctx, args) => {
    const team = await ctx.db.get(args.team_id);
    const features = applyFeatureChange(TEAM_FEATURE_CATALOG, {
      isAdmin: true,
      current: team?.features,
      scopeExists: !!team,
      key: args.feature,
      enabled: args.enabled,
    });
    await ctx.db.patch(args.team_id, { features });
    await afterFeatureChange(ctx, args.team_id, team?.features, features);
    return { team: team?.name ?? null, features };
  },
});
