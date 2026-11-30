import { useInboxStore, useTrackedStore } from "../store/inboxStore";
import { projectAxisLabel, workspaceChipName } from "../store/workProjects";
import { useRosterMachines } from "../components/DeviceBadge";

/**
 * How the inbox filter names a key on its project axis (store/workProjects):
 * a project by its title (`pj:`), a machine by the device's name (`mc:`), a
 * workspace by its team or "Personal" (`ws:`), Top N, else the folder name.
 * Shared by the chip row and the rail's Filter menu.
 */
export function useProjectAxisLabel(): (key: string) => string {
  const s = useTrackedStore([st => st.projects, st => st.teams, st => st.currentUser?._id]);
  const machines = useRosterMachines();
  const viewerId = s.currentUser?._id ? String(s.currentUser._id) : null;
  return (key) =>
    projectAxisLabel(key, s.projects, (id) => machines.get(id), (k) => workspaceChipName(k, s.teams, viewerId, useInboxStore.getState().sessions));
}
