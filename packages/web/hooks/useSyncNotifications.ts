import { useCallback } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "../store/inboxStore";
import { useConvexSync } from "./useConvexSync";
import { useQueryNoThrow } from "./useQueryNoThrow";

/** Feeds the store's `notifications`, which the bell and the notifications page read. `ready` is false until the server
 *  has answered once, so an empty list can be told from one that has not come yet. */
export function useSyncNotifications(): { ready: boolean } {
  const { data } = useQueryNoThrow(api.notifications.list, {});
  useConvexSync(data, useCallback((d: any) => useInboxStore.getState().syncTable("notifications", d), []));
  return { ready: data !== undefined };
}
