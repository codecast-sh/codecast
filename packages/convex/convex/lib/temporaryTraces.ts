// What outside a session points at it (lib/temporaryTables.ts TEMPORARY_TRACES). A temporary session with
// any of these is permanent: nothing may ever point at a deleted session. The write paths that create
// a pointer call makePermanent themselves (lib/accessKeys.ts); this is the net that finds what an index can
// find, run by the sweep before it expires a session and again by the delete as its last check.
import type { Doc } from "../_generated/dataModel";
import type { PermanentReason } from "./accessKeys";

type Ctx = { db: any };

const first = async (ctx: Ctx, table: string, index: string, field: string, value: unknown): Promise<any | null> =>
  (await ctx.db.query(table).withIndex(index, (q: any) => q.eq(field, value)).first()) ?? null;

/** A review note that names the session and was written elsewhere. A note of the session's own (a quote of its reply sent back
 *  into it) goes with the session (lib/conversationRows), so it is no pointer. */
const fromElsewhere = async (ctx: Ctx, index: string, field: string, id: unknown): Promise<boolean> =>
  !!(await ctx.db.query("review_comments").withIndex(index, (q: any) => q.eq(field, id)).filter((q: any) => q.neq(q.field("conversation_id"), id)).first());

const ARMED = new Set(["scheduled", "running", "paused"]);
const QUEUED = ["pending", "injected", "held"];
// Every status of a decision card but "suggested", a retired status only old rows hold: those were derived from the session
// with no inbox row, so they are no trace and go with it (lib/temporaryPurge).
const CARD_STATUSES = ["pending", "answered", "dismissed", "withdrawn", "checking"];

/** Every session id the conversation has held, current first. */
export function sessionIdsOf(conv: { session_id?: string }, extra: ReadonlyArray<string | undefined> = []): string[] {
  return [...new Set([conv.session_id, ...extra].filter((s): s is string => !!s))];
}

/** Someone besides the runner can reach the session: another person's owner row, a team owning it, a different
 *  owner on the row, a read grant (an @mention, a bring-in), a guest of its share link or another person's subscription to
 *  it (the owner's own is purged with the session, lib/temporaryPurge). Each is a person who would
 *  find the session gone, so it is permanent. Indexed, so the sweep and the delete's last check both run it. */
export async function teammateTrace(ctx: Ctx, conv: Doc<"conversations">): Promise<boolean> {
  const id = conv._id;
  if (conv.owner_user_id && String(conv.owner_user_id) !== String(conv.user_id)) return true;
  const owners = await ctx.db.query("session_owners").withIndex("by_conversation", (q: any) => q.eq("conversation_id", id)).take(20);
  if (owners.some((o: any) => String(o.user_id) !== String(conv.user_id))) return true;
  if (await first(ctx, "session_team_owners", "by_conversation", "conversation_id", id)) return true;
  const grants = await ctx.db.query("conversation_read_grants").withIndex("by_conversation_user", (q: any) => q.eq("conversation_id", id)).take(20);
  if (grants.some((g: any) => String(g.user_id) !== String(conv.user_id))) return true;
  if (await ctx.db.query("session_guests").withIndex("by_conversation_created", (q: any) => q.eq("conversation_id", id)).first()) return true;
  // Someone else who follows it (watching, commenting, mentioned) would see it vanish from their list: the owner's own row is the owner's.
  const follows = await ctx.db.query("entity_subscriptions").withIndex("by_entity", (q: any) => q.eq("entity_type", "conversation").eq("entity_id", String(id))).take(20);
  return follows.some((s: any) => String(s.user_id) !== String(conv.user_id));
}

/** The session can be read beyond its runner through its own settings: a share link, a team that sees it (a session
 *  of a team that is not private is visible to it), a public flag or a collaborator. Marking refuses such a session.
 *  A legacy row with a team and no `is_private` is not private: it counts as shared, so it is refused, and a session with
 *  neither a team nor the flag is private by default. */
export async function shareTrace(ctx: Ctx, conv: Doc<"conversations">): Promise<boolean> {
  if (conv.share_token || (await first(ctx, "collab_grants", "by_conversation", "conversation_id", conv._id))) return true;
  return conv.is_private === false || (!!conv.team_id && !conv.is_private) || (!!conv.team_visibility && conv.team_visibility !== "private");
}

/** A seat: the session is a role's or an anchor's standing session, or a priority's own. Something outside still points
 *  at it (anchors, org_roles, priorities), and an idle seat would otherwise expire and be deleted under them. */
async function seatTrace(ctx: Ctx, conv: Doc<"conversations">): Promise<PermanentReason | null> {
  if (conv.persistent || conv.standing_role_id || conv.anchor_id) return "seat";
  const priority = conv.priority_id ? await ctx.db.get(conv.priority_id) : null;
  return priority && String(priority.session_id ?? "") === String(conv._id) ? "priority" : null;
}

