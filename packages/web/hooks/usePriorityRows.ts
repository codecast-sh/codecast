// Reader of the `priorities` collection: the rows in every workspace the
// viewer holds, as hooks/usePriorities' feeders keep them. Kept apart from
// usePriorities, which imports sonner and next/navigation, so the phone reads
// the same rows through it.
import { useMemo } from "react";
import { prioritySig, withLiveRanks, type PriorityRow } from "../lib/priorities";
import { livePlansSig, liveTasksSig } from "../lib/priorityLive";
import { withHomeItems, type PriorityDetailRow } from "../lib/priorityDetail";
import { isSleeping } from "../lib/priorityFilters";
import { useInboxStore } from "../store/inboxStore";
import { useNowWhen } from "./useCoarseNow";
import { useWorkspacesCollection } from "./useWorkspaceCollection";

/** Every workspace the viewer holds: each of their teams, and their own. */
export function useHeldWorkspaceKeys(): string[] {
  const teams = useInboxStore((s) => (s.teams ?? []).map((t: any) => `team:${t._id}`).join("\n"));
  const personal = useInboxStore((s) => (s.currentUser?._id ? `user:${s.currentUser._id}` : ""));
  return useMemo(() => [...(teams ? teams.split("\n") : []), ...(personal ? [personal] : [])], [teams, personal]);
}

/** Which rows sleep at `now`: the clock below re-renders only when one wakes (or a snooze passes). */
const sleepingSig = (rows: readonly PriorityRow[]) => (now: number) => rows.filter((r) => isSleeping(r, now)).map((r) => r.short_id).join(",");

/**
 * Reader: the priorities in every workspace the viewer holds, waking on what a
 * row paints and on the store's rows of the tasks they link (lib/priorityLive,
 * so a task closed here moves its priority at once), the viewer's ranks read
 * live from their places. A sleeping priority holds no rank (lib/priorityFilters
 * isSleeping), so when its snooze passes the ranks are read again on the clock:
 * it is back in its place within half a minute, with no reload.
 */
export function usePriorities(): PriorityRow[] {
  const rows = useWorkspacesCollection<PriorityRow>("priorities", prioritySig, useHeldWorkspaceKeys());
  const now = useNowWhen(sleepingSig(rows), 30_000);
  const tasks = useInboxStore((s) => liveTasksSig(s.tasks as Record<string, any>));
  const plans = useInboxStore((s) => livePlansSig(s.plans as Record<string, any>));
  // A priority's items live on its detail while its page holds them (lib/priorities itemsHome): a per-window collection that changes only on a `show` push or a write.
  const details = useInboxStore((s) => s.priorityDetails as Record<string, PriorityDetailRow> | undefined);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the signatures stand in for the churny tasks and plans collections read through getState; `now` moves only when a row wakes
  return useMemo(() => withLiveRanks(rows.map((r) => withHomeItems(r, details, useInboxStore.getState().tasks, useInboxStore.getState().plans as Record<string, any>))), [rows, tasks, plans, now, details]);
}
