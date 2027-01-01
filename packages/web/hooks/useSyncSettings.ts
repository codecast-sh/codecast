import { useCallback } from "react";
import type { FunctionReturnType } from "convex/server";
import { api } from "@codecast/convex/convex/_generated/api";
import { isConvexId, useInboxStore } from "../store/inboxStore";
import { useIsSyncHost } from "./useSyncRole";
import { useSyncCollection } from "./useSyncCollection";
import { settingsDataKey, TEAM_SCOPED_SETTINGS } from "../lib/settingsData";

const queries = {
  directoryMappings: api.users.getDirectoryTeamMappings,
  syncProjects: api.users.getRecentProjectsWithGitInfo,
  accountProfiles: api.accountSwitch.listAccountProfiles,
  connections: api.appConnections.listConnections,
  // The person's Google connections with what each grant allows (the simple
  // lane's connections screen). Read on demand, not in the global set.
  googleConnections: api.googleOAuth.listConnections,
  // The person's mail and calendar connection through Whisk (the simple
  // lane's connections, home and /welcome). Read on demand, not in the global set.
  whiskConnection: api.whisk.connection,
  // The active team's own record (name, invite code) for the team settings row.
  team: api.teams.getTeam,
  githubInstallations: api.githubApp.listInstallations,
  // The same query with no team named answers with the caller's own installs.
  personalGithubInstallations: api.githubApp.listInstallations,
  agentBoxes: api.devices.listAgentBoxes,
  // The team's monthly model budget (learning-loop.md LL10), for its settings section. Read on demand.
  teamBudget: api.modelCalls.budgetForTeam,
  // Team settings > Managed devices: enrollment tokens and enrolled devices (admins only). Read on demand.
  managedDevices: api.managedDevices.adminOverview,
  // Team settings > Read keys (admins only). Read on demand.
  teamReadKeys: api.teamReadKeys.list,
  // Settings > Vault access: what Admins only would close, and how far a closing got (admins only). Read on demand.
  vaultAdminsOnly: api.vaultAccess.adminsOnlyPreview,
  // Whether this deployment lets outside agents connect over OAuth (Settings >
  // Connected agents offers setup only when it does). Read on demand.
  agentOAuth: api.mcpAuth.oauthStatus,
};

export type SettingsDataName = keyof typeof queries;

// The settings the sync host feeds for every window (useSyncSettings), for the
// active team. Replication carries them to followers, so a follower reading
// one of these for the active team leaves the query to the host. Anything
// else (an on-demand name, another team's copy) is a per-view read and
// subscribes in whichever window asks for it. Only what an always-mounted
// surface reads belongs here: syncProjects re-pushes in a new order whenever
// any of the person's conversations is written, a store write in every window
// each time, so the settings page that reads it subscribes on its own.
const HOST_FED: readonly SettingsDataName[] = [
  "directoryMappings",
  "accountProfiles",
  "connections",
  "githubInstallations",
  "personalGithubInstallations",
  "agentBoxes",
];
const HOST_FED_SET = new Set<SettingsDataName>(HOST_FED);

/**
 * Host-fed settings read on a clock. The machines' accounts query reads every machine the person has, and each machine's
 * heartbeat re-ran it for every open window while nearly every answer was the same (2027-01-01: 210 runs a minute, 41
 * seconds of database time). The feeder's clock is the only standing reader; a surface showing a sign-in or a switch in
 * progress holds the query live for that long (useLiveSettings).
 */
export const CLOCKED: Partial<Record<SettingsDataName, number>> = { accountProfiles: 20_000 };

/** `feed`: the window's standing feeder. `view`: a surface reading the store. `live`: a surface that must see each answer as it comes. */
type FeedRole = "feed" | "view" | "live";

function useSettingsFeed(name: SettingsDataName, requestedTeamId?: string | null, role: FeedRole = "view", on = true) {
  const userId = useInboxStore((s) => s.currentUser?._id);
  const activeTeamId = useInboxStore((s) => s.clientState.ui?.active_team_id);
  const teamId = requestedTeamId === undefined ? activeTeamId : requestedTeamId;
  const isHost = useIsSyncHost();
  const key = settingsDataKey(name, userId, teamId);
  const teamQuery = TEAM_SCOPED_SETTINGS.has(name);
  const hostFeedsIt = HOST_FED_SET.has(name) && requestedTeamId === undefined;
  const every = CLOCKED[name];
  const fedElsewhere = hostFeedsIt && role !== "live" && (!isHost || (role === "view" && !!every));
  const args = !on || !key || fedElsewhere || (teamQuery && !isConvexId(String(teamId)))
    ? "skip"
    : teamQuery ? { team_id: teamId }
      : name === "syncProjects" ? { limit: 100 } : {};
  const select = useCallback((value: unknown) => [{ _id: key, value }], [key]);
  const result = useSyncCollection("settingsData", queries[name], args as any, { select, every: role === "feed" ? every : undefined });
  return { key, error: result.error, ready: result.ready, refused: result.refused, retry: result.retry };
}

/** A setting as the store holds it, and how its feed stands: `ready` once this view has the server's own answer, `refused` when that answer is no.
 *  For a CLOCKED setting this only reads the store: `ready` stays false, and the answer may be that old. */
export function useSettingsData<Name extends SettingsDataName>(name: Name, teamId?: string | null) {
  const { key, ...feed } = useSettingsFeed(name, teamId);
  const data = useInboxStore((s) => key ? s.settingsData[key]?.value : undefined) as
    | FunctionReturnType<(typeof queries)[Name]>
    | undefined;
  return { data, ...feed };
}

/** Holds a CLOCKED setting live while `on`, in whichever window asks: for the seconds someone waits on a sign-in or a switch. */
export function useLiveSettings(name: SettingsDataName, on = true) {
  useSettingsFeed(name, undefined, "live", on);
}

/** Feeds the person's machines and their restart queues, for an app that mounts
 *  no useSyncSettings (the phone): placement reads the queue (reviveStampsOf),
 *  so a cached one must never go unrefreshed. */
export function useSyncAccountProfiles() {
  useSettingsFeed("accountProfiles", undefined, "feed");
}

export function useSyncSettings() {
  // A module constant, so the hook order never changes between renders.
  // eslint-disable-next-line react-hooks/rules-of-hooks
  for (const name of HOST_FED) useSettingsFeed(name, undefined, "feed");
}
