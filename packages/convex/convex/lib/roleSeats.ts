import { reachableRole } from "../pendingMessages";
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

// The session that speaks for a role now, when `conversation` is an earlier
// seat of it; null for every other session, and when the role cannot be
// reached (reachableRole). A seat's anchor keeps its session and its role once
// decommissioned, so any number of restarts resolve in one step. Agents write
// to the id they have in their threads and docs, and the message must not wake
// the retired session to answer as the role (ct-122299). Only for a send from
// an agent: what a person writes to the old session is meant for it.
export async function successorSeatOf(ctx: any, conversation: any): Promise<any | null> {
  if (conversation.standing_role_id) return null;
  const anchors: any[] = await ctx.db.query("anchors").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conversation._id)).collect();
  const last = anchors.filter((a) => a.org_role_id).sort((a, b) => (b.updated_at ?? b.created_at) - (a.updated_at ?? a.created_at))[0];
  const standing = last ? (await reachableRole(ctx, last.org_role_id))?.standing : null;
  return standing && String(standing._id) !== String(conversation._id) ? standing : null;
}

/** Whether `lead` is who `worker` reports to: the session that started it, or the seat that took over from that one. */
export async function leads(ctx: any, lead: any, worker: any): Promise<boolean> {
  if (!worker.parent_conversation_id) return false;
  if (String(worker.parent_conversation_id) === String(lead._id)) return true;
  const parent = lead.standing_role_id ? await ctx.db.get(worker.parent_conversation_id) : null;
  return !!parent && String((await successorSeatOf(ctx, parent))?._id) === String(lead._id);
}

/** The current seat that reads what codecast reports of `worker` in place of
 *  its lead `parent`, or null when that stays with `parent`. A seat can move to
 *  a session another person runs, and a report carries the worker's title,
 *  state and files, so it goes only to a person who can read the worker. */
export async function seatHearingOf(ctx: any, parent: any, worker: any): Promise<any | null> {
  const seat = await successorSeatOf(ctx, parent);
  if (!seat) return null;
  const reads = String(seat.user_id) === String(worker.user_id) || (await checkConversationAccess(ctx, seat.user_id, worker)) !== "denied";
  return reads ? seat : null;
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
