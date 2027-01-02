import { watchStopped, type WatchCard } from "@codecast/shared/contracts/watchedPr";
import { useCoarseNow } from "./useCoarseNow";

/** What a watched pull request's chip says once the watching has stopped, or null while its machine is looking (contracts watchedPr). A coarse clock, so "off" turns on by itself. */
export function useWatchSay(watch: WatchCard | null | undefined) {
  const now = useCoarseNow(60_000);
  return watchStopped(watch, now);
}

export type WatchSay = NonNullable<ReturnType<typeof useWatchSay>>;
