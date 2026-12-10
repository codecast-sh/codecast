// Drive the engine's replication runtimes from a test without a transport: a
// follower tee that records its muts, and a host that applies a mut the way a
// live host does (edited fields through the engine's mirrored locks, the rest
// through codecast's applier).
import type { ReplicationChannel, ReplicationFollower, ReplicationMessage, ReplicationUpdate } from "@platform/engine";
import { useInboxStore } from "../inboxStore";
import { replicationFollowerFor, replicationHostFor } from "../syncReplication";
import { flushSyncPublishes } from "../syncTransaction";

/** A follower's action tee whose muts land in `posted` (hellos are dropped).
 *  Each write runs a runtime that is stopped at once, so no timer outlives it. */
export function recordingFollowerTee(posted: any[], selfId = "follower"): ReplicationFollower["mutTee"] {
  const channel: ReplicationChannel = {
    post: (m: ReplicationMessage) => { if (m.type === "mut" || m.type === "ack" || m.type === "recreated") posted.push(m); },
    onMessage: () => () => {},
  };
  return (name, patches, state, meta) => {
    const follower = replicationFollowerFor(selfId, channel, () => {});
    try {
      follower.mutTee(name, patches, state, meta);
    } finally {
      follower.stop();
    }
  };
}

/** Apply a follower's mut on this store as its host, its folded publish delivered before returning. */
export function applyMutAsHost(updates: ReplicationUpdate[], from = "follower"): void {
  let deliver: ((m: ReplicationMessage) => void) | null = null;
  const channel: ReplicationChannel = { post: () => {}, onMessage: (cb) => ((deliver = cb), () => {}) };
  const host = replicationHostFor("host", channel, () => useInboxStore.getState());
  deliver!({ type: "mut", from, updates } as ReplicationMessage);
  host.stop();
  flushSyncPublishes();
}
