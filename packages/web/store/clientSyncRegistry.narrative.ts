// The session overview, registered in CLIENT_SYNC_REGISTRY by spread
// (store/clientSyncRegistry.ts): one row per session, keyed by the
// conversation's Convex id (convex/sessionNarratives.ts forConversation).
// Delta: each open session feeds its own row and must not evict the others.
import type { ClientSyncRegistryEntry } from "./clientSyncRegistry";

export const NARRATIVE_SYNC_COLLECTIONS = {
  sessionNarratives: {
    persistence: { kind: "collection", key: "sessionNarratives" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["sessionNarratives.forConversation", "sessionNarratives.forMany"],
  },
} as const satisfies Record<string, ClientSyncRegistryEntry>;
