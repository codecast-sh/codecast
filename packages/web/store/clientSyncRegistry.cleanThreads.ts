// The clean threads' synced collection, registered in CLIENT_SYNC_REGISTRY by
// spread (store/clientSyncRegistry.ts), kept here to hold that file under its size.
import type { ClientSyncRegistryEntry } from "./clientSyncRegistry";

export const CLEAN_THREAD_SYNC_COLLECTIONS = {
  // What a role's clean view draws of its transcript (lib/cleanThreadCache),
  // keyed by the conversation: messages with the agent's workings left out, so
  // a thread that worked unattended for a week opens on what it said. Fed by
  // the open thread and the warm loop (hooks/cleanThreadSync), so delta, and
  // like messages held per window. Capped like the detail collections.
  cleanThreads: {
    persistence: { kind: "collection", key: "cleanThreads" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, deepFields: ["rows"] },
    feeds: ["conversations.listCleanMessages"],
  },
} as const satisfies Record<string, ClientSyncRegistryEntry>;
