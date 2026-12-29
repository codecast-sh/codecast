// The merge queues of the repositories a page draws, by repository (shipStatus.shipQueue, deploys.md DP21). One that
// could not be asked for reads "unread", so a place nobody could check is never drawn as no place.
import { useMemo } from "react";
import { useConvex } from "convex/react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { normalizeRepository } from "@codecast/shared/contracts";
import type { MergeQueueRead } from "@codecast/shared/contracts/mergeQueue";
import { queueOnLocalClock } from "../lib/deploys/status";
import { keepReading, queueId, readingOf, type ShipReadingRow } from "../lib/deploys/readings";
import { useInboxStore } from "../store/inboxStore";
import { inTime, useAskEachMinute } from "./useAskEachMinute";
import { useServerAuthSettled } from "./useServerAuthSettled";

const api = _api as any;
export type MergeQueues = ReadonlyMap<string, MergeQueueRead>;

/** `queues`: each repository's last reading, however old; one with none yet is absent while it is asked for. */
export function useMergeQueues(repositories: ReadonlyArray<string>): { queues: MergeQueues; asking: boolean } {
  const convex = useConvex();
  const settled = useServerAuthSettled();
  const key = [...new Set(repositories.map(normalizeRepository))].sort().join(" ");
  const { asking } = useAskEachMinute(key && settled && convex ? key : null, async () => {
    const answered = await Promise.all(key.split(" ").map((repository) => inTime(convex.action(api.shipStatus.shipQueue, { repository }).then((r: MergeQueueRead) => {
      keepReading({ _id: queueId(repository), queue: queueOnLocalClock(r, Date.now()) });
      return true;
    })).catch(() => {
      // The last answer stands until it is too old; where there is none, the refusal is what is known, as of now.
      const last = readingOf(queueId(repository))?.queue;
      if (!last || last.state === "unread") keepReading({ _id: queueId(repository), queue: { state: "unread", at: Date.now(), why: "Codecast could not be asked" } });
      return false;
    })));
    return answered.every(Boolean);
  });
  const kept = useInboxStore((s) => s.shipReadings as Record<string, ShipReadingRow> | undefined);
  const queues = useMemo(() => new Map((key ? key.split(" ") : []).flatMap((repository): [string, MergeQueueRead][] => {
    const queue = kept?.[queueId(repository)]?.queue;
    return queue ? [[repository, queue]] : [];
  })), [key, kept]);
  return { queues, asking };
}
