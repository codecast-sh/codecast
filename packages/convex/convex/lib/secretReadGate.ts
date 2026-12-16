// The access half of a value leaving the Vault (docs/architecture/vault.md,
// Access): run inside secrets.recordReads, beside the event, before any value
// is decrypted. A reveal on the web needs use. An agent's read needs use, or a
// session give a manager made; a restricted secret read from a session that
// holds input from someone without use on it needs a person's approval for
// that session (the same card as Ask first, lib/secretAskFirst.ts).

import type { Doc, Id } from "../_generated/dataModel";
import { atLeast, isRestricted } from "@codecast/shared/contracts/secretAccess";
import type { SecretNeedsApproval, SecretReadPurpose } from "@codecast/shared/contracts/secrets";
import { accessRefusal, vaultAccessFor, type VaultJudge } from "./secretAccess";
import { approvalHolds, askFirstGate } from "./secretAskFirst";

type Ctx = { db: any };
type SecretRow = Doc<"secrets">;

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
 * teammates recorded as sending into it or any session it came from, the
 * owners of the sessions it came from, and whoever but the owner edited the
 * prompt of a trigger that started one of them.
 */
export async function outsideInput(ctx: Ctx, conversation: Doc<"conversations">, userId: Id<"users">): Promise<Set<string>> {
  const out = new Set<string>();
  const me = String(userId);
  for (const c of await lineage(ctx, conversation)) {
    if (String(c.user_id) !== me) out.add(String(c.user_id));
    const rows: Doc<"session_outside_input">[] = await ctx.db
      .query("session_outside_input")
      .withIndex("by_conversation_user", (q: any) => q.eq("conversation_id", c._id))
      .collect();
    for (const r of rows) if (String(r.user_id) !== me) out.add(String(r.user_id));
    const taskId = (c as any).agent_task_id as Id<"agent_tasks"> | undefined;
    if (taskId) {
      const revisions: Doc<"agent_task_revisions">[] = await ctx.db.query("agent_task_revisions").withIndex("by_task", (q: any) => q.eq("task_id", taskId)).collect();
      for (const r of revisions) if (r.changed_fields.includes("prompt") && String(r.actor_user_id) !== me) out.add(String(r.actor_user_id));
    }
  }
  return out;
}

/**
 * Record that `from` put input into a session they do not run: a send, a
 * mention, an answer, a task, a trigger prompt edit. One row per session and
 * person. A message from another session also brings that session's own
 * outside input along, so the record follows work passed between sessions.
 */
export async function recordOutsideInput(
  ctx: Ctx,
  conversation: Pick<Doc<"conversations">, "_id" | "user_id">,
  from: Id<"users"> | undefined,
  via: "message" | "trigger",
  fromConversation?: Id<"conversations">,
): Promise<void> {
  const people = new Set<string>();
  if (from && String(from) !== String(conversation.user_id)) people.add(String(from));
  if (fromConversation && String(fromConversation) !== String(conversation._id)) {
    const source: Doc<"conversations"> | null = await ctx.db.get(fromConversation);
    if (source) for (const p of await outsideInput(ctx, source, conversation.user_id)) people.add(p);
  }
  const now = Date.now();
  for (const p of people) {
    const userId = p as Id<"users">;
    const had = await ctx.db
      .query("session_outside_input")
      .withIndex("by_conversation_user", (q: any) => q.eq("conversation_id", conversation._id).eq("user_id", userId))
      .first();
    if (!had) await ctx.db.insert("session_outside_input", { conversation_id: conversation._id, user_id: userId, via, at: now });
  }
}

/**
 * A live give that lets this session read the row: a manager answered an
 * access ask with Give for this session, on this session or one it came from,
 * and the reading user runs the session the give was for.
 */
async function givenFor(ctx: Ctx, row: SecretRow, chain: Doc<"conversations">[], userId: Id<"users">, now: number): Promise<boolean> {
  for (const c of chain) {
    if (String(c.user_id) !== String(userId)) continue;
    const a: Doc<"secret_approvals"> | null = await ctx.db
      .query("secret_approvals")
      .withIndex("by_secret_conversation", (q: any) => q.eq("secret_id", row._id).eq("conversation_id", c._id))
      .first();
    // A give holds for the hours any approval does, while the reading session is active.
    if (a?.via === "give" && approvalHolds(a, chain[0], now)) return true;
  }
  return false;
}

/**
 * Whether these rows may leave, and if not why: an error to print, or the
 * approval a person must give (SecretNeedsApproval). Ask first runs here too,
 * after access, so one card covers every secret the read still needs.
 */
export async function readGate(
  ctx: Ctx,
  userId: Id<"users">,
  rows: SecretRow[],
  kind: "read" | "revealed",
  conversationId: Id<"conversations"> | undefined,
  purpose: SecretReadPurpose,
  why: string | undefined,
): Promise<SecretNeedsApproval | { error: string } | null> {
  const judge: VaultJudge = await vaultAccessFor(ctx, userId);
  if (kind === "revealed") {
    for (const row of rows) {
      const role = judge.roleOf(row);
      if (!atLeast(role, "use")) return { error: await accessRefusal(ctx, row, role, "use") };
    }
    return null;
  }
  const conversation: Doc<"conversations"> | null = conversationId ? await ctx.db.get(conversationId) : null;
  const chain = conversation ? await lineage(ctx, conversation) : [];
  const now = Date.now();
  const restricted = rows.filter((r) => isRestricted(r.access as any));
  for (const row of restricted) {
    const role = judge.roleOf(row);
    if (atLeast(role, "use")) continue;
    if (!(await givenFor(ctx, row, chain, userId, now))) return { error: await accessRefusal(ctx, row, role, "use") };
  }
  // Teammates' input: a restricted secret someone in this session's context cannot use asks a person first.
  const outsideBy = new Map<string, Id<"users">[]>();
  if (conversation && restricted.length) {
    const outside = await outsideInput(ctx, conversation, userId);
    const judges = new Map<string, VaultJudge>();
    for (const p of outside) judges.set(p, await vaultAccessFor(ctx, p as Id<"users">));
    for (const row of restricted) {
      const lacking = [...outside].filter((p) => !atLeast(judges.get(p)!.roleOf(row), "use"));
      if (lacking.length) outsideBy.set(String(row._id), lacking as Id<"users">[]);
    }
  }
  return await askFirstGate(ctx, userId, rows, conversationId, purpose, why, outsideBy);
}
