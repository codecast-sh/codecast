// What outside a session points at it (lib/temporaryTables.ts TEMPORARY_TRACES). A temporary session with
// any of these is permanent: nothing may ever point at a deleted session. The write paths that create
// a pointer call makePermanent themselves (lib/accessKeys.ts); this is the net that finds what an index can
// find, run by the sweep before it expires a session and again by the delete as its last check.
import type { Doc } from "../_generated/dataModel";
import type { PermanentReason } from "./accessKeys";

type Ctx = { db: any };

const first = async (ctx: Ctx, table: string, index: string, field: string, value: unknown): Promise<any | null> =>
  (await ctx.db.query(table).withIndex(index, (q: any) => q.eq(field, value)).first()) ?? null;

const ARMED = new Set(["scheduled", "running", "paused"]);
const QUEUED = ["pending", "injected", "held"];

/** Every session id the conversation has held, current first. */
export function sessionIdsOf(conv: { session_id?: string }, extra: ReadonlyArray<string | undefined> = []): string[] {
  return [...new Set([conv.session_id, ...extra].filter((s): s is string => !!s))];
}

/** Someone besides the runner can reach the session: another person's owner row, a team owning it, a different
 *  owner on the row, a read grant (an @mention, a bring-in) or a guest of its share link. Each is a person who would
 *  find the session gone, so it is permanent. Indexed, so the sweep and the delete's last check both run it. */
async function teammateTrace(ctx: Ctx, conv: Doc<"conversations">): Promise<boolean> {
  const id = conv._id;
  if (conv.owner_user_id && String(conv.owner_user_id) !== String(conv.user_id)) return true;
  const owners = await ctx.db.query("session_owners").withIndex("by_conversation", (q: any) => q.eq("conversation_id", id)).take(20);
  if (owners.some((o: any) => String(o.user_id) !== String(conv.user_id))) return true;
  if (await first(ctx, "session_team_owners", "by_conversation", "conversation_id", id)) return true;
  const grants = await ctx.db.query("conversation_read_grants").withIndex("by_conversation_user", (q: any) => q.eq("conversation_id", id)).take(20);
  if (grants.some((g: any) => String(g.user_id) !== String(conv.user_id))) return true;
  return !!(await ctx.db.query("session_guests").withIndex("by_conversation_created", (q: any) => q.eq("conversation_id", id)).first());
}

export async function traceOf(ctx: Ctx, conv: Doc<"conversations">, earlierSessionIds: ReadonlyArray<string> = []): Promise<PermanentReason | null> {
  const id = conv._id;
  if (await teammateTrace(ctx, conv)) return "teammate";
  const child = await first(ctx, "conversations", "by_parent_conversation_id", "parent_conversation_id", id);
  if (child) return child.is_subagent ? "subagent" : "child_session";
  if (await first(ctx, "conversations", "by_spawned_by", "spawned_by_conversation_id", id)) return "child_session";
  if (await first(ctx, "conversations", "by_handed_off_from", "handed_off_from_conversation_id", id)) return "child_session";
  if (await first(ctx, "conversations", "by_forked_from", "forked_from", id)) return "fork";
  if (await first(ctx, "workflow_runs", "by_spawner", "spawner_conversation_id", id)) return "child_session";
  if (await first(ctx, "tasks", "by_created_from_conversation", "created_from_conversation", id)) return "task";
  if (await first(ctx, "tasks", "by_first_linked_conversation", "first_linked_conversation", id)) return "task";
  if (await first(ctx, "agent_tasks", "by_created_by_conversation", "created_by_conversation_id", id)) return "task";
  const originated = await ctx.db.query("agent_tasks").withIndex("by_originating_conversation", (q: any) => q.eq("originating_conversation_id", id)).take(50);
  if (originated.length) return originated.some((t: any) => ARMED.has(t.status)) ? "schedule" : "task";
  if (await first(ctx, "plans", "by_created_from_conversation_id", "created_from_conversation_id", id)) return "plan";
  if (await first(ctx, "docs", "by_conversation_id", "conversation_id", id)) return "doc";
  if (await first(ctx, "docs", "by_first_linked_conversation", "first_linked_conversation", id)) return "doc";
  if (await first(ctx, "artifacts", "by_session_conversation", "session_conversation_id", id)) return "page";
  if (conv.share_token || (await first(ctx, "collab_grants", "by_conversation", "conversation_id", id))) return "share";
  if (conv.is_private === false || (conv.team_visibility && conv.team_visibility !== "private")) return "share";
  if (await first(ctx, "commits", "by_conversation_id", "conversation_id", id)) return "commit";
  const link = await first(ctx, "entity_conversations", "by_conversation", "conversation_id", id);
  if (link) return link.entity_type === "plan" ? "plan" : "task";
  if (await first(ctx, "pull_request_sessions", "by_conversation", "conversation_id", id)) return "pull_request";
  if (await first(ctx, "pull_requests", "by_shepherd_conversation", "shepherd_conversation_id", id)) return "pull_request";
  if (await first(ctx, "projects", "by_default_session", "default_session_id", id)) return "project";
  if (await first(ctx, "pending_messages", "by_from_conversation", "from_conversation_id", id)) return "message";
  for (const status of QUEUED) {
    if (await ctx.db.query("pending_messages").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", id).eq("status", status)).first()) return "queued";
  }
  for (const sid of sessionIdsOf(conv, earlierSessionIds)) {
    if (await first(ctx, "chat_messages", "by_origin_session_status", "origin_session_id", sid)) return "chat";
  }
  if (await first(ctx, "conversations", "by_restored_from", "restored_from_conversation_id", String(id))) return "fork";
  return null;
}
