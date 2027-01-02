import { api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "@codecast/web/store/inboxStore";
import { useSyncCollection } from "@codecast/web/hooks/useSyncCollection";
import { useBootstrapCollection } from "@codecast/web/hooks/useBootstrapCollection";
import { useSyncNamedProjects } from "@codecast/web/hooks/useSyncProjects";
import { useSyncOrgTreeFeeder } from "@codecast/web/hooks/useSyncOrgTree";
import { useSyncViewerRoles } from "@codecast/web/hooks/useSyncViewerRoles";
import { useSyncUserRepoIcons } from "@codecast/web/hooks/useSyncUserRepoIcons";
import { useSyncCodeChanges } from "@codecast/web/hooks/useCodeChanges";
import { useSyncProjectRepoLinks } from "@codecast/web/hooks/useSyncProjectRepoLinks";
import { useSyncIssueSyncSources } from "@codecast/web/hooks/useSyncIssueSyncSources";
import { useSyncSavedViews } from "@codecast/web/hooks/useSyncSavedViews";
import { workspaceStamp } from "@codecast/web/hooks/useWorkspaceArgs";
import { useSyncTasks } from "./useSyncTasks";
import { useSyncPlans } from "./useSyncPlans";
import { useSyncDocs } from "./useSyncDocs";
import { useWorkspaceArgs } from "./useWorkspaceArgs";

// The workspace's work data, fed ahead of any screen: notifications, tasks,
// plans, docs, projects, the org's roles and the viewer's mods. Teams and the roster are fed by
// StoreSyncBridge itself, beside the chat feeders that also need them.
// Mounted once in StoreSyncBridge so the Tasks tab, a task/plan/doc opened
// from a push, the Notifications tab and Settings all open on rows already in
// the persisted store. Screens read the store; none of them waits on these.
export function useSyncWorkspaceData(): void {
  const wsArgs = useWorkspaceArgs();
  useSyncCollection("notifications", api.notifications.list, {});
  useSyncTasks();
  useSyncPlans();
  useSyncDocs();
  useBootstrapCollection(
    "projects",
    (api as any).projects.webList,
    wsArgs === "skip" ? "skip" : workspaceStamp(wsArgs as any),
    { liveLoadingScope: "projects" },
  );
  useSyncNamedProjects();
  // The workspace's code changes: every open one and the ones that moved last, so a pill, a linked row and /changes paint
  // from the store.
  useSyncCodeChanges();
  useSyncOrgTreeFeeder();
  // Every role the viewer can see, the one home of a role's face (lib/roleRows).
  useSyncViewerRoles();
  // The viewer's repo icons and the teammates' they may see (a row's lead mark).
  useSyncUserRepoIcons();
  useSyncProjectRepoLinks();
  // The connected issue trackers (a few rows): the Tasks tab offers a tracker only while the workspace uses one.
  useSyncIssueSyncSources();
  // The layouts saved on the desktop, which the app menu lists (components/nav/Layouts).
  useSyncSavedViews();
  // The viewer's mods and what their local halves publish, through web's own
  // queries (lib/mods/useMods): an enabled mod's priority handicaps weight the
  // inbox's tags, sort and Top N and the Priorities list as they do on web
  // (store/priorityOrder publishedHandicaps reads only the viewer's own mods).
  useSyncCollection("modState", (api as any).modLocal.webState, {});
  useSyncCollection("mods", (api as any).mods.webList, {});
}

/** Is a workspace list still on its cold first load? True while its bootstrap
 *  floor is in flight, or before the workspace is known. Screens pair it with
 *  an empty store (`loading && rows.length === 0`) so a spinner shows only for
 *  a genuinely cold cache. */
export function useFeedLoading(scope: "tasks" | "plans" | "docs" | "projects"): boolean {
  const wsSkip = useWorkspaceArgs() === "skip";
  const loading = useInboxStore((s) => !!s.liveLoading?.[scope]);
  return wsSkip || loading;
}
