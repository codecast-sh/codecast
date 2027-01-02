import type { Id } from "../_generated/dataModel";
import { workspaceHasFeature } from "./teamFeatureGuard";
import { seatRunnerStands } from "./seatPlace";
import { hasGrantedSendAccess } from "../collab";
import { checkConversationAccess } from "../privacy";

// A role's earlier standing sessions, read from the org log. Each seat change
// (a provision, a fresh restart, a session picked in Settings) is an "adopt"
// row whose `before.standing_session` is the seat that stepped down and whose
// `after.standing_session` or `effects.seat` is the one that took over. The
// role row itself keeps only the last predecessor, so the log is the record.

type SeatRef = { conversation_id?: string | null } | null | undefined;
type LogRow = { kind: string; created_at: number; before?: { standing_session?: SeatRef }; after?: { standing_session?: SeatRef }; effects?: { seat?: SeatRef; restarted_fresh?: { previous?: SeatRef } } };

export type PastSeat = { conversation_id: string; seated_at?: number; left_at?: number };

/** The seats before `currentId`, newest first, with when each took over and
 *  stepped down. Rows may come in any order. */
export function pastSeatsFromLog(rows: LogRow[], currentId: string, fallbackPrevious?: string | null): PastSeat[] {
  const seats = new Map<string, PastSeat>();
  const seat = (id: string) => seats.get(id) ?? seats.set(id, { conversation_id: id }).get(id)!;
  for (const row of [...rows].sort((a, b) => a.created_at - b.created_at)) {
    if (row.kind !== "adopt") continue;
    const left = row.before?.standing_session?.conversation_id ?? row.effects?.restarted_fresh?.previous?.conversation_id;
    const took = row.after?.standing_session?.conversation_id ?? row.effects?.seat?.conversation_id;
    if (left && left !== took) seat(String(left)).left_at = row.created_at;
    if (took) { const s = seat(String(took)); s.seated_at ??= row.created_at; delete s.left_at; }
  }
  if (fallbackPrevious && !seats.has(String(fallbackPrevious))) seat(String(fallbackPrevious));
  seats.delete(currentId);
  return [...seats.values()].sort((a, b) => (b.left_at ?? b.seated_at ?? 0) - (a.left_at ?? a.seated_at ?? 0));
}

// A role and the standing session that hears for it, or null when the role
// cannot be reached: retired, no live session, a session on the machine of
// someone who left its team, or its workspace has the org feature off (nothing
// shows the role, so nothing runs under its name).
export async function reachableRole(ctx: any, roleId: Id<"org_roles">, runnerChecks?: Map<string, boolean>): Promise<{ role: any; standing: any } | null> {
  const role = await ctx.db.get(roleId);
  if (!role || role.status === "retired" || !role.anchor_id) return null;
  if (!(await workspaceHasFeature(ctx, { team_id: role.team_id, user_id: role.scope_user_id }, "org"))) return null;
  const anchor = await ctx.db.get(role.anchor_id);
  const standing = anchor?.conversation_id && anchor.status !== "decommissioned" ? await ctx.db.get(anchor.conversation_id) : null;
  if (!standing) return null;
  // Batch assignment never moves seats or changes membership. Reuse only the
  // membership decision, rereading the standing session after each enqueue.
  const key = `${role.team_id ?? ""}|${standing.user_id}`;
  const allowed = runnerChecks?.get(key) ?? await seatRunnerStands(ctx, role, standing.user_id);
  runnerChecks?.set(key, allowed);
  if (!allowed) return null;
  return { role, standing };
}

type StepDown = { seat: any; left_at: number };

/** The role's current seat and when `conversation` stepped down, when that is
 *  an earlier seat of a role; null for every other session, and when the role
 *  cannot be reached (reachableRole). A seat's anchor keeps its session and its
 *  role once decommissioned, so any number of restarts resolve in one step. */
export async function stepDownOf(ctx: any, conversation: any): Promise<StepDown | null> {
  if (conversation.standing_role_id) return null;
  const anchors: any[] = await ctx.db.query("anchors").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conversation._id)).collect();
  const last = anchors.filter((a) => a.org_role_id).sort((a, b) => (b.updated_at ?? b.created_at) - (a.updated_at ?? a.created_at))[0];
  const seat = last ? (await reachableRole(ctx, last.org_role_id))?.standing : null;
  if (!seat || String(seat._id) === String(conversation._id)) return null;
  // The org log's row for the move (reseatRole writes it with the move itself).
  // A seat that went down without one (a retire later undone) has only its
  // anchor's last edit, which is never earlier than the step down: what came
  // after it is the session's own for certain, the rest stays the role's.
  // So has one whose newest row is the one that seated it.
  const id = String(conversation._id);
  const moved: any = await ctx.db.query("org_changes").withIndex("by_subject", (q: any) => q.eq("subject.id", String(last.org_role_id))).order("desc")
    .filter((q: any) => q.and(q.eq(q.field("kind"), "adopt"), q.or(q.eq(q.field("before.standing_session.conversation_id"), id), q.eq(q.field("after.standing_session.conversation_id"), id)))).first();
  const left = moved?.before?.standing_session?.conversation_id === id ? moved.created_at : undefined;
  return { seat, left_at: left ?? last.updated_at ?? last.created_at };
}

