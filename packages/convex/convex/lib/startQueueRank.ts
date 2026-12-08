// A queued session's rank (workQueue.ts): its priority's position among its
// owner's active priorities in its workspace. A leaf, so lib/priorityLinks can
// re-rank a queued row when its priority is linked without reaching the queue's
// function module.
import type { Doc, Id } from "../_generated/dataModel";
import { queueKey } from "@codecast/shared/contracts";
import { activeGroup, positionsOf, type GroupRead } from "./priorityGroup";

type Ctx = { db: any };

/** The priority a session's rank comes from: its own, else (a worker with none) its parent's. */
export async function rankPriorityId(ctx: Ctx, conv: Doc<"conversations">): Promise<Id<"priorities"> | undefined> {
  if (conv.priority_id || !conv.parent_conversation_id) return conv.priority_id;
  return (await ctx.db.get(conv.parent_conversation_id))?.priority_id;
}

/** A priority's rank: its position among its owner's active priorities in its workspace. Null when it is not active. */
export async function priorityRank(ctx: Ctx, priorityId: Id<"priorities">, readGroup: GroupRead = activeGroup): Promise<number | null> {
  const p: Doc<"priorities"> | null = await ctx.db.get(priorityId);
  if (!p || p.status !== "active") return null;
  return positionsOf(await readGroup(ctx, p.user_id, p.workspace)).get(String(p._id)) ?? null;
}

/** A session's rank; a worker with no priority of its own takes its parent's. Null when it has none (or the priority is not active). */
export async function startRank(ctx: Ctx, conv: Doc<"conversations">): Promise<number | null> {
  const priorityId = await rankPriorityId(ctx, conv);
  return priorityId ? priorityRank(ctx, priorityId) : null;
}

/**
 * The rank follows the session's priority until someone drags the row: a
 * queued row that was never moved takes its new rank and the key it gives,
 * from when it queued. A dragged row keeps the place it was given.
 */
export async function rerankQueued(ctx: Ctx, id: Id<"conversations">): Promise<void> {
  const conv: Doc<"conversations"> | null = await ctx.db.get(id);
  if (!conv?.start_queue || conv.start_queue_key === undefined || conv.start_queue.moved) return;
  const rank = await startRank(ctx, conv);
  await ctx.db.patch(id, { start_queue_key: queueKey(rank, conv.start_queue.at), start_queue: { ...conv.start_queue, rank } });
}
