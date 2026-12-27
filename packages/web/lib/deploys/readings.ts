// Where the Deploys page keeps what it asks for once a minute (deploys.md DP21): the store's shipReadings, one row per
// workspace's signs of life and one per repository's merge queue, each stamped on this machine's clock when it was read.
import type { MergeQueueRead } from "@codecast/shared/contracts/mergeQueue";
import type { ShipPulse } from "@codecast/shared/contracts/shipStatus";
import { useInboxStore } from "../../store/inboxStore";

export type ShipReadingRow = { _id: string; pulse?: ShipPulse; queue?: MergeQueueRead };

export const pulseId = (workspace: string) => `pulse|${workspace}`;
export const queueId = (repository: string) => `queue|${repository}`;
export const readingOf = (id: string) => (useInboxStore.getState().shipReadings as Record<string, ShipReadingRow> | undefined)?.[id];
export const keepReading = (row: ShipReadingRow) => useInboxStore.getState().syncTable("shipReadings", [row] as any, { isDelta: true } as any);