// Whether `old` started `worker`, or last gave it work, after it stepped down.
// A person can bring a retired session back, and its new work is its own.
async function workSince(ctx: any, old: any, worker: any, leftAt: number): Promise<boolean> {
  if (![worker.parent_conversation_id, worker.spawned_by_conversation_id].some((id) => id != null && String(id) === String(old._id))) return false;
  const asked = worker.worker_request_id ? await ctx.db.get(worker.worker_request_id) : null;
  return asked ? String(asked.from_conversation_id) === String(old._id) && asked.created_at > leftAt : worker._creationTime > leftAt;
}

// Whether `old` wrote to `writer`, or in the chat thread under `root`, after it stepped down.
// Not while it is still killed: those are its last words before its process stopped, and nobody has brought it back.
async function spokeSince(ctx: any, old: any, writer: any, root: any, leftAt: number): Promise<boolean> {
  if (old.inbox_killed_at) return false;
  const sent = writer && await ctx.db.query("pending_messages").withIndex("by_from_conversation", (q: any) => q.eq("from_conversation_id", old._id).eq("conversation_id", writer._id)).order("desc").first();
  if (sent && sent.created_at > leftAt) return true;
  if (!root) return false;
  if (root.origin_session_id === String(old._id) && root.created_at > leftAt) return true;
  return !!(await ctx.db.query("chat_messages").withIndex("by_thread_created", (q: any) => q.eq("thread_root_id", root._id).gt("created_at", leftAt))
    .filter((q: any) => q.eq(q.field("origin_session_id"), String(old._id))).first());
}

// Whether `senderId` may write in `conversation` by a send grant (collab.ts): its owner's yes to one person for the one
// session, never for whoever holds the role next. "shared" alone does not say so: it is also a teammate who can only read
// the session (privacy.ts checkConversationAccess) and answers it because it wrote to them, as anyone it wrote to may.
// The grant row alone does not either: one left from before its person joined the team or became an owner decides nothing.
async function writesByGrant(ctx: any, senderId: any, conversation: any): Promise<boolean> {
  return (await checkConversationAccess(ctx, senderId, conversation)) === "shared" && await hasGrantedSendAccess(ctx, conversation._id, senderId);
}

// The session that speaks for a role now, when `writer` (a session) addresses
// an earlier seat of it; null when the line is for `conversation` itself.
// Agents write to the id they have in their threads and docs, and the message
// must not wake the retired session to answer as the role (ct-122299). Only
// for a send from an agent: what a person writes to the old session is meant
// for it, and so is an answer to what that session started or said since
// (`root`: the chat thread the line is in), and a line its sender (`senderId`,
// whose account wrote it) may write by a grant for that session.
export async function successorSeatOf(ctx: any, conversation: any, writer: any, senderId: any, root?: any): Promise<any | null> {
  const past = await stepDownOf(ctx, conversation);
  if (!past || (writer && await workSince(ctx, conversation, writer, past.left_at)) || await spokeSince(ctx, conversation, writer, root, past.left_at)) return null;
  return await writesByGrant(ctx, senderId, conversation) ? null : past.seat;
}

/** Whether `lead` leads `worker`: the session that started it, or the seat that took over from that one since.
 *  With `reports`, whether that seat also hears of its present work, which the earlier one may have asked for. */
export async function leads(ctx: any, lead: any, worker: any, reports = false): Promise<boolean> {
  if (!worker.parent_conversation_id) return false;
  if (String(worker.parent_conversation_id) === String(lead._id)) return true;
  const parent = lead.standing_role_id ? await ctx.db.get(worker.parent_conversation_id) : null;
  const past = parent && await stepDownOf(ctx, parent);
  return !!past && String(past.seat._id) === String(lead._id) && worker._creationTime <= past.left_at && !(reports && await workSince(ctx, parent, worker, past.left_at));
}

/** The current seat that reads what codecast reports of `worker` in place of
 *  its lead `parent`, or null when that stays with `parent`. A seat can move to
 *  a session another person runs, and a report carries the worker's title,
 *  state and files, so it goes only to a person who can read the worker.
 *  `past` is `parent`'s stepDownOf. */
export async function seatHearingOf(ctx: any, parent: any, worker: any, past: StepDown | null): Promise<any | null> {
  if (!past || await workSince(ctx, parent, worker, past.left_at)) return null;
  const reads = String(past.seat.user_id) === String(worker.user_id) || (await checkConversationAccess(ctx, past.seat.user_id, worker)) !== "denied";
  return reads ? past.seat : null;
}

// Whether `sender` is the session a live run speaks as and `target` the one it
// works on. Only for runners that predate `exact`: delete once every running
// CLI sends it. Forged, it leaves a message where it was addressed.
export async function briefedByRun(ctx: any, sender: any, target: any): Promise<boolean> {
  for (const status of ["running", "paused"]) {
    const run = await ctx.db.query("workflow_runs").withIndex("by_subject_status", (q: any) => q.eq("subject_conversation_id", target._id).eq("status", status)).filter((q: any) => q.eq(q.field("primary_conversation_id"), sender._id)).first();
    if (run) return true;
  }
  return false;
}

/** What the current seat reads under a message sent to an earlier one. */
export const sentToEarlierSeat = (shortId: string): string => `(Sent to ${shortId}, an earlier session of your role.)`;
