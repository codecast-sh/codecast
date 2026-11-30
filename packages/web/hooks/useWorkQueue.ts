// The work queue's live data (convex/workQueue.ts), store-fed. With the
// work_queue feature off nothing subscribes and every reader gets nothing, so
// no screen changes. The feature is the viewer's, not the active
// workspace's: the queue is one per person across workspaces, and the server
// reads it the same way (workspaceHasFeature by user).
import { api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "../store/inboxStore";
import { useAnyWorkspaceFeature } from "../lib/teamFeatures";
import { useSyncCollection } from "./useSyncCollection";

export function useWorkQueueOn(): boolean {
  return useAnyWorkspaceFeature("work_queue");
}

/** Feeder (HostFeeders): every queued session's place, for the cards. */
export function useSyncWorkQueuePlaces(): void {
  useSyncCollection("workQueuePlaces", api.workQueue.places, useWorkQueueOn() ? {} : "skip");
}

/** Feeder (/resources): the queue's rows and each machine's room. */
export function useSyncWorkQueue(on: boolean): void {
  useSyncCollection("workQueue", api.workQueue.list, on ? {} : "skip");
}

/** A session's place in the work queue, or null when it is not waiting (or the feature is off). */
export function useQueuedPlace(conversationId: string | undefined): number | null {
  const on = useWorkQueueOn();
  return useInboxStore((s) => (on && conversationId ? s.workQueuePlaces?.[conversationId] ?? null : null));
}
