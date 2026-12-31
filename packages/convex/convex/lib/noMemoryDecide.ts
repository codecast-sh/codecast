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
import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { findConversationBySessionReference, resolveConversationRefRanked } from "../conversationSessionLookup";
import { canAccessConversation } from "./access";
import { leavesNoMemory, resolveSearchSelf } from "./searchSelf";
import { startedInRun } from "./sessionStarts";
import { NO_MEMORY_CALLER_REFUSAL, NO_MEMORY_TARGET_REFUSAL, type Caller } from "./noMemory";

/** How far up a session's birth links the gate walks: one indexed read a hop. A deeper tree is read as if it ended here (docs/architecture/no-memory.md). */
export const TREE_HOPS = 25;

/** The session a conversation was started from: its parent (a subagent, a workflow station under its run's log), else the session that spawned it, forked it, or ran the workflow it is the log of. Two links are not starts and are passed over, because an agent can make either about a session it did not start, and would then read it: a parent link made by adopting (`adopted_at`: a drag, or a call with `adopt_parent`), and the run a session was reported to as a station (`workflow_run_id` of a workflow sub), which only counts for the flag (`inQuietRun`). */
function birthParentLookup(ctx: QueryCtx) {
  return async (conv: Doc<"conversations">): Promise<Id<"conversations"> | undefined> => {
    if (conv.parent_conversation_id && conv.adopted_at == null) return conv.parent_conversation_id;
    if (conv.spawned_by_conversation_id) return conv.spawned_by_conversation_id;
    if (conv.forked_from) return conv.forked_from;
    if (conv.is_workflow_primary && conv.workflow_run_id) {
      const run = await ctx.db.get(conv.workflow_run_id);
      return run?.primary_conversation_id === conv._id ? run.spawner_conversation_id : undefined;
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
  /** Whether `conv` started as a station of a run without memory. It closes the station to others and holds it to its own tree, and opens nothing: the run is no birth link. */
  const inQuietRun = async (conv: Doc<"conversations">): Promise<boolean> => {
    const run = conv.is_workflow_sub && conv.workflow_run_id ? await ctx.db.get(conv.workflow_run_id) : null;
    if (!run || !startedInRun(conv, run)) return false;
    for (const id of [run.primary_conversation_id, run.spawner_conversation_id]) {
      const host = id ? await row(id) : null;
      if (host && (await ancestry(host)).some(leavesNoMemory)) return true;
    }
    return false;
  };
  /** The topmost session without memory above `conv` (or `conv`), or null when none runs without memory. A child linked to its parent after it started has not copied the flag yet, so a flagged ancestor counts for it. */
  const treeTop = async (conv: Doc<"conversations">): Promise<Doc<"conversations"> | null> => {
    const chain = await ancestry(conv);
    for (let i = chain.length - 1; i >= 0; i--) if (leavesNoMemory(chain[i]) || (await inQuietRun(chain[i]))) return chain[i];
    return null;
  };
  /** Whether `target` is `top` or was started below it. */
  const startedUnder = async (target: Doc<"conversations">, top: Doc<"conversations">): Promise<boolean> =>
    (await ancestry(target)).some((c) => c._id === top._id);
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

/** The session a trigger belongs to: the one that armed it, which its spawned runs nest under, else the one it runs in, which becomes that parent when the trigger is unbound from it. Whoever changes the trigger writes the prompt of those runs, so an agent changes only one whose session it may read. */
export async function triggerSession(ctx: QueryCtx, ref: string): Promise<string | undefined> {
  const id = ctx.db.normalizeId("agent_tasks", ref);
  const task = id ? await ctx.db.get(id) : null;
  return (task?.created_by_conversation_id ?? task?.originating_conversation_id)?.toString();
}

/** The arg the gate fills in for a route with `starts` (lib/noMemory.ts). */
export const memoryCaller = v.object({ session_id: v.optional(v.string()), conversation_id: v.optional(v.string()) });

/** What a start takes from the agent that asks for it, where the server and not the call picks the session it nests under (the maker of a task's plan). `parent` only when the caller may read it, since the new session will; and a caller without memory hands its flag down and is written as the spawner, so it reads what it started. A person's own start (no caller) takes the parent as it is. */
export async function startedByCaller(ctx: QueryCtx, userId: Id<"users">, caller: Caller | undefined, parent?: Id<"conversations">): Promise<{ parent?: Id<"conversations">; born: { no_memory?: true; spawned_by_conversation_id?: Id<"conversations"> } }> {
  const self = caller ? await callerSession(ctx, userId, caller) : null;
  if (!self) return { parent, born: {} };
  const { error, without_memory } = await memoryVerdict(ctx, userId, caller!, { targets: parent ? [String(parent)] : [], listing: false });
  return { parent: error ? undefined : parent, born: without_memory ? { no_memory: true, spawned_by_conversation_id: self._id } : {} };
}
