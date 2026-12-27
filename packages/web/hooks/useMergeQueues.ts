// The merge queues of the repositories a page draws, by repository (shipStatus.shipQueue, deploys.md DP21). One that
// could not be asked for reads "unread", so a place nobody could check is never drawn as no place.
import { useConvex } from "convex/react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { normalizeRepository } from "@codecast/shared/contracts";
import type { MergeQueueRead } from "@codecast/shared/contracts/mergeQueue";
import { queueOnLocalClock } from "../lib/deploys/status";
import { useAskEachMinute } from "./useAskEachMinute";
import { useServerAuthSettled } from "./useServerAuthSettled";

const api = _api as any;
export type MergeQueues = ReadonlyMap<string, MergeQueueRead>;

export function useMergeQueues(repositories: ReadonlyArray<string>): MergeQueues | null {
  const convex = useConvex();
  const settled = useServerAuthSettled();
  const names = [...new Set(repositories.map(normalizeRepository))].sort();
  const { got } = useAskEachMinute<MergeQueues>(names.length && settled && convex ? names.join(" ") : null, async () => new Map(await Promise.all(names.map(async (repository) => {
    const read: MergeQueueRead = await convex.action(api.shipStatus.shipQueue, { repository })
      .then((r: MergeQueueRead) => queueOnLocalClock(r, Date.now()), () => ({ state: "unread", at: Date.now(), why: "Codecast could not be asked" }));
    return [repository, read] as const;
  }))));
  return got;
}
