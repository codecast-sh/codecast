// The one gate: may this caller read these sessions, or write memory? Used by
// every route in MEMORY_ROUTES through the router (noMemoryGate.ts), so no
// route decides for itself.
//
// A session may always read itself and the agents it started (its subagents,
// spawned sessions and forks, found the way search finds a session's workers:
// selfFamilyTest). A session that runs without memory may read nothing else.
// And any agent, with or without memory itself, is refused a session that ran
// without memory, so a commit's session trailer still opens it for the person
// and gives another agent this refusal.
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { findConversationByAnyRefWhere } from "../conversationSessionLookup";
import { leavesNoMemory, resolveSearchSelf, searchParentLookup, selfFamilyTest } from "./searchSelf";
import { NO_MEMORY_CALLER_REFUSAL, NO_MEMORY_TARGET_REFUSAL, type Caller } from "./noMemory";

/** A session runs without memory when it or a session above it does: a child linked to its parent after it started has not copied the flag yet. */
async function runsWithoutMemory(ctx: QueryCtx, conv: Doc<"conversations">): Promise<boolean> {
  const parentOf = searchParentLookup(ctx);
  let at: Doc<"conversations"> | null = conv;
  for (let hops = 0; at && hops < 5; hops++) {
    if (leavesNoMemory(at)) return true;
    const parentId = await parentOf(at);
    at = parentId ? await ctx.db.get(parentId) : null;
  }
  return false;
}

export type MemoryAccess = {
  /** Sessions the call opens, as the call names them (a convex id, a short id, a session uuid). */
  targets: string[];
  /** The call lists or searches sessions without naming them. */
  listing: boolean;
};

/** The sentence that refuses the call, or null when it may go. A caller that names no session of the user's own is not refused (a person's shell, an older CLI, a session that has not synced yet). */
export async function memoryRefusal(ctx: QueryCtx, userId: Id<"users">, caller: Caller, access: MemoryAccess): Promise<string | null> {
  const selfId = await resolveSearchSelf(ctx, userId, caller);
  if (!selfId) return null;
  const self = await ctx.db.get(selfId);
  if (!self) return null;
  const withoutMemory = await runsWithoutMemory(ctx, self);
  if (access.listing && withoutMemory) return NO_MEMORY_CALLER_REFUSAL;
  if (!access.targets.length) return null;
  const inFamily = selfFamilyTest(ctx, selfId);
  for (const ref of access.targets) {
    const target = (await findConversationByAnyRefWhere(ctx, ref, () => true)) as Doc<"conversations"> | null;
    // A reference that names nothing is the handler's own 404.
    if (!target || (await inFamily(target))) continue;
    if (withoutMemory) return NO_MEMORY_CALLER_REFUSAL;
    if (leavesNoMemory(target)) return NO_MEMORY_TARGET_REFUSAL;
  }
  return null;
}

/** Whether the caller runs without memory, for the writes that keep something for later sessions. */
export async function callerRunsWithoutMemory(ctx: QueryCtx, userId: Id<"users">, caller: Caller): Promise<boolean> {
  const selfId = await resolveSearchSelf(ctx, userId, caller);
  const self = selfId ? await ctx.db.get(selfId) : null;
  return !!self && (await runsWithoutMemory(ctx, self));
}
