// A lead's stash marks the children that are inbox members of their own as
// riding it (inbox_stash_ride, shared stashRideLeadOf) instead of stamping each
// with a stash, so they come back under the lead however it returns. This is the
// web store's optimistic half of the server cascade (convex cleanup.ts).
import { isOrphanOrSubagent } from "@codecast/shared/contracts";
import { isConvexId } from "../lib/entityLinks";
import { isForeignSession } from "../lib/liveEntities";
import { broadcastGesture } from "./gestureBridge";

/** Mark each child of a stashed lead as riding stash `stamp`. Nested children
 *  (isOrphanOrSubagent) take no mark: they file with their parent. One with a
 *  stash of its own keeps it, and another person's session is not ours to mark. */
export function rideLeadStashInDraft(draft: any, childIds: string[], stamp: number, userId: string | null) {
  for (const id of childIds) {
    const child = draft.sessions[id];
    if (!child || !isConvexId(id) || isOrphanOrSubagent(child)) continue;
    if (isForeignSession(child, draft.conversations[id], userId)) continue;
    if (child.inbox_stashed_at || child.inbox_stash_ride === stamp) continue;
    child.inbox_stash_ride = stamp;
    if (draft.conversations[id]) draft.conversations[id].inbox_stash_ride = stamp;
    broadcastGesture({ kind: "fields", id, fields: { inbox_stash_ride: stamp }, ts: Date.now() }, userId);
  }
}
