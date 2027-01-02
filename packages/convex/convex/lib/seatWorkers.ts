import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { goesDownWithLead, NESTED_GROUP_SCAN } from "@codecast/shared/contracts/closeCascade";
import { finishedByRow } from "./closeAside";
import { sharedOwnersReads, withOwnersAudit } from "./ownersAudit";

/** A role's seat moved from `fromId` to `to`: the workers still running under
 *  the old seat nest under the new one, before the old one is killed. A kill
 *  takes every nested session with it, and a worker that outlived one would
 *  fall to the person who started it, so leads used to make that person an
 *  owner of each worker to save it, which filled their inbox (jx71h0y).
 *
 *  A worker that runs inside the old seat or is on its team ends with it
 *  (goesDownWithLead). One that finished stays as the old seat's history, one a
 *  person took over stays theirs, and a seat another person's account runs
 *  takes none: a worker reports only to a lead on its own account
 *  (workerSettle). It reads as far down as the kill does (NESTED_GROUP_SCAN
 *  sessions left behind), so no older worker slides into the kill's reach. */
export async function carryWorkers(ctx: any, actor: Id<"users">, fromId: Id<"conversations">, to: any): Promise<number> {
  const from = await ctx.db.get(fromId);
  if (!from || String(from.user_id) !== String(to.user_id)) return 0;
  const now = Date.now();
  const moving: any[] = [];
  let left = 0;
  for await (const child of ctx.db.query("conversations").withIndex("by_parent_conversation_id", (q: any) => q.eq("parent_conversation_id", fromId)).order("desc")) {
    const stays = String(child._id) === String(to._id) || child.inbox_killed_at || child.parent_released_at != null || goesDownWithLead(child) || finishedByRow(child, now);
    if (!stays) moving.push(child);
    else if (++left >= NESTED_GROUP_SCAN) break;
  }
  const shared = sharedOwnersReads(ctx);
  for (const child of moving) {
    // What it told the old seat the new one has not heard, so it is told again.
    // A start its machine refused keeps its note: nothing else records it.
    const told = !!child.hand_wake_notified_key && !!child.message_count;
    await withOwnersAudit(ctx, child, { user_id: actor }, "seat_moved", () =>
      ctx.db.patch(child._id, { parent_conversation_id: to._id, ...(told ? { hand_wake_notified_key: undefined } : {}) }),
    { rowsUnchanged: true, ownersModel: await shared.ownersModel(child), read: shared.read });
    if (told) await ctx.scheduler?.runAfter(0, internal.workerSettle.tellParent, { conversation_id: child._id });
  }
  return moving.length;
}