export async function traceOf(ctx: Ctx, conv: Doc<"conversations">, earlierSessionIds: ReadonlyArray<string> = []): Promise<PermanentReason | null> {
  const id = conv._id;
  // A row that stored the session's id where no index reaches said so on the session itself (nameOutside).
  if (conv.named_outside) return conv.named_outside as PermanentReason;
  if (await teammateTrace(ctx, conv)) return "teammate";
  const seat = await seatTrace(ctx, conv);
  if (seat) return seat;
  const child = await first(ctx, "conversations", "by_parent_conversation_id", "parent_conversation_id", id);
  if (child) return child.is_subagent ? "subagent" : "child_session";
  if (await first(ctx, "conversations", "by_spawned_by", "spawned_by_conversation_id", id)) return "child_session";
  if (await first(ctx, "conversations", "by_handed_off_from", "handed_off_from_conversation_id", id)) return "child_session";
  if (await first(ctx, "conversations", "by_forked_from", "forked_from", id)) return "fork";
  // Pointers the other way: what this row's own fields say about who points at it. A session another one handed off to is
  // pointed at by the source's handed_off_to_conversation_id, one forked from a comment by that comment's fork_conversation_id,
  // and one that belongs to a workflow run by the run's node, primary and waiting-on fields.
  if (conv.handed_off_from_conversation_id) return "child_session";
  if (conv.comment_fork_parent) return "fork";
  if (conv.workflow_run_id) return "workflow";
  if (await first(ctx, "workflow_runs", "by_spawner", "spawner_conversation_id", id)) return "child_session";
  if (await first(ctx, "workflow_runs", "by_subject_status", "subject_conversation_id", id)) return "child_session";
  if (await first(ctx, "event_groups", "by_fix_conversation", "fix_conversation_id", id)) return "task";
  if (await first(ctx, "task_shepherds", "by_conversation", "conversation_id", id)) return "task";
  if (await first(ctx, "tasks", "by_created_from_conversation", "created_from_conversation", id)) return "task";
  if (await first(ctx, "tasks", "by_first_linked_conversation", "first_linked_conversation", id)) return "task";
  if (await first(ctx, "agent_tasks", "by_created_by_conversation", "created_by_conversation_id", id)) return "task";
  const originated = await ctx.db.query("agent_tasks").withIndex("by_originating_conversation", (q: any) => q.eq("originating_conversation_id", id)).take(50);
  if (originated.length) return originated.some((t: any) => ARMED.has(t.status)) ? "schedule" : "task";
  for (const status of CARD_STATUSES) {
    if (await ctx.db.query("session_decisions").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", id).eq("status", status)).first()) return "decision";
  }
  if (await first(ctx, "plans", "by_created_from_conversation_id", "created_from_conversation_id", id)) return "plan";
  if (await first(ctx, "docs", "by_conversation_id", "conversation_id", id)) return "doc";
  if (await first(ctx, "docs", "by_first_linked_conversation", "first_linked_conversation", id)) return "doc";
  if (await first(ctx, "artifacts", "by_session_conversation", "session_conversation_id", id)) return "page";
  if (await shareTrace(ctx, conv)) return "share";
  if (await first(ctx, "commits", "by_conversation_id", "conversation_id", id)) return "commit";
  if (await first(ctx, "code_change_writers", "by_conversation", "conversation_id", id)) return "commit";
  if (await first(ctx, "code_changes", "by_writer", "writer_conversation_id", id)) return "workflow";
  const link = await first(ctx, "entity_conversations", "by_conversation", "conversation_id", id);
  if (link) return link.entity_type === "plan" ? "plan" : "task";
  if (await first(ctx, "pull_request_sessions", "by_conversation", "conversation_id", id)) return "pull_request";
  if (await first(ctx, "pull_requests", "by_shepherd_conversation", "shepherd_conversation_id", id)) return "pull_request";
  if (await first(ctx, "projects", "by_default_session", "default_session_id", id)) return "project";
  // A review note of another session sent to it, a note answered in it (the thread's ask), and the round of a room it holds the floor of.
  if (await fromElsewhere(ctx, "by_sent_conversation_answered", "sent_to_conversation_id", id)) return "message";
  if (await fromElsewhere(ctx, "by_decision_waiting", "decision_session_id", id)) return "decision";
  if (await first(ctx, "chat_messages", "by_round_floor_session", "round.floor_session_id", String(id))) return "chat";
  if (await first(ctx, "pending_messages", "by_from_conversation", "from_conversation_id", id)) return "message";
  for (const status of QUEUED) {
    if (await ctx.db.query("pending_messages").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", id).eq("status", status)).first()) return "queued";
  }
  for (const sid of sessionIdsOf(conv, earlierSessionIds)) {
    if (await first(ctx, "chat_messages", "by_origin_session_status", "origin_session_id", sid)) return "chat";
    if (await first(ctx, "chat_messages", "by_bound_session", "bound_session_id", sid)) return "chat";
  }
  if (await first(ctx, "conversations", "by_restored_from", "restored_from_conversation_id", String(id))) return "fork";
  return null;
}
