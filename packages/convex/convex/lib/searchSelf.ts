// Which sessions a search's caller is, and which sessions are its workers.
// Shared by searchForCLI and findSimilar (cast search, cast context, cast ask),
// so "leave out the caller" means the same thing on every path. It also holds
// the rule for what an agent's search leaves out, and what a new session takes
// from its parents, for sessions started without memory (lib/noMemory.ts):
// here and not in a file of their own because conversations.ts loads this one
// already, and its closure budget (entryClosure.test.ts) has no room for another.
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

// The session a worker's results belong under: a subagent's parent, or the
// primary session of the workflow run a workflow sub ran in. One lookup per
// query pass: a run's many stations share one read of the run, so folding a
// page of workflow subs costs one read per run rather than one per sub, which kept
// a web search's fold under the per-query read cap.
export function searchParentLookup(ctx: QueryCtx) {
  const runParents = new Map<string, Promise<Id<"conversations"> | undefined>>();
  return async (conv: Doc<"conversations">): Promise<Id<"conversations"> | undefined> => {
    if (conv.parent_conversation_id) return conv.parent_conversation_id;
    if (!conv.is_workflow_sub || !conv.workflow_run_id) return undefined;
    const runId = conv.workflow_run_id;
    let parent = runParents.get(runId);
    if (!parent) {
      parent = ctx.db.get(runId).then((run) => run?.primary_conversation_id ?? run?.spawner_conversation_id);
      runParents.set(runId, parent);
    }
    const parentId = await parent;
    return parentId && parentId !== conv._id ? parentId : undefined;
  };
}

// The session a search runs from, on the evidence the CLI sends: the agent's
// own session uuid first, since a headless child inherits its parent's
// exported conversation id and would otherwise leave out its parent's whole
// family; the exported conversation id when the uuid names nothing yet (a
// session that has not synced). Only a session the caller owns counts.
export async function resolveSearchSelf(
  ctx: QueryCtx,
  userId: Id<"users">,
  ref: { conversation_id?: string; session_id?: string },
): Promise<Id<"conversations"> | null> {
  const sessionId = ref.session_id;
  if (sessionId) {
    const rows = await ctx.db
      .query("conversations")
      .withIndex("by_session_id", (q) => q.eq("session_id", sessionId))
      .take(10);
    const own = rows.find((c) => c.user_id === userId);
    if (own) return own._id;
  }
  const byId = ref.conversation_id ? ctx.db.normalizeId("conversations", ref.conversation_id) : null;
  if (!byId) return null;
  const conv = await ctx.db.get(byId);
  return conv && conv.user_id === userId ? conv._id : null;
}

// Whether a conversation is the calling session or one of its workers
// (subagents, workflow subs), walking up the same parent links search folds
// workers by. A session's own words are not prior work: they would fill the
// page with what it just said.
export function selfFamilyTest(ctx: QueryCtx, selfId: Id<"conversations">) {
  const memo = new Map<string, boolean>();
  const parentOf = searchParentLookup(ctx);
  return async (conv: Doc<"conversations">): Promise<boolean> => {
    const key = conv._id.toString();
    const known = memo.get(key);
    if (known !== undefined) return known;
    let at: Doc<"conversations"> | null = conv;
    let inFamily = false;
    for (let hops = 0; at && hops < 5; hops++) {
      if (at._id === selfId) { inFamily = true; break; }
      const cached = memo.get(at._id.toString());
      if (cached !== undefined) { inFamily = cached; break; }
      const parentId = await parentOf(at);
      at = parentId ? await ctx.db.get(parentId) : null;
    }
    memo.set(key, inFamily);
    return inFamily;
  };
}

/** THE rule for staying out of memory: a session started without memory is not offered to any agent that looks through the others (search, context, the recent sessions list, similar, blame, Ask, the MCP cards). What a person sees in the app, their own list, search and the session itself, never asks it. */
export function leavesNoMemory(conv: Pick<Doc<"conversations">, "no_memory">): boolean {
  return conv.no_memory === true;
}

/** Which sessions a read that stays open (a task's context) leaves out of its answer for an agent: those that ran without memory, and all of them for a caller that runs without memory itself (`no_memory`, which the gate sets). None for a person's own shell. */
export function sessionLeftOut(args: { agent_read?: boolean; no_memory?: boolean }): ((conv: Pick<Doc<"conversations">, "no_memory">) => boolean) | undefined {
  return args.no_memory ? () => true : args.agent_read ? leavesNoMemory : undefined;
}

/** Whether a doc was written by a session `sessionLeftOut` names, for a read that lists or searches docs. A doc named by its id is read as ever. One read per distinct session. */
export function docLeftOut(ctx: { db: any }, args: { agent_read?: boolean; no_memory?: boolean }): ((doc: { conversation_id?: Id<"conversations"> }) => Promise<boolean>) | null {
  const leftOut = sessionLeftOut(args);
  if (!leftOut) return null;
  const left = new Map<string, boolean>();
  return async (doc) => {
    const id = doc.conversation_id;
    if (!id) return false;
    if (!left.has(String(id))) left.set(String(id), leftOut((await ctx.db.get(id)) ?? {}));
    return left.get(String(id))!;
  };
}

/** What a child session starts with: its parent's flag. A child can never turn it off. */
export function inheritNoMemory(parent: { no_memory?: boolean } | null | undefined): { no_memory?: true } {
  return parent?.no_memory === true ? { no_memory: true } : {};
}

type MemoryRef = Id<"conversations"> | Pick<Doc<"conversations">, "no_memory"> | null | undefined;

/** `{ no_memory: true }` when `requested`, or when any session a new one comes from runs without memory (a parent, the session it forks, the one that spawned it, the one it continues); else nothing, so a row without the flag stays without it. A reference is an id (read here) or a row already read. Every place that creates a conversation calls this once, and the flag is written in the insert, never patched after (but for a parent learned later). */
export async function noMemoryFor(ctx: { db: any }, requested: boolean | undefined, ...from: MemoryRef[]): Promise<{ no_memory?: true }> {
  if (requested === true) return { no_memory: true };
  for (const ref of from) {
    if (!ref) continue;
    const row = typeof ref === "string" ? await ctx.db.get(ref) : ref;
    if (inheritNoMemory(row).no_memory) return { no_memory: true };
  }
  return {};
}

/** `rows` without those whose source session ran without memory, for a read that hands rows to an agent and holds only the source's id (a decision, a pattern). One read per distinct source, only for a row that names one. */
export async function withoutNoMemorySources<T>(ctx: { db: any }, rows: T[], sourceOf: (row: T) => Id<"conversations"> | null | undefined): Promise<T[]> {
  const hidden = new Map<string, boolean>();
  const kept: T[] = [];
  for (const row of rows) {
    const id = sourceOf(row);
    if (id) {
      const key = String(id);
      if (!hidden.has(key)) hidden.set(key, leavesNoMemory((await ctx.db.get(id)) ?? {}));
      if (hidden.get(key)) continue;
    }
    kept.push(row);
  }
  return kept;
}
