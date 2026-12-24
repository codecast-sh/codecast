// A task's Shepherd line (convex/taskShepherd.ts forTask), registered in CLIENT_SYNC_REGISTRY by spread
// (store/clientSyncRegistry.ts): whether a session hears the answer on the task, and the line's state, one row per
// task, keyed by the task's Convex id. Delta: each task page feeds its own row and must not evict the others.
import type { ClientSyncRegistryEntry } from "./clientSyncRegistry";

export const TASK_SHEPHERD_SYNC_COLLECTIONS = {
  taskShepherds: {
    persistence: { kind: "collection", key: "taskShepherds" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["taskShepherd.forTask"],
  },
} as const satisfies Record<string, ClientSyncRegistryEntry>;
