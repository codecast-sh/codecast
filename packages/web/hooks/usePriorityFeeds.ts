// The two feeders of the `priorities` collection, shared by web and the phone
// (relative imports only: the phone's Metro bundle reads this file).
//
// - useSyncPriorities: priorities.list read every LIST_EVERY_MS, for a surface
//   that draws the list (web's /priorities, the phone's Priorities screen).
// - usePollPriorities: the always-on feeder behind the inbox's Priorities sort
//   and Top 3 / 5 / 10. An inbox only needs ranks that are a minute fresh, so
//   it reads once now, every POLL_MS, and when the window regains focus.
//
// Neither holds the list live: it re-runs on every streamed message of any
// mapped session (back to back, 1.5 s and ~3,000 reads each, on a busy
// account), nearly always to the same answer. A write paints the store at once
// and its echo lands through the store, so it waits for no read.
//
// Both make the identical call (every workspace) and land through the same
// syncTable path (applyCollectionFeed), so neither snapshot drops the other's
// rows. While a surface's feeder is mounted the poll skips: that one already
// keeps the store current.
import { useConvex } from "convex/react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { listRows } from "../lib/priorities";
import { applyCollectionFeed, useSyncCollection } from "./useSyncCollection";
import { useServerAuthSettled } from "./useServerAuthSettled";
import { useWatchEffect } from "./useWatchEffect";

const api = _api as any;

/** The list's args, the same object for every caller: every workspace, one subscription. */
const EVERY_WORKSPACE = {};
/** How often a surface that draws the list reads it. */
export const LIST_EVERY_MS = 15_000;
/** How often the always-on feeder reads the list. */
export const POLL_MS = 60_000;
/** A focus reads again only when the last read is at least this old, so switching windows back and forth costs one read. */
export const FOCUS_GAP_MS = 15_000;

/** Surfaces' feeders mounted in this window: while any is, the poll has nothing to add. */
let surfaceFeeders = 0;

const LIST_FEED = { select: listRows, every: LIST_EVERY_MS };

/** Feeder: the priorities the viewer can read in every workspace they hold, a snapshot of all of them every LIST_EVERY_MS. */
export function useSyncPriorities(on = true) {
  useWatchEffect(() => {
    if (!on) return;
    surfaceFeeders++;
    return () => { surfaceFeeders--; };
  }, [on]);
  return useSyncCollection("priorities", api.priorities.list, on ? EVERY_WORKSPACE : "skip", LIST_FEED);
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
 * while a surface's feeder (useSyncPriorities) is mounted in this window.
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
      if (stopped || running || surfaceFeeders > 0) return;
      running = true;
      last = Date.now();
      try {
        const data = await convex.query(api.priorities.list, EVERY_WORKSPACE);
        // A surface's feeder that mounted while the poll was in flight already painted newer rows.
        if (!stopped && surfaceFeeders === 0) applyCollectionFeed("priorities", data, listRows);
      } catch (e) {
        console.warn("[feeder:priorities] poll failed; serving the cached rows", e);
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
