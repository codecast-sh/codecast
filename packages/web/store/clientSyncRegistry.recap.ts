// The "Since you looked" note, registered in CLIENT_SYNC_REGISTRY by spread
// (store/clientSyncRegistry.ts): the viewer's own note for the stretch after
// their last look at a session (convex/sessionRecaps.ts forVisit), one row per
// session, keyed by the conversation's Convex id and carrying the point it was
// asked for. Delta: each open session feeds its own row and must not evict the
// others. The tile paints from this row, so a session reopened or scrolled
// back into view shows its note at once.
import type { ClientSyncRegistryEntry } from "./clientSyncRegistry";

export const RECAP_SYNC_COLLECTIONS = {
  sessionRecaps: {
    persistence: { kind: "collection", key: "sessionRecaps" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["sessionRecaps.forVisit"],
  },
} as const satisfies Record<string, ClientSyncRegistryEntry>;
