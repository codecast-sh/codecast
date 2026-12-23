// Whether an agent runs a conversation on some machine now. What a machine says of a start it could not make is stale,
// or another machine's, once one does.
import type { Id } from "../_generated/dataModel";

const RUNNING_MS = 2 * 60_000;

export async function sessionRunning(ctx: { db: any }, conversationId: Id<"conversations">, now: number): Promise<boolean> {
  const sessions = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conversationId)).collect();
  return sessions.some((s: any) => now - (s.last_heartbeat ?? 0) < RUNNING_MS);
}
