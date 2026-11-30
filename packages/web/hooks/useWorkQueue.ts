// The work queue's live data (convex/workQueue.ts), store-fed. With the
// work_queue feature off nothing subscribes and every reader gets nothing, so
// no screen changes. The feature is the viewer's, not the active
// workspace's: the queue is one per person across workspaces, and the server
// reads it the same way (workspaceHasFeature by user).
import { useMemo } from "react";
import { toast } from "sonner";
import { api } from "@codecast/convex/convex/_generated/api";
import type { QueueRow } from "@codecast/convex/convex/workQueue";
import type { WorkQueueView } from "../components/resources/WorkQueue";
import { teamMembersOf } from "../lib/activeTeam";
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

/** Who asked for each queued session the viewer did not ask for, as "id=name" lines: a string, so a selector over it wakes only when a name changes. */
function ownerNamesSig(s: any, rows: readonly QueueRow[] | undefined, viewerId: string | null): string {
  if (!rows?.length) return "";
  const members = teamMembersOf(s);
  return rows
    .filter((r) => r.author_user_id && r.author_user_id !== viewerId)
    .map((r) => {
      const m = members.find((x: any) => String(x?.user_id ?? x?._id) === r.author_user_id);
      const name: string | null = s.sessions?.[r.id]?.author_name || m?.name || m?.user?.name || null;
      return `${r.id}=${name ? name.split(" ")[0] : "someone else"}`;
    })
    .join("\n");
}

/** /resources' queue: the rows in queue order with what each draws, or undefined while the feature is off or the queue has not loaded. */
export function useWorkQueueView(on: boolean): WorkQueueView | undefined {
  useSyncWorkQueue(on);
  const queue = useInboxStore((s) => s.workQueue);
  const places = useInboxStore((s) => s.workQueuePlaces);
  const ranks = useInboxStore((s) => s.priorityRanks);
  const viewerId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  const owners = useInboxStore((s) => ownerNamesSig(s, s.workQueue?.rows, viewerId));
  const move = useInboxStore((s) => s.moveQueuedStart);
  const startNow = useInboxStore((s) => s.startQueuedNow);
  return useMemo(() => {
    if (!on || !queue) return undefined;
    const workspaceOf = new Map(Object.values((ranks ?? {}) as Record<string, { short_id: string; workspace: string }>).map((r) => [r.short_id, r.workspace]));
    const ownerOf = new Map(owners ? owners.split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)] as const) : []);
    // workQueuePlaces orders the rows (a drag shows at once); a row it no longer holds was started.
    const rows = places
      ? queue.rows.filter((r) => places[r.id] !== undefined).sort((a, b) => places[a.id] - places[b.id])
      : queue.rows;
    const names = new Map(queue.machines.map((m) => [m.device_id, m.name]));
    return {
      rows: rows.map((r) => ({ ...r, workspace: r.priority ? workspaceOf.get(r.priority.id) ?? null : null, ownerName: ownerOf.get(r.id) ?? null })),
      machines: new Map(queue.machines.map((m) => [m.device_id, m])),
      onMove: move,
      onStartNow: async (id) => {
        const res = await startNow(id);
        if (res?.error) {
          toast.error(res.error);
          throw new Error(res.error);
        }
        return res?.device ? names.get(res.device) ?? res.device : null;
      },
    };
  }, [on, queue, places, ranks, owners, move, startNow]);
}
