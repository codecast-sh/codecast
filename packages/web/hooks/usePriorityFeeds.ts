// The two feeders of the `priorities` collection, shared by web and the phone
// (relative imports only: the phone's Metro bundle reads this file).
//
// - useSyncPriorities: the live priorities.list subscription, for a surface
//   that draws the list (web's /priorities, the phone's Priorities screen).
// - usePollPriorities: the always-on feeder behind the inbox's Priorities sort
//   and Top 3 / 5 / 10. The list re-runs on every streamed message of any
//   mapped session (about 50 runs a minute at ~3,700 reads each on a busy
//   account), and an inbox only needs ranks that are a minute fresh, so it
//   reads once now, every POLL_MS, and when the window regains focus. A write
//   paints the store at once and its echo lands through the store, so it needs
//   no poll of its own.
//
// Both make the identical call (every workspace) and land through the same
// syncTable path (applyCollectionFeed), so neither snapshot drops the other's
// rows. While a live feeder is mounted the poll skips: the subscription
// already keeps the store current.
//
// A failed poll keeps serving the cached rows and marks them stale in the
// store (syncMeta[PRIORITIES_POLL_META].failedSince), which persists and
// replicates to follower windows, so the inbox can say its ranks are old; the
// next good read, polled or live, clears the mark.
import { useConvex } from "convex/react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { listRows } from "../lib/priorities";
import { useInboxStore } from "../store/inboxStore";
import { applyCollectionFeed, useSyncCollection } from "./useSyncCollection";
import { useServerAuthSettled } from "./useServerAuthSettled";
import { useWatchEffect } from "./useWatchEffect";

const api = _api as any;

/** The list's args, the same object for every caller: every workspace, one subscription. */
const EVERY_WORKSPACE = {};
/** How often the always-on feeder reads the list. */
export const POLL_MS = 60_000;
/** A focus reads again only when the last read is at least this old, so switching windows back and forth costs one read. */
export const FOCUS_GAP_MS = 15_000;

/** The syncMeta key of the priorities feed's health: `failedSince` while reads fail. */
export const PRIORITIES_POLL_META = "priorities:poll";

function markPrioritiesRead(ok: boolean) {
  const store = useInboxStore.getState();
  if (ok && store.syncMeta[PRIORITIES_POLL_META]?.failedSince === undefined) return;
  store.recordSyncMeta(PRIORITIES_POLL_META, { failedSince: ok ? null : Date.now() });
}

/** When the priorities' reads began failing, so their ranks are a stale snapshot; null while they are fresh. */
export function usePrioritiesStaleSince(): number | null {
  return useInboxStore((s) => s.syncMeta[PRIORITIES_POLL_META]?.failedSince ?? null);
}

/** Live feeders mounted in this window: while any is, the poll has nothing to add. */
let liveFeeders = 0;

/** Feeder: the priorities the viewer can read in every workspace they hold, a live snapshot of all of them. */
export function useSyncPriorities(on = true) {
  useWatchEffect(() => {
    if (!on) return;
    liveFeeders++;
    return () => { liveFeeders--; };
  }, [on]);
  const result = useSyncCollection("priorities", api.priorities.list, on ? EVERY_WORKSPACE : "skip", { select: listRows });
  const fresh = on && result.ready && !result.error && !result.refused;
  useWatchEffect(() => { if (fresh) markPrioritiesRead(true); }, [fresh]);
  return result;
}

/** Calls `poll` when the window regains focus or becomes visible; returns the unsubscribe. */
export type FocusSource = (poll: () => void) => () => void;

const windowFocus: FocusSource = (poll) => {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return () => {};
  const onVisible = () => { if (document.visibilityState === "visible") poll(); };
  window.addEventListener("focus", poll);
  document.addEventListener("visibilitychange", onVisible);
  return () => { window.removeEventListener("focus", poll); document.removeEventListener("visibilitychange", onVisible); };
};

/**
 * Feeder: the same list read once now, every POLL_MS and on focus (`focus`:
 * the window's by default; the phone passes its app's foreground), skipped
 * while a live feeder (useSyncPriorities) is mounted in this window.
 */
export function usePollPriorities(on: boolean, focus: FocusSource = windowFocus) {
  const convex = useConvex();
  const settled = useServerAuthSettled();
  useWatchEffect(() => {
    if (!on || !settled) return;
    let stopped = false;
    let running = false;
    let last = 0;
    const poll = async () => {
      if (stopped || running || liveFeeders > 0) return;
      running = true;
      last = Date.now();
      try {
        const data = await convex.query(api.priorities.list, EVERY_WORKSPACE);
        // A live feeder that mounted while the poll was in flight already painted newer rows.
        if (!stopped && liveFeeders === 0) {
          applyCollectionFeed("priorities", data, listRows);
          markPrioritiesRead(true);
        }
      } catch (e) {
        console.warn("[feeder:priorities] poll failed; serving the cached rows", e);
        if (!stopped) markPrioritiesRead(false);
      } finally {
        running = false;
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), POLL_MS);
    const off = focus(() => { if (Date.now() - last >= FOCUS_GAP_MS) void poll(); });
    return () => { stopped = true; clearInterval(timer); off(); };
  }, [on, settled, convex, focus]);
}
