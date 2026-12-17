// Who besides a session's runner put input into it (docs/architecture/vault.md,
// Teammates' instructions): recorded where every message enters a session
// (pendingMessages.enqueuePendingMessage), read by the Vault's read gate
// (lib/secretReadGate.ts). A leaf: it imports no module that defines functions.

import type { Doc, Id } from "../_generated/dataModel";

type Ctx = { db: any };

/** Links from a session to the session it came from: a subagent, a fork, a spawn, a handoff. */
const LINEAGE_LINKS = ["parent_conversation_id", "forked_from", "spawned_by_conversation_id", "handed_off_from_conversation_id"] as const;
const LINEAGE_MAX = 8;

/** The session and every session it came from, nearest first, at most LINEAGE_MAX. */
export async function lineage(ctx: Ctx, conversation: Doc<"conversations">): Promise<Doc<"conversations">[]> {
  const out: Doc<"conversations">[] = [conversation];
  const seen = new Set([String(conversation._id)]);
  for (let i = 0; i < out.length && out.length < LINEAGE_MAX; i++) {
    for (const link of LINEAGE_LINKS) {
      const id = (out[i] as any)[link] as Id<"conversations"> | undefined;
      if (!id || seen.has(String(id))) continue;
      seen.add(String(id));
      const next = await ctx.db.get(id);
      if (next) out.push(next);
      if (out.length >= LINEAGE_MAX) break;
    }
  }
  return out;
}

/**
 * Everyone but `userId` whose input is in this session's context: the
 * teammates recorded as sending into it, the runners of the sessions it came
 * from (a fork or handoff of Bob's session brings Bob's words, so it brings
 * Bob), and, through the links a send between sessions leaves, the same of
 * every session that passed it work. The walk covers LINEAGE_MAX sessions;
 * past that it adds nothing, a tripwire edge (vault.md, Open edges).
 */
export async function outsideInput(ctx: Ctx, conversation: Doc<"conversations">, userId: Id<"users">): Promise<Set<string>> {
  const out = new Set<string>();
  const me = String(userId);
  const queue: Doc<"conversations">[] = [conversation];
  const seen = new Set([String(conversation._id)]);
  const visit = async (id: Id<"conversations"> | undefined) => {
    if (!id || seen.has(String(id)) || seen.size >= LINEAGE_MAX) return;
    seen.add(String(id));
    const next = await ctx.db.get(id);
    if (next) queue.push(next);
  };
  for (let i = 0; i < queue.length; i++) {
    const c = queue[i];
    if (String(c.user_id) !== me) out.add(String(c.user_id));
    const rows: Doc<"session_outside_input">[] = await ctx.db
      .query("session_outside_input")
      .withIndex("by_conversation_user", (q: any) => q.eq("conversation_id", c._id))
      .collect();
    for (const r of rows) {
      if (String(r.user_id) !== me) out.add(String(r.user_id));
      await visit(r.from_conversation);
    }
    for (const link of LINEAGE_LINKS) await visit((c as any)[link]);
  }
  return out;
}

/**
 * Record input into a session from someone other than its runner: a send, a
 * mention, an answer, a task. One row per session and person. A message from
 * another session leaves a link to it instead of copying what that session
 * holds, so a send stays two reads; the read gate follows the link.
 */
export async function recordOutsideInput(
  ctx: Ctx,
  conversation: Pick<Doc<"conversations">, "_id" | "user_id">,
  from: Id<"users"> | undefined,
  fromConversation?: Id<"conversations">,
): Promise<void> {
  const now = Date.now();
  const rowsFor = (userId: Id<"users">) =>
    ctx.db.query("session_outside_input").withIndex("by_conversation_user", (q: any) => q.eq("conversation_id", conversation._id).eq("user_id", userId)).collect();
  if (from && String(from) !== String(conversation.user_id) && !(await rowsFor(from)).length) {
    await ctx.db.insert("session_outside_input", { conversation_id: conversation._id, user_id: from, at: now });
  }
  if (fromConversation && String(fromConversation) !== String(conversation._id)) {
    const source: Doc<"conversations"> | null = await ctx.db.get(fromConversation);
    if (!source) return;
    const had = (await rowsFor(source.user_id)).some((r: Doc<"session_outside_input">) => String(r.from_conversation ?? "") === String(fromConversation));
    if (!had) await ctx.db.insert("session_outside_input", { conversation_id: conversation._id, user_id: source.user_id, from_conversation: fromConversation, at: now });
  }
}
