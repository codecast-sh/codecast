/**
 * The per-team feature rule, out of a teams list. A leaf (no store, no React)
 * so the store's own slices can ask it; lib/teamFeatures builds the hooks on
 * top of it.
 */
import { featureVendorBlock, TEAM_FEATURES, workspaceFeatureEnabled, type TeamFeatureKey } from "@codecast/shared/contracts";
import { defineFeatures, holderHasFeature } from "@platform/flags";

/** codecast's catalog as a @platform/flags catalog. Shared with the off-feature
 *  landing (TeamFeatureOff), so the toggle, the gate and the copy agree. */
export const TEAM_FEATURE_CATALOG = defineFeatures(TEAM_FEATURES);

/** Is `key` on for the team with id `teamId`, out of the store's teams list?
 *  A regulated team's feature whose vendor has no BAA yet is off however it
 *  is set (featureVendorBlock); the server refuses it the same way. */
export function teamHasFeature(teams: any[], teamId: string | null | undefined, key: TeamFeatureKey): boolean {
  if (!teamId) return false;
  const team = (teams || []).find((t: any) => String(t._id) === String(teamId));
  return holderHasFeature(TEAM_FEATURE_CATALOG, team, key) && !featureVendorBlock(team, key);
}

/** Is `key` on in a workspace, the vendor rule included: a team reads its own
 *  flag (teamHasFeature); the personal workspace borrows a `personal` feature
 *  from any team that has it on (workspaceFeatureEnabled). */
export function workspaceHasFeatureIn(teams: any[], activeTeamId: string | null | undefined, key: TeamFeatureKey): boolean {
  if (activeTeamId) return teamHasFeature(teams, activeTeamId, key);
  return workspaceFeatureEnabled((teams || []).filter((t: any) => teamHasFeature(teams, t?._id, key)), null, key);
}

/** Is `key` on in the workspace a key names (`team:<id>` or `user:<id>`)? None
 *  known: off. The server's twin is workspaceKeyHasFeature. */
export function workspaceKeyHasFeatureIn(teams: any[], workspace: string | null | undefined, key: TeamFeatureKey): boolean {
  if (workspace?.startsWith("team:")) return workspaceHasFeatureIn(teams, workspace.slice(5), key);
  return !!workspace?.startsWith("user:") && workspaceHasFeatureIn(teams, null, key);
}

/** Is `key` on in ANY workspace the viewer holds, the vendor rule included: for
 *  a surface that lists every workspace at once (/priorities, its nav rows and
 *  its feeder) or a setting that covers them all, which has something to show
 *  while any of them has the feature on. */
export function anyWorkspaceFeature(teams: any[] | null | undefined, key: TeamFeatureKey): boolean {
  return (teams ?? []).some((t: any) => teamHasFeature(teams!, t?._id, key));
}
