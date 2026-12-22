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
    writtenBy: ["sessionDelete"],
    feeds: ["sessionDelete.listTemporary"],
  },
} as const satisfies Record<string, ClientSyncRegistryEntry>;
