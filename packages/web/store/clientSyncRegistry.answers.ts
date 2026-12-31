// The answers of queries no other collection holds (hooks/useStoredQuery),
// registered in CLIENT_SYNC_REGISTRY by spread (store/clientSyncRegistry.ts):
// one row per query and arguments, keyed "<workspace>|module.name:<args>", holding the
// answer as `value`. A surface paints the held row on its first frame and the
// live answer replaces it.
//
// It is the home of facts nothing in the client writes and no list holds: a
// link preview, a session's earlier seats, an object another workspace's
// transcript names. A row a person can change, or that a list draws, gets a
// collection of its own.
//
// Per window, like the other detail rows: each window feeds what it shows.
// The cap and the eviction are lib/detailRows.
import type { ClientSyncRegistryEntry } from "./clientSyncRegistry";

export const ANSWER_SYNC_COLLECTIONS = {
  queryAnswers: {
    persistence: { kind: "collection", key: "queryAnswers", perWindow: true },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, deepFields: ["value"] },
  },
} as const satisfies Record<string, ClientSyncRegistryEntry>;
