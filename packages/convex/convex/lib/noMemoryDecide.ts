// The one gate: may this caller read these sessions, or write memory? Used by
// every route in MEMORY_ROUTES through the router (noMemoryGate.ts), so no
// route decides for itself.
//
// A session that runs without memory reads its own tree and nothing else. Its
// tree is the topmost session without memory above it (itself, when its parent
// has memory) and everything that was started below that one, so a child may
// read its parent, its siblings and a workflow station its subject, while a
// parent WITH memory that started it stays closed to it. The walk up is bound
// (TREE_HOPS). Any other agent, with or without memory, may read the sessions
// it started and is refused a session that ran without memory, so a commit's
// session trailer still opens it for the person and gives another agent this
// refusal.
//
// A reference is judged as the handlers rank it (the caller's own session
// first, then one they may read), and a session the caller cannot read is
// answered nothing here: the handler's own 404 or refusal says that.
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { findConversationBySessionReference, resolveConversationRefRanked } from "../conversationSessionLookup";
import { canAccessConversation } from "./access";
import { leavesNoMemory, resolveSearchSelf, searchParentLookup } from "./searchSelf";
import { NO_MEMORY_CALLER_REFUSAL, NO_MEMORY_TARGET_REFUSAL, type Caller } from "./noMemory";

/** How far up a session's birth links the gate walks: one indexed read a hop. A deeper tree is read as if it ended here (docs/architecture/no-memory.md). */
export const TREE_HOPS = 25;

/** The session a conversation was started from: its parent (a subagent, a workflow station under its run's primary), else the session that spawned it, forked it, or ran the workflow it is the primary of. */
function birthParentLookup(ctx: QueryCtx) {
  const parentOf = searchParentLookup(ctx);
  return async (conv: Doc<"conversations">): Promise<Id<"conversations"> | undefined> => {
    const parent = await parentOf(conv);
    if (parent) return parent;
    if (conv.spawned_by_conversation_id) return conv.spawned_by_conversation_id;
    if (conv.forked_from) return conv.forked_from;
    if (conv.is_workflow_primary && conv.workflow_run_id) {
      const run = await ctx.db.get(conv.workflow_run_id);
      return run?.spawner_conversation_id ?? undefined;
    }
    return undefined;
  };
}

/** What one call learns of the sessions above a session, read once: the caller's tree and the target's usually share most of their rows. */
function birthWalk(ctx: QueryCtx) {
  const parentOf = birthParentLookup(ctx);
  const rows = new Map<string, Promise<Doc<"conversations"> | null>>();
  const row = (id: Id<"conversations">) => {
    let r = rows.get(String(id));
    if (!r) rows.set(String(id), (r = ctx.db.get(id)));
    return r;
  };
  /** The sessions from `conv` up its birth links, `conv` first, as far as TREE_HOPS reaches. */
  const chains = new Map<string, Promise<Doc<"conversations">[]>>();
  const ancestry = (conv: Doc<"conversations">): Promise<Doc<"conversations">[]> => {
    let chain = chains.get(String(conv._id));
    if (!chain) chains.set(String(conv._id), (chain = walkUp(conv)));
    return chain;
  };
  const walkUp = async (conv: Doc<"conversations">): Promise<Doc<"conversations">[]> => {
    const chain: Doc<"conversations">[] = [];
    let at: Doc<"conversations"> | null = conv;
    for (let hops = 0; at && hops <= TREE_HOPS; hops++) {
      chain.push(at);
      const parentId = await parentOf(at);
      at = parentId ? await row(parentId) : null;
    }
    return chain;
  };
  /** The topmost session without memory above `conv` (or `conv`), or null when none runs without memory. A child linked to its parent after it started has not copied the flag yet, so a flagged ancestor counts for it. */
  const treeTop = async (conv: Doc<"conversations">): Promise<Doc<"conversations"> | null> => {
    const chain = await ancestry(conv);
    for (let i = chain.length - 1; i >= 0; i--) if (leavesNoMemory(chain[i])) return chain[i];
    return null;
  };
  /** Whether `target` is `top` or was started below it. A parent link made by adopting (`adopted_at`: a drag, or a call with `adopt_parent`) is a move, not a start, so a path that crosses one is not a start: otherwise a session could adopt another under itself and read it. */
  const startedUnder = async (target: Doc<"conversations">, top: Doc<"conversations">): Promise<boolean> => {
    for (const c of await ancestry(target)) {
      if (c._id === top._id) return true;
      if (c.adopted_at != null && c.parent_conversation_id) return false;
    }
    return false;
  };
  return { treeTop, startedUnder };
}

