// The inbox filter's counts: how many sessions each label, folder, project,
// machine and workspace holds. A leaf beside inboxStore (types only from
// there, so no import cycle); inboxStore re-exports both functions.
import type { InboxSession } from "./inboxStore";
import { FOLDER_ACTIVE_WINDOW_MS, type FolderActivity } from "../lib/railFolderFilter";
import { machineChipKey, workProjectChipKey, workspaceChipKeyOf } from "./workProjects";

export function getProjectName(gitRoot?: string, projectPath?: string): string {
  const path = gitRoot || projectPath;
  if (!path) return "unknown";
  let end = path.length;
  while (end > 0 && path.charCodeAt(end - 1) === 47) end--;
  if (end === 0) return "unknown";
  return path.slice(path.lastIndexOf("/", end - 1) + 1, end);
}

// Label/project view counts over the panel's "active" sessions. ONE source for
// every surface that lists the views (the session-panel chip row, the palette
// view switcher) so they can never disagree about what each view contains.
export function computeChipCounts(
  activeSessions: InboxSession[],
  bucketByConv: Record<string, string | undefined>,
  // Which project each session works in: projects get chips of their own
  // (`pj:<id>` keys, store/workProjects), after the folders.
  projectOf?: (sessionId: string) => string | null,
): {
  bucketCounts: Record<string, number>;
  projectCounts: Array<[string, number]>;
  projectPathByName: Record<string, string>;
  /** Per folder: sessions active in the last 30 days and the newest activity,
   *  which rank the rail Filter menu's short list (lib/railFolderFilter). */
  projectActivity: Record<string, FolderActivity>;
  /** Per machine (`mc:<device>` keys, same chip axis), biggest first. Its own
   *  list so surfaces that can't name a device never show a raw key. */
  machineCounts: Array<[string, number]>;
  /** Per workspace a session routes to (`ws:` keys, same chip axis), biggest first. */
  workspaceCounts: Array<[string, number]>;
} {
  const bucketCounts: Record<string, number> = {};
  const projCounts: Record<string, number> = {};
  const workCounts: Record<string, number> = {};
  const machineCounts: Record<string, number> = {};
  const workspaceCounts: Record<string, number> = {};
  const projectPathByName: Record<string, string> = {};
  const projectActivity: Record<string, FolderActivity> = {};
  const windowStart = Date.now() - FOLDER_ACTIVE_WINDOW_MS;
  for (const s of activeSessions) {
    const b = bucketByConv[s._id];
    if (b) bucketCounts[b] = (bucketCounts[b] || 0) + 1;
    const name = getProjectName(s.git_root, s.project_path);
    if (name !== "unknown") {
      projCounts[name] = (projCounts[name] || 0) + 1;
      if (!projectPathByName[name]) projectPathByName[name] = s.git_root || s.project_path || "";
      const at = s.updated_at || s.started_at || 0;
      const act = (projectActivity[name] ??= { recent: 0, lastActive: 0 });
      if (at >= windowStart) act.recent += 1;
      if (at > act.lastActive) act.lastActive = at;
    }
    const work = projectOf?.(s._id);
    if (work) {
      const key = workProjectChipKey(work);
      workCounts[key] = (workCounts[key] || 0) + 1;
    }
    if (s.owner_device_id) {
      const key = machineChipKey(s.owner_device_id);
      machineCounts[key] = (machineCounts[key] || 0) + 1;
    }
    const ws = workspaceChipKeyOf(s);
    if (ws) workspaceCounts[ws] = (workspaceCounts[ws] || 0) + 1;
  }
  const byCount = (a: [string, number], b: [string, number]) => b[1] - a[1];
  return {
    bucketCounts,
    projectCounts: [...Object.entries(projCounts).sort(byCount), ...Object.entries(workCounts).sort(byCount)],
    projectPathByName,
    projectActivity,
    machineCounts: Object.entries(machineCounts).sort(byCount),
    workspaceCounts: Object.entries(workspaceCounts).sort(byCount),
  };
}
