// The browser history entry the inbox writes when the session on screen
// changes, so Back and Forward walk the sessions a person viewed, a new one
// included.
//
// A blank new session lives only in this window's store under a local stub
// id until its first send creates it. Its entry is spelled /inbox?s=<stub>
// (the conversation route's resolver has never heard of a stub and answers
// Not Found) and marked `blank`, because the stub sweep drops a blank left
// unsent, and an entry onto a dropped blank must land somewhere honest
// rather than ask the resolver for an id it cannot know.

import { isConvexId } from "@codecast/shared/entities";

export type SessionHistoryWrite = { path: string; mode: "push" | "replace"; state: { inboxId: string; blank?: true } };

/**
 * The entry for showing `targetId` while the address bar names `shownId`
 * (the session in either spelling, or null), or null when it already names
 * the target.
 *
 * Switching from one real session to another pushes. Anything else replaces:
 * the first resolution from the bare inbox (a bare-inbox entry would just
 * auto-select again on Back), another spelling of the same session (a push
 * per select would stack duplicates), or leaving a blank, which either became
 * its server id or was abandoned unsent; neither is a place to come back to.
 */
export function sessionHistoryWrite(targetId: string, shownId: string | null, livePath: string): SessionHistoryWrite | null {
  const blank = !isConvexId(targetId);
  const path = blank ? `/inbox?s=${targetId}` : `/conversation/${targetId}`;
  if ((blank ? livePath : livePath.split("?")[0]) === path) return null;
  const mode = shownId && shownId !== targetId && isConvexId(shownId) ? "push" : "replace";
  return { path, mode, state: blank ? { inboxId: targetId, blank: true } : { inboxId: targetId } };
}

/** The entry on screen is a blank new session's own, and the store no longer
 *  holds that blank (the sweep dropped it): show the inbox instead. */
export function isDroppedBlankEntry(id: string, historyState: unknown, held: boolean): boolean {
  const state = historyState as { inboxId?: string; blank?: boolean } | null;
  return !held && !isConvexId(id) && state?.blank === true && state.inboxId === id;
}
