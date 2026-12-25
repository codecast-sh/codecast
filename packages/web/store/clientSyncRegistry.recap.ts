// What a model wrote about one session, registered in CLIENT_SYNC_REGISTRY by
// spread (store/clientSyncRegistry.ts). Each collection holds one row per
// session, keyed by the conversation's Convex id. Delta: each open session
// feeds its own row and must not evict the others. The surface paints from the
// row, so a session reopened or scrolled back into view shows it at once.
//
// sessionRecaps: the viewer's own "Since you looked" note for the stretch after
// their last look (convex/sessionRecaps.ts forVisit), carrying the point it was
// asked for.
// sessionOverviews: the story of the whole session, shared by everyone who may
// read it (convex/storyMode.ts getOverview).
import type { ClientSyncRegistryEntry } from "./clientSyncRegistry";

export const RECAP_SYNC_COLLECTIONS = {
  sessionRecaps: {
    persistence: { kind: "collection", key: "sessionRecaps" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["sessionRecaps.forVisit"],
  },
  sessionOverviews: {
    persistence: { kind: "collection", key: "sessionOverviews" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["storyMode.getOverview"],
  },
} as const satisfies Record<string, ClientSyncRegistryEntry>;
