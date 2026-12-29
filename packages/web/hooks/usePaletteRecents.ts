import { useRef, useState } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "../store/inboxStore";
import { paletteSessionPool } from "../lib/paletteRecents";
import { useStoredQuery } from "./useStoredQuery";
import { useWatchEffect } from "./useWatchEffect";

const pool = (server: any[] | undefined): any[] => paletteSessionPool(useInboxStore.getState() as any, server);

/**
 * The palette's recent sessions: the ones this window holds (own, instant)
 * merged with the server's list (own and team-visible).
 *
 * The palette is a TRANSIENT overlay, so this is a snapshot per open, never a
 * live subscription. Every agent heartbeat mints a fresh `s.sessions` and
 * pushes a new `listRecentSessions` result once or twice a second, and
 * re-merging the whole session cache (thousands of rows) on each one janked
 * the open palette. Recents a few seconds old are fine while it is up; the
 * search groups cover what the snapshot misses.
 *
 * The first render already holds the local pool, so the open paints in one
 * commit. The server's own answer then re-merges once and freezes the list,
 * which also ends the subscription. A held answer paints meanwhile and never
 * freezes: its rows may since have changed or stopped being shared.
 */
export function usePaletteRecents(open: boolean): any[] {
  const frozen = useRef(false);
  const { data, live } = useStoredQuery(api.conversations.listRecentSessions, open && !frozen.current ? {} : "skip");
  const [recents, setRecents] = useState<any[]>(() => (open ? pool(undefined) : []));
  useWatchEffect(() => {
    if (!open) { frozen.current = false; setRecents([]); return; }
    if (frozen.current) return;
    // Workers stay in: the ranking sinks them below the sessions they serve
    // rather than hiding a session someone may be reaching for by name.
    setRecents(pool(data as any[] | undefined));
    if (live) frozen.current = true;
  }, [open, data, live]);
  return recents;
}
