// The new-session project list: the person's projects across every machine
// they have, ranked by the sessions they started, one row per repository. One
// implementation for every new-session picker (web's ProjectSwitcher, the
// mobile sheet), so the phone and the desktop offer the same projects and both
// paint them on the first frame from the store. The list does not depend on
// which machine is selected; routeProjectPick decides where a pick runs.
import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { useInboxStore } from "../store/inboxStore";
import { useRecentProjectsFeed } from "./useRecentProjectsFeed";
import { mergeRecentProjectPaths, padWithMachineRoots, recentProjectPathsFromSessionKeys, recentProjectSessionKeys, type RecentProject } from "../lib/recentProjectPaths";
import { dedupeProjectsByRepoName, type MachineCandidate } from "../lib/machinePicker";

const NO_KEYS: string[] = [];

/**
 * My ranked projects (read as the picker shows, else cached), plus any folder my loaded sessions
 * ran in, folded into the machines' project folders and deduped by repo name,
 * then padded with the machines' never-used project folders (`suggested`).
 */
export function useNewSessionProjects(opts: {
  machines: ReadonlyArray<Pick<MachineCandidate, "local_project_roots">>;
  /** False while the picker is mounted but hidden: skips the per-change scan
   *  of loaded sessions, which the first visible render then does at once, and
   *  asks for the ranked list each time it shows. */
  active?: boolean;
}): RecentProject[] {
  const { machines, active = true } = opts;
  // No-throw: a backend timeout degrades to the cached list instead of
  // dropping the picker into its ErrorBoundary.
  const freshProjects = useRecentProjectsFeed(active);
  const cachedProjects = useInboxStore((s) => s.recentProjects);
  const currentUserId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  // Stable primitive keys, not session objects (replaced on heartbeats).
  const loadedSessionProjectKeys = useInboxStore(useShallow((s) =>
    active ? recentProjectSessionKeys(s.sessions) : NO_KEYS,
  ));
  // Roots as one string, so a heartbeat that changes nothing re-runs nothing.
  const rootsSig = machines.map((m) => (m.local_project_roots ?? []).join("\u0001")).join("\u0002");
  const machineRoots = useMemo(() => rootsSig.split(/[\u0001\u0002]/).filter(Boolean), [rootsSig]);
  const ownSessionProjects = useMemo(
    () => recentProjectPathsFromSessionKeys(loadedSessionProjectKeys, currentUserId, machineRoots),
    [loadedSessionProjectKeys, currentUserId, machineRoots],
  );
  return useMemo<RecentProject[]>(() => {
    const ranked = dedupeProjectsByRepoName(mergeRecentProjectPaths(freshProjects ?? cachedProjects, ownSessionProjects));
    return padWithMachineRoots(ranked, [{ local_project_roots: machineRoots }]);
  }, [freshProjects, cachedProjects, ownSessionProjects, machineRoots]);
}
