// The access half of a value leaving the Vault (docs/architecture/vault.md,
// Access): run inside secrets.recordReads, beside the event, before any value
// is decrypted. A reveal on the web needs use. An agent's read needs use, or a
// session give a manager made. Ask first (lib/secretAskFirst.ts) runs after it.

import type { Doc, Id } from "../_generated/dataModel";
import { atLeast, isRestricted } from "@codecast/shared/contracts/secretAccess";
import type { SecretNeedsApproval, SecretReadPurpose } from "@codecast/shared/contracts/secrets";
import { accessRefusal, giveStands, vaultAccessFor, type VaultJudge } from "./secretAccess";
import { approvalHolds, askFirstGate } from "./secretAskFirst";

type Ctx = { db: any };
type SecretRow = Doc<"secrets">;

/** Links from a session to the session it came from: a subagent, a fork, a spawn, a handoff. */
const LINEAGE_LINKS = ["parent_conversation_id", "forked_from", "spawned_by_conversation_id", "handed_off_from_conversation_id"] as const;
const LINEAGE_MAX = 8;

/** The session and every session it came from, nearest first, at most LINEAGE_MAX. */
async function lineage(ctx: Ctx, conversation: Doc<"conversations">): Promise<Doc<"conversations">[]> {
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
 * A live give that lets this session read the row: a manager answered an
 * access ask with Give for this session, on this session or one it came from
 * that the same account runs. A give is for one account: a teammate's fork of
 * a given session runs under the teammate and is not covered.
 */
async function givenFor(ctx: Ctx, row: SecretRow, chain: Doc<"conversations">[], userId: Id<"users">, now: number): Promise<boolean> {
  for (const c of chain) {
    // The walk stops at the first session another account runs: a give is for one account.
    if (String(c.user_id) !== String(userId)) break;
    const a: Doc<"secret_approvals"> | null = await ctx.db
      .query("secret_approvals")
      .withIndex("by_secret_conversation", (q: any) => q.eq("secret_id", row._id).eq("conversation_id", c._id))
      .first();
    // While the given session's approval holds and the reading session is active.
    if (a?.via === "give" && approvalHolds(a, c, now) && chain[0].status === "active" && (await giveStands(ctx, row, userId, a.at))) return true;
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
      if (!atLeast(role, "use")) return { error: await accessRefusal(ctx, row, role, "use", userId) };
    }
    return null;
  }
  // Every row: a person who just left the team reads nothing, open secrets included (judged where the read is recorded).
  for (const row of rows) {
    if (isRestricted(row.access as any)) continue;
    const role = judge.roleOf(row);
    if (!atLeast(role, "use")) return { error: await accessRefusal(ctx, row, role, "use", userId) };
  }
  const restricted = rows.filter((r) => isRestricted(r.access as any));
  // Only a restricted secret needs the session and where it came from: an open one reads as before.
  const conversation: Doc<"conversations"> | null = restricted.length && conversationId ? await ctx.db.get(conversationId) : null;
  const chain = conversation ? await lineage(ctx, conversation) : [];
  const now = Date.now();
  const given = new Set<string>();
  for (const row of restricted) {
    if (await givenFor(ctx, row, chain, userId, now)) given.add(String(row._id));
    else if (!atLeast(judge.roleOf(row), "use")) return { error: await accessRefusal(ctx, row, judge.roleOf(row), "use", userId) };
  }
  return await askFirstGate(ctx, userId, rows, conversationId, purpose, why, given);
}
