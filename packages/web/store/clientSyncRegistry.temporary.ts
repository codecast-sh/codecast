// The viewer's temporary sessions (convex/sessionDelete.listTemporary), registered in CLIENT_SYNC_REGISTRY by spread
// (store/clientSyncRegistry.ts). One row per session, keyed by its conversation id, whatever its phase (active, expired inside
// its day, or permanent with a notice to show): the header marker, the list marker, the notice and the Recently expired view
// all read it. The feed is the complete set, so a Keep or a dismissed notice is a row leaving it. The store actions (temporarySlice)
// write the draft first and ride dispatch to the mutations of the same name.
import type { ClientSyncRegistryEntry } from "./clientSyncRegistry";

export const TEMPORARY_SYNC_COLLECTIONS = {
  temporarySessions: {
    persistence: { kind: "collection", key: "temporarySessions" },
    hydration: { phase: "deferred" },
    localFirst: true,
    // Delete now paints its own guess of both times (now, and a day on). The server's differ by the round trip, so an auto lock on them
    // would never see its echo and keep the first painted pair through a revival and a second expiry: the server's times replace them.
    unprotectedFields: ["expired_at", "delete_at"],
    writtenBy: ["sessionDelete"],
    feeds: ["sessionDelete.listTemporary"],
  },
} as const satisfies Record<string, ClientSyncRegistryEntry>;

/** Every window shows the same sessions and the same setting. */
export const TEMPORARY_REPLICATION = { temporarySettings: "shared", temporarySessions: "shared" } as const;
