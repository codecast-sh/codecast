// Whether a conversation is a priority's own session (priorities.session_id,
// design doc pl-1202): the one long-running session that owns the priority.
// Leaf, no function definitions, so the focus gate, the stash and kill guard,
// sessionDelete and the pin path import it freely.

import type { Doc } from "../_generated/dataModel";
import { isClosedRow } from "@codecast/shared/contracts";
import { nestParentIdOf } from "../ccAccountsShared";

/**
 * A closed orchestrator: gone, killed, closed (mid-turn included), ended or completed. No note, call
 * or wake reaches it or replaces it; its owner writing in it brings it back, unless it has ended (standingOrchestrator).
 * One parked on a usage limit or an offline host is none of these.
 */
export function sessionDead(c: Pick<Doc<"conversations">, "inbox_killed_at" | "inbox_closed_at" | "inbox_dismissed_at" | "inbox_stashed_at" | "inbox_stash_hidden" | "ended_at" | "status"> | null): boolean {
  return !c || c.inbox_killed_at != null || isClosedRow(c) || c.ended_at != null || c.status === "completed";
}

/** The priority this conversation is the own session of, or null. A session filed under a priority it does not own is not one. */
export async function priorityOfOwnSession(
  ctx: { db: any },
  conv: Pick<Doc<"conversations">, "_id"> & Partial<Pick<Doc<"conversations">, "priority_id">> | null | undefined,
): Promise<Doc<"priorities"> | null> {
  if (!conv?.priority_id) return null;
  const p: Doc<"priorities"> | null = await ctx.db.get(conv.priority_id);
  return p && String(p.session_id ?? "") === String(conv._id) ? p : null;
}

/**
 * The priority's orchestrator as its owner can still use it, running or closed; null when none was started, it was
 * deleted, or it has ended (ended_at: a send to it bounces, so nothing its owner writes brings it back). With null
 * the goal line offers Start.
 */
export async function standingOrchestrator(ctx: { db: any }, p: Pick<Doc<"priorities">, "session_id">): Promise<Doc<"conversations"> | null> {
  const conv: Doc<"conversations"> | null = p.session_id ? await ctx.db.get(p.session_id) : null;
  return conv && conv.ended_at == null ? conv : null;
}

/** The priority whose orchestrator this conversation is, when it is closed (sessionDead); null for a running one and every other session. */
export async function closedOrchestratorOf(ctx: { db: any }, conv: Doc<"conversations">): Promise<Doc<"priorities"> | null> {
  return sessionDead(conv) ? await priorityOfOwnSession(ctx, conv) : null;
}

/**
 * Whether a kill retires a session: its armed schedules and queued messages go
 * with it. Every session but a persistent anchor, whose kill is sleep. A
 * priority's own session is persistent yet retires: a closed
 * orchestrator stays closed until its owner writes in it, so nothing of it stays armed.
 */
export async function killRetires(ctx: { db: any }, conv: Pick<Doc<"conversations">, "_id" | "persistent"> & Partial<Pick<Doc<"conversations">, "priority_id">>): Promise<boolean> {
  return !conv.persistent || !!(await priorityOfOwnSession(ctx, conv));
}

/**
 * A session bound a plan (`cast plan bind`): when it is some priority's own
 * session, that plan is the priority's spine (priorities.plan_id), whose body an
 * orchestrator started later reads as its memory, when the plan is of the priority's workspace. Only a bind: the session links other plans that
 * serve it during research, and a link names none of them its spine.
 */
export async function adoptSpinePlanOnBind(
  ctx: { db: any },
  conv: Pick<Doc<"conversations">, "_id"> & Partial<Pick<Doc<"conversations">, "priority_id">>,
  plan: Pick<Doc<"plans">, "_id" | "workspace">,
): Promise<boolean> {
  const p = await priorityOfOwnSession(ctx, conv);
  if (!p || p.workspace !== plan.workspace || String(p.plan_id ?? "") === String(plan._id)) return false;
  // Its own session's write: written_at bumps, as for its cast priorities verbs.
  await ctx.db.patch(p._id, { plan_id: plan._id, written_at: Date.now() });
  return true;
}

/** How far up its parents a session is looked at for a priority's own session (a worker's worker is two). */
const MAX_NEST_DEPTH = 8;

/**
 * Whether a conversation's spend is a priority session's: it is a priority's
 * own session, or nested (parent_conversation_id, any depth up to
 * MAX_NEST_DEPTH) under one. Its workers' workers count; a session filed
 * under a priority it does not own does not.
 */
export async function spendsForPrioritySession(ctx: { db: any }, conv: Doc<"conversations"> | null): Promise<boolean> {
  let c = conv;
  for (let depth = 0; c && depth <= MAX_NEST_DEPTH; depth++) {
    if (await priorityOfOwnSession(ctx, c)) return true;
    c = c.parent_conversation_id ? await ctx.db.get(c.parent_conversation_id) : null;
  }
  return false;
}

/** The priority whose own session `conv` is, or is nested under (nestParentIdOf, up to MAX_NEST_DEPTH); null when none. */
export async function priorityOfNest(ctx: any, conv: Doc<"conversations"> | null): Promise<Doc<"priorities"> | null> {
  let c: Doc<"conversations"> | null = conv;
  for (let depth = 0; c && depth <= MAX_NEST_DEPTH; depth++) {
    const p = await priorityOfOwnSession(ctx, c);
    if (p) return p;
    const parent = nestParentIdOf(c);
    c = parent ? await ctx.db.get(parent) : null;
  }
  return null;
}
