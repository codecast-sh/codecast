import { formatScheduledTask, isClosedSession } from "@codecast/shared/contracts";
import type { Doc, Id } from "../_generated/dataModel";
import { parseArgs, recentCommands } from "../cloudPlacement";
import { enqueuePendingMessage } from "../pendingMessages";

const REPLACES_START = new Set(["start_session", "kill_session", "resume_session", "move_to_device", "cloud_spawn"]);
type Seed =Omit<NonNullable<Doc<"conversations">["cloud_seed"]>, "at">;

/**
 * What a session started straight on a host began from (cli freshStart.ts). The fetch before it can take over a minute, so
 * the report counts only for the start it names: that start went to the machine which still owns the row, nothing has
 * restarted, moved or stopped the session since, and nobody closed it. `old` says its code is old. It goes along with the
 * message the start is for, or waits for the next one, and never starts a turn of its own.
 */
export async function recordStartBase(ctx: { db: any }, userId: Id<"users">, report: { conversationId: Id<"conversations">; commandId: Id<"daemon_commands">; seed?: Seed; old?: string }): Promise<boolean> {
  const conv: Doc<"conversations"> | null = await ctx.db.get(report.conversationId);
  const start: Doc<"daemon_commands"> | null = await ctx.db.get(report.commandId);
  if (!conv || conv.user_id !== userId || conv.inbox_killed_at || isClosedSession(conv) || conv.cloud_placement === "pending") return false;
  const ours = (c: Doc<"daemon_commands">) => parseArgs(c).conversation_id === conv._id;
  if (start?.command !== "start_session" || start.user_id !== userId || !ours(start)) return false;
  if (!start.target_device_id || start.target_device_id !== conv.owner_device_id) return false;
  if ((await recentCommands(ctx, userId, Date.now())).some((c) => REPLACES_START.has(c.command) && c._id !== start._id && c.created_at >= start.created_at && ours(c))) return false;

  if (report.seed) await ctx.db.patch(conv._id, { cloud_seed: { ...report.seed, at: Date.now() } });
  if (report.old) {
    const note = await enqueuePendingMessage(ctx, conv, userId, {
      content: formatScheduledTask({ title: "This session's code is old", body: report.old.slice(0, 1000) }),
      client_id: `old-code:${start._id}`,
      hold: true,
    });
    const waiting = await ctx.db.query("pending_messages")
      .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conv._id).eq("status", "pending")).first();
    if (waiting) await ctx.db.patch(note, { status: "pending" });
  }
  return true;
}
