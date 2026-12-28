"use client";
// Reads the facts lib/setupProgress needs from the store and the machine
// roster, for every opt-in surface (SetupMeter, SetupNudgeBanner).
import { useMemo } from "react";
import { useInboxStore, useTrackedStore } from "../store/inboxStore";
import { useCurrentUser } from "./useCurrentUser";
import { useDevices } from "../components/DeviceBadge";
import { useAvailableAgentFeatures } from "./useAgentFeatureChoice";
import { useOsPermission } from "./useOsPermissions";
import { SETUP_FEATURES } from "./useSetupFeatures";
import { useWatchEffect } from "./useWatchEffect";
import { isElectron } from "../lib/desktop";
import { snippetDeclinedOn, snippetEnabledOn } from "../lib/newSnippets";
import { nativeAppOffer } from "../lib/nativeApps";
import { teamFeatureEnabled } from "@codecast/shared/contracts";
import { TEAM_VISIBILITY_RANK, currentMembershipVisibility } from "../lib/teamVisibility";
import { setupSteps, type SetupFacts, type SetupStep, type SetupTeamFacts } from "../lib/setupProgress";

/** The person's teams, the one they work in now first. */
function teamsActiveFirst(teams: any[] | undefined, activeId: string | undefined): any[] {
  const list = (teams || []).filter(Boolean);
  const active = list.find((t) => String(t._id) === String(activeId));
  return active ? [active, ...list.filter((t) => t !== active)] : list;
}

function teamFacts(team: any): SetupTeamFacts {
  return {
    _id: String(team._id),
    name: team.name,
    member_count: team.member_count,
    shared_project_count: team.shared_project_count,
    sharesFull: TEAM_VISIBILITY_RANK[currentMembershipVisibility(team)] >= TEAM_VISIBILITY_RANK.full,
    isAdmin: team.role === "admin",
    // Tasks are always on, so they count toward both sides.
    features: {
      on: SETUP_FEATURES.filter((f) => teamFeatureEnabled(team, f.key)).length + 1,
      declined: SETUP_FEATURES.filter((f) => team.features?.[f.key] === false).length,
      total: SETUP_FEATURES.length + 1,
    },
  };
}

export function useSetupProgress(): { steps: SetupStep[]; done: number; total: number; team: any | null; ready: boolean } {
  const { user } = useCurrentUser();
  const s = useTrackedStore([
    (s) => s.teams,
    (s) => s.clientState.ui?.active_team_id,
    (s) => s.clientState.dismissed?.has_used_desktop,
    (s) => s.clientState.dismissed?.desktop_notifications_on,
    (s) => s.clientStateInitialized,
    (s) => s.machineRosterLive,
  ]);
  const { devices } = useDevices();
  const features = useAvailableAgentFeatures();
  const { readiness } = useOsPermission("notifications");

  const activeId = s.clientState.ui?.active_team_id;
  const teams = useMemo(() => teamsActiveFirst(s.teams, activeId), [s.teams, activeId]);
  const usesDesktop = !!s.clientState.dismissed?.has_used_desktop;
  const notifiedElsewhere = !!s.clientState.dismissed?.desktop_notifications_on;
  const loaded = !!user && !!s.clientStateInitialized;

  // Only the desktop app can read its own grant, so it leaves the answer where
  // the person's browser tabs can see it, and takes it back when it is revoked.
  const desktopGrant = isElectron() && (readiness === "granted" || readiness === "off") ? readiness === "granted" : null;
  useWatchEffect(() => {
    if (!loaded || desktopGrant === null || desktopGrant === notifiedElsewhere) return;
    useInboxStore.getState().updateClientDismissed("desktop_notifications_on", desktopGrant);
  }, [loaded, desktopGrant, notifiedElsewhere]);

  // Before the roster and the teams arrive, finished steps would read as undone.
  const ready = loaded && (devices.length > 0 || s.machineRosterLive) && (teams.length > 0 || !activeId);

  return useMemo(() => {
    const reporting = devices.filter((d) => !d.is_remote && d.settings);
    const on = features.filter((f) => reporting.some((d) => snippetEnabledOn(d.settings, f)));
    const facts: SetupFacts = {
      connected: !!(user?.cli_version || user?.daemon_last_seen || devices.some((d) => !d.is_remote)),
      teams: teams.map(teamFacts),
      agentFeatures: {
        on: on.length,
        declined: features.filter((f) => !on.includes(f) && reporting.some((d) => snippetDeclinedOn(d.settings, f))).length,
        total: features.length,
      },
      notifications: readiness,
      // In the desktop app itself, its own grant is the answer.
      notifiedElsewhere: notifiedElsewhere && !isElectron(),
      desktopOffered: nativeAppOffer() === "mac" && !usesDesktop,
    };
    const steps = setupSteps(facts);
    return {
      steps,
      done: steps.filter((x) => x.done).length,
      total: steps.length,
      team: teams[0] ?? null,
      ready,
    };
  }, [user, devices, features, readiness, teams, usesDesktop, notifiedElsewhere, ready]);
}

/** Close the sidebar meter for good. */
export function dismissSetupMeter() {
  useInboxStore.getState().updateClientDismissed("setup_meter", Date.now());
}
