// Code changes as objects, chg-N (docs/architecture/changes.md CH6, CH13, CH16), registered in CLIENT_SYNC_REGISTRY by
// spread (store/clientSyncRegistry.ts). "changes*" keys belong to the daily edition.
//
// `codeChanges` is the one home of every field a change's record holds, whichever query sent it: the workspace's list, a
// task's or a session's changes, a finished page, or one change's own read. A delta: the list is a window (every open
// change and the ones that moved last), so what it leaves out is judged by its feeder (hooks/useCodeChanges).
// `codeChangeDetails` is what only `codeChanges.get` returns (its runs, pull request, writers, notes, reach), keyed by the
// change's id, for the changes a page or a pill opened: lib/changes/record splits the answer and lays the two back
// together. Capped while the window lives, like every detail collection (lib/detailRows).
// `codeChangeStanding` is where a workspace's listed changes stand, one row a workspace keyed by it, each answer whole. Not
// persisted: a run and a deploy move by themselves, so it speaks only while the page that asked keeps it live
// (hooks/useCodeChanges useChangeStandings).
import { CODE_CHANGE_JOINED_FIELDS, codeChangeReserved } from "../lib/changes/record";
import type { ClientSyncRegistryEntry } from "./clientSyncRegistry";

export const CODE_CHANGE_SYNC_COLLECTIONS = {
  codeChanges: {
    persistence: { kind: "collection", key: "codeChanges" },
    indexes: "_id, workspace",
    hydration: { phase: "deferred" },
    sync: { isDelta: true, deepFields: ["landed_shas"] },
    localFirst: true,
    listed: (row: any) => !codeChangeReserved(row),
    feeds: ["codeChanges.list", "codeChanges.forTask", "codeChanges.forConversation", "codeChanges.finished"],
  },
  codeChangeDetails: {
    persistence: { kind: "collection", key: "codeChangeDetails" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, deepFields: CODE_CHANGE_JOINED_FIELDS },
    // Its share link is the one field a person writes here.
    localFirst: true,
    feeds: ["codeChanges.get"],
  },
  codeChangeStanding: {
    sync: { isDelta: true, deepFields: ["changes"] },
    feeds: ["codeChanges.standing"],
  },
} as const satisfies Record<string, ClientSyncRegistryEntry>;

/** The list replicates from the sync host; each window reads and holds the details it shows. */
export const CODE_CHANGE_REPLICATION = {
  codeChanges: "shared",
  codeChangeDetails: "local",
  codeChangeStanding: "local",
} as const;
