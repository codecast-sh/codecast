import { Id } from "../_generated/dataModel";

const EXTRA_SESSION_LIMIT = 50;
export const DEVICE_READ_LIMIT = 200;

// When the device read came back full, the oldest pending row of each of up to 50 sessions it did not reach, walking
// the conversation index around the sessions it did, so one busy session does not hide the rest. The walk starts past
// `after` (the last session the previous read reached) and wraps to the bottom: held sessions keep their rows pending,
// so a walk that always started at the bottom gave the same 50 of them every slot on every read.
export async function oldestRowOfOtherSessions(ctx: any, ownerUserId: Id<"users">, deviceId: string, deviceRows: any[], after?: Id<"conversations">): Promise<any[]> {
  const skip = Array.from(new Set<Id<"conversations">>(deviceRows.map((row: any) => row.conversation_id))).sort();
  const extra: any[] = [];
  const passes: [Id<"conversations"> | undefined, Id<"conversations"> | undefined][] = after === undefined ? [[undefined, undefined]] : [[after, undefined], [undefined, after]];
  for (const [from, to] of passes) {
    let lower = from;
    // The wrapped pass ends at `after` itself, unless the device read already holds that session.
    const last = to !== undefined && !skip.includes(to) ? { id: to, inclusive: true } : { id: to, inclusive: false };
    for (const upper of [...skip.filter((id) => (from === undefined || id > from) && (to === undefined || id < to)).map((id) => ({ id, inclusive: false })), last]) {
      while (extra.length < EXTRA_SESSION_LIMIT) {
        const row = await ctx.db.query("pending_messages").withIndex("by_owner_status_device_conversation", (q: any) => {
          let range = q.eq("owner_user_id", ownerUserId).eq("status", "pending").eq("target_device_id", deviceId);
          if (lower !== undefined) range = range.gt("conversation_id", lower);
          if (upper.id !== undefined) range = upper.inclusive ? range.lte("conversation_id", upper.id) : range.lt("conversation_id", upper.id);
          return range;
        }).first();
        if (!row) break;
        extra.push(row);
        lower = row.conversation_id;
      }
      if (extra.length === EXTRA_SESSION_LIMIT) return extra;
      lower = upper.id;
    }
  }
  return extra;
}
