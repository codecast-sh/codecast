import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { adoptedByClose, goesDownWithLead, NESTED_GROUP_SCAN } from "@codecast/shared/contracts/closeCascade";
import { finishedByRow, nestedGroupOf } from "./closeAside";
import { sharedOwnersReads, withOwnersAudit } from "./ownersAudit";

// Each move costs tens of index reads (the owners audit, the row's write
// hooks), so a seat with a few hundred workers would pass Convex's 4096-read
// cap inside the restart itself. The first batch moves there, the rest in
// scheduled batches, as a hide's cascade does (cleanup.ts CASCADE_BATCH).
const SEAT_MOVE_BATCH = 20;

/** Whether this child of the old seat goes on under the new one. One that runs
 *  inside the old seat or is on its team ends with it (goesDownWithLead), one
 *  that finished stays as the old seat's history, and one a person took over
 *  stays theirs. A release stamped with the old seat's own end
 *  (releaseDeadParentChildren) is no person's, so that worker still moves. */
function movesWithSeat(child: any, from: any, toId: unknown, now: number): boolean {
  if (String(child._id) === String(toId) || child.inbox_killed_at) return false;
  if (child.parent_released_at != null && child.parent_released_at !== from.inbox_killed_at) return false;
  return !goesDownWithLead(child) && !finishedByRow(child, now);
}

/** A role's seat moved from `fromId` to `to`: the workers still running under
 *  the old seat nest under the new one, before the old one is killed. A kill
 *  takes every nested session with it, and a worker that outlived one would
 *  fall to the person who started it, so leads used to make that person an
 *  owner of each worker to save it, which filled their inbox (jx71h0y).
 *
 *  Moves one batch and schedules the next. Returns the workers that wait for a
 *  later batch, for the old seat's kill to leave running (killConversation's
 *  `spare`).
 *
 *  A seat another person's account runs takes none: a worker reports only to a
 *  lead on its own account (workerSettle). It reads as far down as the kill
 *  does (NESTED_GROUP_SCAN sessions left behind), so no older worker slides
 *  into the kill's reach. */
export async function carryWorkers(ctx: any, actor: Id<"users">, roleId: Id<"org_roles">, fromId: Id<"conversations">, to: any): Promise<ReadonlySet<string>> {
  const from = await ctx.db.get(fromId);
  if (!from || String(from.user_id) !== String(to.user_id)) return new Set();
  const now = Date.now();
  const moving: any[] = [];
  let left = 0;
  let more = false;
  for await (const child of ctx.db.query("conversations").withIndex("by_parent_conversation_id", (q: any) => q.eq("parent_conversation_id", fromId)).order("desc")) {
    if (!movesWithSeat(child, from, to._id, now)) {
      if (++left >= NESTED_GROUP_SCAN) break;
    } else if (moving.length < SEAT_MOVE_BATCH) moving.push(child);
    else {
      more = true;
      break;
    }
  }
  const shared = sharedOwnersReads(ctx);
  for (const child of moving) {
    // What it told the old seat the new one has not heard, so it is told again.
    // A start its machine refused keeps its note: nothing else records it.
    const told = !!child.hand_wake_notified_key && !!child.message_count;
    await withOwnersAudit(ctx, child, { user_id: actor }, "seat_moved", () =>
      ctx.db.patch(child._id, {
        parent_conversation_id: to._id,
        ...(told ? { hand_wake_notified_key: undefined } : {}),
        ...(child.parent_released_at != null ? { parent_released_at: undefined } : {}),
        // A close of the old seat stood it as a card of its own; it has a lead again.
        ...(adoptedByClose(child, from.inbox_closed_at) ? { inbox_adopted_at: undefined } : {}),
      }),
    { rowsUnchanged: true, ownersModel: await shared.ownersModel(child), read: shared.read });
    if (told) await ctx.scheduler?.runAfter(0, internal.workerSettle.tellParent, { conversation_id: child._id });
  }
  if (!more) return new Set();
  await ctx.scheduler.runAfter(0, internal.orgRoles.carryMoreWorkers, { actor, role_id: roleId, from: fromId });
  return new Set((await nestedGroupOf(ctx, from)).filter((c) => movesWithSeat(c, from, to._id, now)).map((c) => String(c._id)));
}
