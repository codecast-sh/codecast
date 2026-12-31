import { useCallback } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "../store/inboxStore";
import { useConvexSync } from "./useConvexSync";
import { useQueryNoThrow } from "./useQueryNoThrow";

/** Feeds the store's `favorites`, the sessions a person kept. */
export function useSyncFavorites(enabled = true): void {
  const { data } = useQueryNoThrow(api.conversations.listFavorites, enabled ? {} : "skip");
  useConvexSync(data, useCallback((d: any) => useInboxStore.getState().syncTable("favorites", d), []));
}
