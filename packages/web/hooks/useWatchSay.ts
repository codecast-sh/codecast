import { watchStopped, type WatchCard } from "@codecast/shared/contracts/watchedPr";
import { useNowWhen } from "./useCoarseNow";

/**
 * What a watched pull request's chip says once the watching has stopped, or null while its machine is looking (contracts watchedPr).
 * The clock only moves the chip when what it says changes (a problem or a quiet look growing old), so a chip with no watch, and one
 * whose words stay as they are, render nothing on a tick.
 */
export function useWatchSay(watch: WatchCard | null | undefined) {
  const now = useNowWhen((t) => {
    const say = watchStopped(watch, t);
    return say ? `${say.kind}:${say.group}:${say.short}` : "";
  }, 60_000);
  return watchStopped(watch, now);
}

export type WatchSay = NonNullable<ReturnType<typeof useWatchSay>>;
