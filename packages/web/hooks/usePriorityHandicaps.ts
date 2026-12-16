// The handicaps the viewer's own enabled mod publishes (store/priorityOrder
// publishedHandicaps), for a surface that draws priorities off the store: the
// Priorities list orders by rank + handicap and marks each rank's "+N".
// Shared by web and the phone (relative imports only: the phone's Metro
// bundle reads this file).
import { useMemo } from "react";
import { useInboxStore } from "../store/inboxStore";
import { publishedHandicaps, type PriorityOrderState } from "../store/priorityOrder";

/** Every workspace's handicap, or null while no mod publishes one. Subscribes to their digest, so a list re-renders only when they change. */
export function usePriorityHandicaps(): Readonly<Record<string, number>> | null {
  const sig = useInboxStore((s) => JSON.stringify(publishedHandicaps(s as PriorityOrderState)));
  return useMemo(() => JSON.parse(sig) as Record<string, number> | null, [sig]);
}

/** One workspace's handicap (0: none), for a row's mark. */
export function usePriorityHandicap(workspace: string): number {
  return useInboxStore((s) => publishedHandicaps(s as PriorityOrderState)?.[workspace] ?? 0);
}
