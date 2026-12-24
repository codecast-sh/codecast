// A synced task's tracker fields (taskMining.webTrackerFields): the collection, registered in
// CLIENT_SYNC_REGISTRY by spread (store/clientSyncRegistry.ts), kept here to hold that file under its size.
import type { ClientSyncRegistryEntry } from "./clientSyncRegistry";

export const TRACKER_FIELDS_SYNC_COLLECTIONS = {
  // What only an opened synced task shows: the fields its tracker has that a task does not
  // (shared/contracts/trackerFields), keyed by the task's id. A `tasks` row never carries them, so a list
  // stays light; a row exists only for a task a surface opened, fed by that surface (hooks/useTrackerFields)
  // and capped like the detail collections (lib/detailRows). The server writes them, so nothing is optimistic.
  trackerFields: {
    persistence: { kind: "collection", key: "trackerFields" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, deepFields: ["fields"] },
    feeds: ["taskMining.webTrackerFields"],
  },
} as const satisfies Record<string, ClientSyncRegistryEntry>;

/** Read-only for a window, and every window asks for what it opens: not replicated. */
export const TRACKER_FIELDS_REPLICATION = { trackerFields: "local" } as const;
