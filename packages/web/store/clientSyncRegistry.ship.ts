// The Deploys page's Shipping collections, registered in CLIENT_SYNC_REGISTRY by spread (store/clientSyncRegistry.ts),
// kept here to hold that file under its size.
import type { ClientSyncRegistryEntry } from "./clientSyncRegistry";

export const SHIP_SYNC_COLLECTIONS = {
  // A team's Ship runs on their way to main (workflow_runs.shippingRuns `runs`),
  // one row per run with its workspace: the Deploys page's Shipping column. Each
  // answer is the team's whole set (hooks/useSyncShipping prunes the rest).
  shippingRuns: {
    persistence: { kind: "collection", key: "shippingRuns" },
    hydration: { phase: "deferred" },
    indexes: "_id, workspace",
    // Every field of a run that is not a plain value: most change with no `updated_at`, being read from its task, its
    // decision or the lease line, and the merge keeps the old one of any not named here.
    sync: { isDelta: true, deepFields: ["node_statuses", "pr", "waiting_on_session", "lease_place", "holds", "ask", "review", "ci_verdict", "review_verdict", "check_verdict", "station_rebases", "merge"] },
    feeds: ["workflow_runs.shippingRuns"],
  },
  // Who pressed Ship on each of a team's recent change runs, merged ones
  // included (workflow_runs.shippingRuns `shippers`), keyed by the run's id:
  // what the Deploys page credits a commit to. Fed beside shippingRuns.
  shippingShippers: {
    persistence: { kind: "collection", key: "shippingShippers" },
    hydration: { phase: "deferred" },
    indexes: "_id, workspace",
    sync: { isDelta: true },
    feeds: ["workflow_runs.shippingRuns"],
  },
  // What the Deploys page asks for once a minute while it is on screen (lib/deploys/readings): a workspace's runs' signs
  // of life (shipStatus.shipPulse) and a repository's merge queue (shipStatus.shipQueue). Not persisted: a reading speaks of
  // now for five minutes, so one from before a reload is nearly always too old to draw. No `feeds` entry, as livePresence.
  shipReadings: {
    sync: { isDelta: true, deepFields: ["pulse", "queue"] },
  },
} satisfies Record<string, ClientSyncRegistryEntry>;
