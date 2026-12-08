// The work queue's live data (convex/workQueue.ts), store-fed. With the
// work_queue feature off nothing subscribes and every reader gets nothing, so
// no screen changes. The feature is the viewer's, not the active
// workspace's: the queue is one per person across workspaces, and the server
// reads it the same way (workspaceHasFeature by user).
import { useMemo } from "react";
import { toast } from "sonner";
import { api } from "@codecast/convex/convex/_generated/api";
import type { WorkQueueView } from "../components/resources/types";
import { useInboxStore } from "../store/inboxStore";
import { untitledSessionName } from "../lib/sessionCard";
import { pendingAsk } from "../lib/conversationTitle";
import { useAnyWorkspaceFeature } from "../lib/teamFeatures";
import { waitWords } from "@codecast/shared/contracts";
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

/**
 * A queued session's Start now and why it waits, for the line under its
 * message: mounts the queue's feeder while that line shows. `reason` is
 * null until the queue loads, and when the next drain starts it anyway.
 */
export function useQueuedStart(conversationId: string): { reason: string | null; startNow: () => Promise<string | null> } {
  const on = useWorkQueueOn();
  useSyncWorkQueue(on);
  const reason = useInboxStore((s) => {
    const w = s.workQueue?.rows.find((r) => r.id === conversationId)?.waiting;
    return w ? waitWords(w, w.name) : null;
  });
  const start = useInboxStore((s) => s.startQueuedNow);
  return {
    reason,
    // The same press as /resources (useWorkQueueView onStartNow): the machine's name it went to, or null for the normal route.
    startNow: async () => {
      const res = await start(conversationId);
      if (res?.error) throw new Error(res.error);
      const device = res?.device ?? null;
      return device ? useInboxStore.getState().workQueue?.machines.find((m) => m.device_id === device)?.name ?? device : null;
    },
  };
}

/** What each untitled queued session is called on its card (its first prompt, or the first message it holds), as "id=name" lines: a string, so the selector wakes only when a name changes. */
function untitledNamesSig(s: any): string {
  return (s.workQueue?.rows ?? [])
    .filter((r: { title: string | null }) => !r.title)
    .map((r: { id: string }) => `${r.id}=${untitledSessionName(s.sessions?.[r.id] ?? {}, pendingAsk(s.pendingMessages?.[r.id]))}`)
    .join("\n");
}

/** /resources' queue: the rows in queue order with what each draws, or undefined while the feature is off or the queue has not loaded. */
export function useWorkQueueView(on: boolean): WorkQueueView | undefined {
  useSyncWorkQueue(on);
  const queue = useInboxStore((s) => s.workQueue);
  const places = useInboxStore((s) => s.workQueuePlaces);
  const ranks = useInboxStore((s) => s.priorityRanks);
  const untitled = useInboxStore(untitledNamesSig);
  const move = useInboxStore((s) => s.moveQueuedStart);
  const startNow = useInboxStore((s) => s.startQueuedNow);
  return useMemo(() => {
    if (!on || !queue) return undefined;
    const workspaceOf = new Map(Object.values((ranks ?? {}) as Record<string, { short_id: string; workspace: string }>).map((r) => [r.short_id, r.workspace]));
    // workQueuePlaces orders the rows (a drag shows at once); a row it no longer holds was started.
    const rows = places
      ? queue.rows.filter((r) => places[r.id] !== undefined).sort((a, b) => places[a.id] - places[b.id])
      : queue.rows;
    const names = new Map(queue.machines.map((m) => [m.device_id, m.name]));
    const nameOf = new Map(untitled ? untitled.split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)] as const) : []);
    return {
      rows: rows.map((r) => ({ ...r, title: r.title || nameOf.get(r.id) || null, workspace: r.priority ? workspaceOf.get(r.priority.id) ?? null : null, ownerName: r.author_name?.split(" ")[0] ?? null })),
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
  }, [on, queue, places, ranks, untitled, move, startNow]);
}
