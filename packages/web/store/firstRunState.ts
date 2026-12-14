// The inbox's first run, read off one store state: a signed-in person with no
// conversation yet, who is offered the hosted assistant or their own machine
// (EmptyState's onboarding variant). A machine that has checked in does not
// end it: its sessions sync after the first heartbeat, and until one lands the
// card says the machine is connected rather than the board saying there is
// nothing. Pure and free of the store; the surfaces read it through
// lib/firstRun.ts.
import { isConvexId } from "../lib/entityLinks";
import { inboxFloorStamped } from "../hooks/syncMetaKeys";

export type FirstRun = "unknown" | "yes" | "no";

export type FirstRunState = {
  currentUser?: { _id?: { toString(): string } } | null;
  sessions: Record<string, unknown>;
  pendingSessionCreates: Record<string, unknown>;
  syncMeta: Parameters<typeof inboxFloorStamped>[0]["syncMeta"];
};

/** "unknown" until the user doc has synced, and on a cold cache until the
 *  sessions floor has been cut: an empty cache there says nothing about
 *  whether the person has conversations. A composer's unsent stub (a local
 *  id with no create in flight) is not a conversation yet. */
export function firstRun(s: FirstRunState): FirstRun {
  if (s.currentUser == null) return "unknown";
  for (const id in s.sessions) if (isConvexId(id) || s.pendingSessionCreates[id]) return "no";
  return inboxFloorStamped(s, s.currentUser._id?.toString()) ? "yes" : "unknown";
}
