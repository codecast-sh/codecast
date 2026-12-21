import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

type AgentStatus = NonNullable<Doc<"managed_sessions">["agent_status"]>;

// A status write with no status: a daemon that knows only that the pane is up
// (a restart's recovery, clearing a park it may not remember making). A parked
// row reads "connected"; any other keeps the status the last daemon published.
// Inventing "connected" there filed every recovered dormant row as Working, and
// later as Needs You (jx7ej8v, 2026-12-15). Returns the status to apply, or null
// when the write only clears the park stamp, which it does here.
export async function statusForStatuslessWake(
  ctx: MutationCtx,
  session: Doc<"managed_sessions">,
  hibernatedAt: number | null | undefined,
): Promise<AgentStatus | null> {
  if (session.agent_status === "hibernated") return "connected";
  if (hibernatedAt === null && session.hibernated_at !== undefined) await ctx.db.patch(session._id, { hibernated_at: undefined });
  return null;
}