export type MemoryAccess = {
  /** Sessions the call opens, as the call names them (a convex id, a short id, a session uuid). */
  targets: string[];
  /** The call lists or searches sessions without naming them. */
  listing: boolean;
  /** The targets are one list among others: one the caller may not open is left out and counted (`left_out`), and the call is refused only when none is left. */
  batch?: boolean;
};

export type MemoryVerdict = {
  error: string | null;
  without_memory: boolean;
  /** For a batch: the targets the caller may not open, as it named them. */
  left_out?: string[];
};

/** The caller's own session, when the request names one the user owns. */
async function callerSession(ctx: QueryCtx, userId: Id<"users">, caller: Caller): Promise<Doc<"conversations"> | null> {
  const selfId = await resolveSearchSelf(ctx, userId, caller);
  return selfId ? await ctx.db.get(selfId) : null;
}

/** What the gate knows of a call: the sentence that refuses it (null when it may go), and whether the caller runs without memory. A caller that names no session of the user's own is not refused (a person's shell, an older CLI, a session that has not synced yet). */
export async function memoryVerdict(ctx: QueryCtx, userId: Id<"users">, caller: Caller, access: MemoryAccess): Promise<MemoryVerdict> {
  const self = await callerSession(ctx, userId, caller);
  if (!self) return { error: null, without_memory: false };
  const { treeTop, startedUnder } = birthWalk(ctx);
  const top = await treeTop(self);
  const without_memory = top !== null;
  if (access.listing && without_memory) return { error: NO_MEMORY_CALLER_REFUSAL, without_memory };
  const left_out: string[] = [];
  let firstError: string | null = null;
  for (const ref of access.targets) {
    // The ranked lookup, then the one `/cli/sessions` and its kin use, which also follows a managed session's own id to the conversation it runs.
    const target = ((await resolveConversationRefRanked(ctx, ref, userId, (c) => canAccessConversation(ctx, userId, c))) ?? (await findConversationBySessionReference(ctx, ref, userId))) as Doc<"conversations"> | null;
    // A reference that names nothing, or a session the caller may not read, is the handler's own answer.
    if (!target || !(await canAccessConversation(ctx, userId, target))) continue;
    const error = without_memory
      ? (await startedUnder(target, top!)) ? null : NO_MEMORY_CALLER_REFUSAL
      : (await treeTop(target)) && !(await startedUnder(target, self)) ? NO_MEMORY_TARGET_REFUSAL : null;
    if (!error) continue;
    if (!access.batch) return { error, without_memory };
    left_out.push(ref);
    firstError ??= error;
    // Every target refused: the refusal is the answer, in the words of the first.
    if (left_out.length === access.targets.length) return { error: firstError, without_memory };
  }
  return { error: null, without_memory, ...(left_out.length ? { left_out } : {}) };
}

/** Whether the caller runs without memory, for the writes that keep something for later sessions. */
export async function callerRunsWithoutMemory(ctx: QueryCtx, userId: Id<"users">, caller: Caller): Promise<boolean> {
  const self = await callerSession(ctx, userId, caller);
  return !!self && (await birthWalk(ctx).treeTop(self)) !== null;
}
