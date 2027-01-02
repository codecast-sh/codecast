import { useConvex } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "../store/inboxStore";
import { useStoredQuery } from "./useStoredQuery";
import { useConvexSync } from "./useConvexSync";
import { bootstrapFloorKey, loadFloorOnce, principalOf } from "./useBootstrapCollection";
import { useServerAuthenticated } from "./useServerAuthSettled";
import { useWatchEffect } from "./useWatchEffect";

const ONCE_ARGS = { limit: 50 };

/** Feeds `recentProjects` (my folders ranked by use, each tagged with the team
 *  it shares into) and returns the fresh answer, undefined until it lands.
 *  Mount it wherever a new session's folder is chosen, so the choice reads a
 *  current list rather than whatever the cache last held. No-throw: the cached
 *  list is the honest answer when the query fails.
 *
 *  It asks each time the surface opens (`active`) and keeps no subscription:
 *  the query scans the viewer's 500 most recent conversations, so every
 *  message of any of them re-ran it for as long as a new-session pane stayed
 *  open (2027-01-01: 115 runs a minute, 0.42 s each, for 1 kB). It waits for
 *  the server to know the caller, whose answer to a stranger is an empty list. */
export function useRecentProjectsFeed(active = true) {
  const authed = useServerAuthenticated();
  const { data: fresh } = useStoredQuery(api.users.getRecentProjectPaths, active && authed ? ONCE_ARGS : "skip", { keep: false, once: true });
  const setRecentProjects = useInboxStore((s) => s.setRecentProjects);
  useConvexSync(fresh, setRecentProjects);
  return fresh;
}

/** The same list for a surface that is always on screen (the rail's workspace
 *  starts) and mounts over and over: the feed above asks on every mount, this
 *  once for the whole window. So the rail asks while the server knows the
 *  caller, and from then on draws what the store holds; a surface where a
 *  folder is chosen brings that up to date when it opens.
 *
 *  "Once" is the bootstrap floors' own once (loadFloorOnce): per signed-in
 *  account and floor epoch, so the next account in the same window is read
 *  for itself, and an answer still in flight when the account or epoch moves
 *  is dropped instead of landing in the next account's store. An empty or
 *  failed answer leaves the cached list as it is, and a failed read may be
 *  asked again. */
export function useRecentProjectsOnce(enabled: boolean) {
  const convex = useConvex();
  const authed = useServerAuthenticated();
  const principal = useInboxStore(principalOf);
  const epoch = useInboxStore((s) => s.syncLogFloorEpoch);
  useWatchEffect(() => {
    if (!enabled || !authed || !principal) return;
    const live = () => {
      const s = useInboxStore.getState();
      return s.syncLogFloorEpoch === epoch && principalOf(s) === principal;
    };
    loadFloorOnce(
      bootstrapFloorKey(principal, epoch, "recentProjects", ONCE_ARGS),
      () => convex.query(api.users.getRecentProjectPaths, ONCE_ARGS),
      (rows) => { if (rows.length > 0) useInboxStore.getState().setRecentProjects(rows); },
      live,
    ).catch(() => {});
  }, [enabled, authed, principal, epoch, convex]);
}
