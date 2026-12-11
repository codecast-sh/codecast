import { v } from "convex/values";

/**
 * The two queues a session can wait in before it starts, spread into the
 * conversations and devices tables (schema.ts).
 */

/** Spread into the conversations table. */
export const subagentFleetFields = {
  // The subagent fleet (subagentFleet.ts, shared/contracts/subagentFleet):
  // a `cast spawn --subagent` row waits for a slot ("queued"); once it
  // starts, its slot is a subagent_slots row and these fields are cleared.
  // "running" is only on rows that took a slot before that table existed. `subagent_slot_at` orders the queue, `subagent_slot_device` is
  // the machine it counts against, `subagent_caps` the limits it was
  // spawned under, and `subagent_queued_start` the start a queued row runs
  // when a slot frees.
  subagent_slot: v.optional(v.union(v.literal("running"), v.literal("queued"))),
  subagent_slot_at: v.optional(v.number()),
  subagent_slot_device: v.optional(v.string()),
  subagent_caps: v.optional(v.object({ per_session: v.number(), per_machine: v.number() })),
  subagent_queued_start: v.optional(v.any()),
};

/** Spread into the conversations table; read through its by_user_start_queue index. */
export const startQueueFields = {
  // The work queue (workQueue.ts, shared/contracts/workQueue): present only
  // while a brand-new session waits for a machine with room. The key orders
  // the queue (rank × 1e13 + queued_at; a drag sets the midpoint of its new
  // neighbours); `start_queue` holds when it queued, its frozen rank, the
  // machine it was pinned to, the enqueueStartSession opts the drain
  // starts it with, and whether a person dragged it (`moved`): until then
  // its rank follows its priority (lib/startQueueRank rerankQueued).
  start_queue_key: v.optional(v.number()),
  start_queue: v.optional(v.object({
    at: v.number(),
    rank: v.union(v.number(), v.null()),
    device: v.union(v.string(), v.null()),
    start: v.any(),
    moved: v.optional(v.boolean()),
  })),
};

/** Spread into the devices table. */
export const deviceStartQueueFields = {
  // When the work queue last started a session here (workQueue.ts): the
  // machine takes no other queued start for QUEUE_START_SPACING_MS.
  queue_started_at: v.optional(v.number()),
};
