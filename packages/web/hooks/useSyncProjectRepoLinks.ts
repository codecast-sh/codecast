// Feeder for `projectRepoLinks` (projects.listRepoLinks): the viewer's own
// project-to-repo links. Mounted once by the sync host (DashboardLayout's
// HostFeeders) and by the phone's StoreSyncBridge; the project page reads the store.
import { api } from "@codecast/convex/convex/_generated/api";
import { useSyncCollection } from "./useSyncCollection";

export function useSyncProjectRepoLinks() {
  return useSyncCollection("projectRepoLinks", (api as any).projects.listRepoLinks, {});
}
