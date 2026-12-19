// Feeder for `userRepoIcons` (projects.listRepoIcons): the viewer's own repo
// icons. Mounted once by the sync host
// (DashboardLayout's HostFeeders) and by the phone's StoreSyncBridge; tiles
// read the store (hooks/useRepoIcon).
import { api } from "@codecast/convex/convex/_generated/api";
import { useSyncCollection } from "./useSyncCollection";

export function useSyncUserRepoIcons() {
  return useSyncCollection("userRepoIcons", (api as any).projects.listRepoIcons, {});
}
