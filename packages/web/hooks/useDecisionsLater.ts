import { useMemo, useState } from "react";
import { useInboxStore } from "../store/inboxStore";
import { useWatchEffect } from "./useWatchEffect";

// Later: a person puts a waiting decision off for a few hours. It stays theirs
// and stays listed, but it drops to the end of their queue and Next offers it
// only once nothing else waits (lib/decisions/decisionSet pickNext). The bag
// lives in clientState.ui, a stamped per-user preference, so it is written
// locally at once, survives a reload and reaches their other windows and
// devices; a teammate's queue never reads it.

export const LATER_MS = 3 * 60 * 60 * 1000;

type LaterBag = Record<string, number>;

/** Put a decision off until `until`, or with null bring it back now. Expired entries are dropped on the way. */
export function putOffDecision(decisionId: string, until: number | null): void {
  const st = useInboxStore.getState();
  const now = Date.now();
  const bag: LaterBag = {};
  for (const [id, at] of Object.entries((st.clientState.ui?.decisions_later ?? {}) as LaterBag)) if (at > now && id !== decisionId) bag[id] = at;
  if (until !== null && until > now) bag[decisionId] = until;
  st.updateClientUI({ decisions_later: bag });
}

/** The decisions put off right now, with the time each comes back; re-renders when the earliest one comes back. */
export function useDecisionsLater(): ReadonlyMap<string, number> {
  const bag = useInboxStore((s) => s.clientState.ui?.decisions_later) as LaterBag | undefined;
  const [now, setNow] = useState(() => Date.now());
  const live = useMemo(() => new Map(Object.entries(bag ?? {}).filter(([, at]) => at > now)), [bag, now]);
  const soonest = live.size ? Math.min(...live.values()) : null;
  useWatchEffect(() => {
    if (soonest === null) return;
    const t = setTimeout(() => setNow(Date.now()), Math.max(0, soonest - Date.now()) + 50);
    return () => clearTimeout(t);
  }, [soonest]);
  return live;
}
