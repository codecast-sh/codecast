import { useConvex } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "../store/inboxStore";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useConvexSync } from "./useConvexSync";
import { useServerAuthenticated } from "./useServerAuthSettled";
import { useWatchEffect } from "./useWatchEffect";

/** Feeds `recentProjects` (my folders ranked by use, each tagged with the team
 *  it shares into) and returns the fresh answer, undefined until it lands.
 *  Mount it wherever a new session's folder is chosen, so the choice reads a
 *  current list rather than whatever the cache last held. No-throw: the cached
 *  list is the honest answer when the query fails. */
export function useRecentProjectsFeed() {
  const { data: fresh } = useQueryNoThrow(api.users.getRecentProjectPaths, { limit: 50 });
  const setRecentProjects = useInboxStore((s) => s.setRecentProjects);
  useConvexSync(fresh, setRecentProjects);
  return fresh;
}

// One read a window, kept past a remount of whatever asked.
let readThisWindow = false;

/** The same list read once, for a surface that is always on screen (the
 *  rail's workspace starts). The feed above is a subscription to a scan of
 *  the viewer's 500 most recent conversations, which every conversation write
 *  of theirs re-runs: right while a folder is being chosen, too much for as
 *  long as a window is open. So the rail asks once a window, while the server
 *  knows the caller, and from then on draws what the store holds; a surface
 *  where a folder is chosen keeps that current while it is open. An empty or
 *  failed answer leaves the cached list as it is. */
export function useRecentProjectsOnce(enabled: boolean) {
  const convex = useConvex();
  const authed = useServerAuthenticated();
  useWatchEffect(() => {
    if (!enabled || !authed || readThisWindow) return;
    readThisWindow = true;
    convex.query(api.users.getRecentProjectPaths, { limit: 50 }).then(
      (rows) => { if (rows.length > 0) useInboxStore.getState().setRecentProjects(rows); },
      () => { readThisWindow = false; },
    );
  }, [enabled, authed, convex]);
}

/** Tests only: forget that this window has read. */
export function _resetRecentProjectsOnceForTests() {
  readThisWindow = false;
}
