// The "Since you looked" note, registered in CLIENT_SYNC_REGISTRY by spread
// (store/clientSyncRegistry.ts): the viewer's own note for the stretch after
// their last look at a session (convex/sessionRecaps.ts forVisit), one row per
// session, keyed by the conversation's Convex id and carrying the point it was
// asked for. Delta: each open session feeds its own row and must not evict the
// others. The tile paints from this row, so a session reopened or scrolled
// back into view shows its note at once.
import type { ClientSyncRegistryEntry } from "./clientSyncRegistry";

export const RECAP_SYNC_COLLECTIONS = {
  // Per-session read marks (sessionReads.listMine): where the viewer's
  // attention stopped in each conversation. Unread is DERIVED from the mark
  // against the session's own updated_at (shared isSessionUnread), never
  // stored, so an ack and a new turn cannot disagree. A delta overlay because
  // the query carries a bounded window of the newest marks; altKey lets the
  // server row supersede the `sessionread-<id>` stub the optimistic ack wrote.
  sessionReads: {
    persistence: { kind: "collection", key: "sessionReads" },
    localFirst: true,
    sync: { isDelta: true, altKey: "conversation_id" },
    indexes: "_id, conversation_id",
    feeds: ["sessionReads.listMine"],
  },
  sessionRecaps: {
    persistence: { kind: "collection", key: "sessionRecaps" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["sessionRecaps.forVisit"],
  },
} as const satisfies Record<string, ClientSyncRegistryEntry>;
