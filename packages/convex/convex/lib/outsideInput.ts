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
 * teammates recorded as putting input into it or any session it came from,
 * and the runners of the sessions it came from (a fork or handoff of Bob's
 * session brings Bob's words, so it brings Bob). The walk covers the session's
 * lineage, LINEAGE_MAX sessions; past that it adds nothing, a tripwire edge
 * (vault.md, Open edges). Sends between sessions copied their sender's people
 * in when they were made (recordOutsideInput), so the walk never follows them.
 */
export async function outsideInput(ctx: Ctx, conversation: Doc<"conversations">, userId: Id<"users">): Promise<Set<string>> {
  const out = new Set<string>();
  const me = String(userId);
  for (const c of await lineage(ctx, conversation)) {
    if (String(c.user_id) !== me) out.add(String(c.user_id));
    for (const r of await rowsOf(ctx, c._id)) if (String(r.user_id) !== me) out.add(String(r.user_id));
  }
  return out;
}

const rowsOf = (ctx: Ctx, conversationId: Id<"conversations">): Promise<Doc<"session_outside_input">[]> =>
  ctx.db.query("session_outside_input").withIndex("by_conversation_user", (q: any) => q.eq("conversation_id", conversationId)).collect();

/**
 * Record input into a session from someone other than its runner: a send, a
 * mention, an answer, a task. One row per session and person. A message from
 * another session also brings everything that session holds, so its people
 * (its runner, its lineage's runners and what they recorded) are copied in at
 * the send: one lineage walk (up to eight sessions and their rows) per
 * cross-session send, paid per recipient on a fan-out, and a read walks only
 * the reader's own lineage.
 */
export async function recordOutsideInput(
  ctx: Ctx,
  conversation: Pick<Doc<"conversations">, "_id" | "user_id">,
  from: Id<"users"> | undefined,
  fromConversation?: Id<"conversations">,
): Promise<void> {
  const people = new Set<string>();
  if (from) people.add(String(from));
  if (fromConversation && String(fromConversation) !== String(conversation._id)) {
    const source: Doc<"conversations"> | null = await ctx.db.get(fromConversation);
    if (source) {
      people.add(String(source.user_id));
      for (const p of await outsideInput(ctx, source, conversation.user_id)) people.add(p);
    }
  }
  people.delete(String(conversation.user_id));
  if (!people.size) return;
  const held = new Set((await rowsOf(ctx, conversation._id)).map((r) => String(r.user_id)));
  const now = Date.now();
  for (const p of people) {
    if (!held.has(p)) await ctx.db.insert("session_outside_input", { conversation_id: conversation._id, user_id: p as Id<"users">, at: now });
  }
}
