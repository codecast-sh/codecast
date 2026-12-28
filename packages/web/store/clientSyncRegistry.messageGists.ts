// The one-line summary a long message from another session, or a trigger's
// prompt, reads as before it is opened (convex/messageGists.ts), registered in
// CLIENT_SYNC_REGISTRY by spread: one row per message, keyed by the message's
// id. A line changes only when GIST_VERSION does, so nothing subscribes to it: the rows
// on screen ask once (hooks/useMessageGist) and the answer is kept here. Delta:
// each answer holds only the messages it was asked about.
import type { ClientSyncRegistryEntry } from "./clientSyncRegistry";

export const MESSAGE_GIST_SYNC_COLLECTIONS = {
  messageGists: {
    persistence: { kind: "collection", key: "messageGists" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["messageGists.forMessages"],
  },
} as const satisfies Record<string, ClientSyncRegistryEntry>;
