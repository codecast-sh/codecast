// Whether a conversation is a priority's own session (priorities.session_id,
// design doc pl-1202): the one long-running session that owns the priority.
// Leaf, no function definitions, so the focus gate, the stash and kill guard,
// sessionDelete and the pin path import it freely.

import type { Doc } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { nestParentIdOf } from "../ccAccountsShared";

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
 * Whether a kill retires a session: its armed schedules and queued messages go
 * with it. Every session but a persistent anchor, whose kill is sleep. A
 * priority's own session is persistent yet retires: the priority replaces it
 * on its next note, so one left armed would run beside its replacement.
 */
export async function killRetires(ctx: { db: any }, conv: Pick<Doc<"conversations">, "_id" | "persistent"> & Partial<Pick<Doc<"conversations">, "priority_id">>): Promise<boolean> {
  return !conv.persistent || !!(await priorityOfOwnSession(ctx, conv));
}

/**
 * A session bound a plan (`cast plan bind`): when it is some priority's own
 * session, that plan is the priority's spine (priorities.plan_id), whose body a
 * respawn reads as its memory, when the plan is of the priority's workspace. Only a bind: the session links other plans that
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

/** A priority's own session ending a turn (a settled pin, conversations performSetThreadState) advances its owner's migration. */
export async function schedulePrioritySessionPin(ctx: { db: any; scheduler?: any }, conv: Doc<"conversations">, status: string): Promise<void> {
  if (status !== "working" && (await priorityOfOwnSession(ctx, conv))) {
    await ctx.scheduler?.runAfter(0, internal.prioritySessions.onPrioritySessionPin, { conversation_id: conv._id });
  }
}
