// The two collections the plan review's Changes view reads (lib/planRoundDiff, docs/architecture/plan-review.md P9),
// registered in CLIENT_SYNC_REGISTRY by spread (store/clientSyncRegistry.ts), kept here to hold that file under its size.
import type { ClientSyncRegistryEntry } from "./clientSyncRegistry";

export const PLAN_REVIEW_SYNC_COLLECTIONS = {
  // The text of one earlier round (reviewNotes.planRoundOf), keyed `<plan>:<round>`. A round's text never changes, so a
  // row is fetched once and kept: the feeder skips its query while the row is held. A row exists only for a round a
  // plan's page compared against, capped like the detail collections (lib/detailRows) and pinned while it is on screen.
  planRounds: {
    persistence: { kind: "collection", key: "planRounds" },
    hydration: { phase: "deferred" },
    localFirst: false,
    sync: { isDelta: true },
    feeds: ["reviewNotes.planRoundOf"],
  },
  // The viewer's own notes already sent with an answer, from the plan's review state (reviewNotes.planReviewState), keyed
  // by the note's client id. A sent note never changes. They are what the Changes view shows beside their blocks, and
  // they are never in the review rail, so nothing sends them again. Each answer is complete for the plan it was asked about.
  planSentNotes: {
    persistence: { kind: "collection", key: "planSentNotes" },
    hydration: { phase: "deferred" },
    localFirst: false,
    sync: { isDelta: true },
    feeds: ["reviewNotes.planReviewState"],
  },
} as const satisfies Record<string, ClientSyncRegistryEntry>;

/** A round's text and the sent notes are read by the window that shows them: nothing replicates. */
export const PLAN_REVIEW_REPLICATION = { planRounds: "local", planSentNotes: "local" } as const;
