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

/** What a blank is now: its server id once its first send created it; true
 *  while that create is in flight, or once it holds a draft the person typed
 *  (left, it stays a draft card and outlives the stub sweep:
 *  keepLeftBlankDraft); null while it is an empty unsent blank. A sent blank
 *  keeps its stub id until the create answers, so the id alone cannot say. */
export type BlankFate = string | true | null;

type BlankStore = {
  getConvexId: (id: string) => string | undefined;
  pendingSessionCreates: Record<string, unknown>;
  sessions: Record<string, { _hasDraft?: boolean } | undefined>;
};

export function blankFate(id: string, store: BlankStore): BlankFate {
  if (isConvexId(id)) return null;
  return store.getConvexId(id) ?? (store.pendingSessionCreates[id] || store.sessions[id]?._hasDraft ? true : null);
}

/**
 * The entry for showing `targetId` while the address bar names `shownId`
 * (the session in either spelling, or null; a blank's fate in `shownFate`),
 * or null when it already names the target.
 *
 * Leaving a real session, or a sent or drafted blank, for another session pushes.
 * Anything else replaces: the first resolution from the bare inbox (a
 * bare-inbox entry would just auto-select again on Back), another spelling of
 * the same session (a push per select would stack duplicates), a blank taking
 * its server id, or leaving an empty blank abandoned unsent, which is no
 * place to come back to.
 */
export function sessionHistoryWrite(targetId: string, shownId: string | null, livePath: string, shownFate: BlankFate = null): SessionHistoryWrite | null {
  const blank = !isConvexId(targetId);
  const path = blank ? `/inbox?s=${targetId}` : `/conversation/${targetId}`;
  if ((blank ? livePath : livePath.split("?")[0]) === path) return null;
  const shownIsPlace = !!shownId && (isConvexId(shownId) || (shownFate !== null && shownFate !== targetId));
  const mode = shownIsPlace && shownId !== targetId ? "push" : "replace";
  return { path, mode, state: blank ? { inboxId: targetId, blank: true } : { inboxId: targetId } };
}

/** The entry on screen is a blank new session's own, and the blank is gone
 *  unsent (the sweep dropped it): show the inbox instead. A blank that was
 *  sent is followed to its session. */
export function isDroppedBlankEntry(id: string, historyState: unknown, held: boolean, fate: BlankFate): boolean {
  const state = historyState as { inboxId?: string; blank?: boolean } | null;
  return !held && fate === null && !isConvexId(id) && state?.blank === true && state.inboxId === id;
}
