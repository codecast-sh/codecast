// The viewer's repo icons and project-to-repo links: the synced collections, registered in
// CLIENT_SYNC_REGISTRY by spread (store/clientSyncRegistry.ts), kept here to
// hold that file under its size.
import type { ClientSyncRegistryEntry } from "./clientSyncRegistry";

export const REPO_ICON_SYNC_COLLECTIONS = {
  // A repo's icon as the viewer sees it (projects.listRepoIcons): the viewer's
  // own rows. A SNAPSHOT: the query returns the complete visible set, so a row
  // absent from a push is gone. A pick paints a stub whose `_id` is the
  // row's `client_key` (`${user_id}|${repo_key}`); the server row carrying that
  // key supersedes it. Sessions look their repo up here (lib/repoIconRows), so
  // no card runs a query of its own.
  userRepoIcons: {
    writtenBy: ["projects"],
    persistence: { kind: "collection", key: "userRepoIcons" },
    hydration: { phase: "deferred" },
    localFirst: true,
    sync: { altKey: "client_key" },
    unprotectedFields: ["updated_at"],
    indexes: "_id, repo_key",
    feeds: ["projects.listRepoIcons"],
  },
  // The viewer's links from projects to repos (projects.listRepoLinks): their own
  // rows, and a SNAPSHOT. A link paints a stub whose `_id` is the row's
  // `client_key` (`${project_id}|${target}`); the server row carrying that key
  // supersedes it. The project page reads its links here.
  projectRepoLinks: {
    writtenBy: ["projects"],
    persistence: { kind: "collection", key: "projectRepoLinks" },
    hydration: { phase: "deferred" },
    localFirst: true,
    sync: { altKey: "client_key" },
    unprotectedFields: ["updated_at"],
    indexes: "_id, project_id",
    feeds: ["projects.listRepoLinks"],
  },
} as const satisfies Record<string, ClientSyncRegistryEntry>;

/** Replicated to every window: a pick or a link made in one shows in all. */
export const REPO_ICON_REPLICATION = { userRepoIcons: "shared", projectRepoLinks: "shared" } as const;
