// What an opened task's page reads beside the task itself, registered in CLIENT_SYNC_REGISTRY by spread
// (store/clientSyncRegistry.ts), kept here to hold that file under its size.
import type { ClientSyncRegistryEntry } from "./clientSyncRegistry";

export const TASK_SHEPHERD_SYNC_COLLECTIONS = {
  // Task evidence (the-line.md L6): the one object taskEvidence.get computes
  // for a task (pages by station, docs, images, files, PR, verdict), one row
  // per task viewed, keyed by the task's Convex id. Delta: each task page
  // feeds its own row and must not evict the others.
  taskEvidence: {
    persistence: { kind: "collection", key: "taskEvidence" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["taskEvidence.get"],
  },
  // A task's Shepherd line (convex/taskShepherd.ts forTask): whether a session hears the answer on the task, and the
  // line's state, one row per task, keyed by the task's Convex id. Delta, for the same reason.
  taskShepherds: {
    persistence: { kind: "collection", key: "taskShepherds" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["taskShepherd.forTask"],
  },
} as const satisfies Record<string, ClientSyncRegistryEntry>;
