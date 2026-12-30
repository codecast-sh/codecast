// Lifecycle reads exclude finished history at the index, before rows are loaded.
import type { Doc, Id } from "../_generated/dataModel";

export const LIVE_TRIGGER_STATUSES = ["scheduled", "running", "paused"] as const;

export async function liveTasksOf(ctx: { db: any }, conversationId: Id<"conversations">, link: "originating_conversation_id" | "created_by_conversation_id" = "originating_conversation_id"): Promise<Doc<"agent_tasks">[]> {
  const index = link === "originating_conversation_id" ? "by_origin_status" : "by_creator_status_origin";
  const rows: Doc<"agent_tasks">[] = [];
  for (const status of LIVE_TRIGGER_STATUSES) {
    rows.push(...await ctx.db.query("agent_tasks").withIndex(index, (q: any) => q.eq(link, conversationId).eq("status", status)).collect());
  }
  return rows.sort((a, b) => a._creationTime - b._creationTime);
}

// A role's own stopped routines still count: a person's cancel must not be
// replaced by a newly armed routine. Other finished triggers stay history.
export async function seatTasksOf(ctx: { db: any }, conversationId: Id<"conversations">, roleId: Id<"org_roles">): Promise<Doc<"agent_tasks">[]> {
  const live = await liveTasksOf(ctx, conversationId);
  const own: Doc<"agent_tasks">[] = await ctx.db.query("agent_tasks")
    .withIndex("by_origin_role", (q: any) => q.eq("originating_conversation_id", conversationId).eq("role_id", roleId)).collect();
  return [...new Map([...live, ...own].map((t) => [String(t._id), t])).values()].sort((a, b) => a._creationTime - b._creationTime);
}
