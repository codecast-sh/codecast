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
import { anyWorkspaceFeature } from "../lib/teamFeatures";
import { useSyncCollection } from "./useSyncCollection";

/** The server's rule (lib/startQueue workQueueOn): the feature on in any of the viewer's workspaces, unless they turned it off in Settings. */
export function useWorkQueueOn(): boolean {
  return useInboxStore((s) => s.clientState?.ui?.work_queue !== false && anyWorkspaceFeature(s.teams, "work_queue"));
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

/** What each untitled queued session is called on its card (its first prompt, or the first message it holds), as "id=name" lines: a string, so the selector wakes only when a name changes. */
function untitledNamesSig(s: any): string {
  return (s.workQueue?.rows ?? [])
    .filter((r: { title: string | null }) => !r.title)
    .map((r: { id: string }) => `${r.id}=${untitledSessionName(s.sessions?.[r.id] ?? {}, pendingAsk(s.pendingMessages?.[r.id]))}`)
    .join("\n");
}

/**
 * Start a queued session now, whatever its machine's load: the queue page's
 * row and the conversation's "Waiting to start" line press the same thing.
 * Resolves to the device it went to. A refusal, returned or thrown, toasts and
 * rejects; the store puts a refused start's wait back (start_queue_key is a
 * protected field).
 */
export async function startQueuedSessionNow(id: string): Promise<string | null> {
  let res: Awaited<ReturnType<ReturnType<typeof useInboxStore.getState>["startQueuedNow"]>>;
  try {
    res = await useInboxStore.getState().startQueuedNow(id);
  } catch (e) {
    toast.error(refusalText(e));
    throw e;
  }
  if (res?.error) {
    toast.error(res.error);
    throw new Error(res.error);
  }
  return res?.device ?? null;
}

const refusalText = (e: unknown): string =>
  (e instanceof Error ? e.message : String(e ?? "")).replace(/^.*(ConvexError|Uncaught Error):\s*/, "").split("\n")[0] || "Could not start it";

/** Only the session's owner may start it (workQueue.startNow); a teammate reading it gets no Start now. */
export function useCanStartQueuedNow(id: string | undefined): boolean {
  return useInboxStore((s) => {
    if (!id) return false;
    const owner = ((s.conversations as any)[id] ?? (s.sessions as any)[id])?.user_id;
    return !owner || owner === s.currentUser?._id;
  });
}

/** /resources' queue: the rows in queue order with what each draws, or undefined while the feature is off or the queue has not loaded. */
export function useWorkQueueView(on: boolean): WorkQueueView | undefined {
  useSyncWorkQueue(on);
  const queue = useInboxStore((s) => s.workQueue);
  const places = useInboxStore((s) => s.workQueuePlaces);
  const ranks = useInboxStore((s) => s.priorityRanks);
  const untitled = useInboxStore(untitledNamesSig);
  const move = useInboxStore((s) => s.moveQueuedStart);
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
        const device = await startQueuedSessionNow(id);
        return device ? names.get(device) ?? device : null;
      },
    };
  }, [on, queue, places, ranks, untitled, move]);
}
