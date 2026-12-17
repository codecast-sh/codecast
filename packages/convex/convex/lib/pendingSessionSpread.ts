import { Id } from "../_generated/dataModel";

const EXTRA_SESSION_LIMIT = 50;

// When the device read came back full, the oldest pending row of each of up to 50 sessions
// it did not reach, walking the conversation index around the sessions it did, so one busy
// session does not hide the rest.
export async function oldestRowOfOtherSessions(ctx: any, ownerUserId: Id<"users">, deviceId: string, deviceRows: any[]): Promise<any[]> {
  const sessions = new Set<Id<"conversations">>(deviceRows.map((row: any) => row.conversation_id));
  const extra: any[] = [];
  if (sessions.size >= deviceRows.length) return extra;
  let lower: Id<"conversations"> | undefined;
  for (const upper of [...Array.from(sessions).sort(), undefined]) {
    while (extra.length < EXTRA_SESSION_LIMIT) {
      const row = await ctx.db.query("pending_messages").withIndex("by_owner_status_device_conversation", (q: any) => {
        let range = q.eq("owner_user_id", ownerUserId).eq("status", "pending").eq("target_device_id", deviceId);
        if (lower !== undefined) range = range.gt("conversation_id", lower);
        if (upper !== undefined) range = range.lt("conversation_id", upper);
        return range;
      }).first();
      if (!row) break;
      extra.push(row);
      lower = row.conversation_id;
    }
    if (extra.length === EXTRA_SESSION_LIMIT) break;
    lower = upper;
  }
  return extra;
}
