// Ask first's gate on an agent's read (docs/architecture/vault.md): whether a
// session's approval still holds, and the decision a read files when it does
// not. secrets.ts runs it inside the read; it lives here so the decision path
// (askCore) is not part of the vault module itself.

import { APPROVE_FOR_SESSION, DENY, SECRET_APPROVAL_TTL_MS, type SecretNeedsApproval, type SecretReadPurpose } from "@codecast/shared/contracts/secrets";
import type { Doc, Id } from "../_generated/dataModel";
import { askCore } from "../sessionDecisions";
import { ASKS_TO_USE, approvalContext, approvalSecrets, joinNames, recordSecretEvent } from "./secretApprovals";
import { displayName } from "./displayNames";

type SecretRow = Doc<"secrets">;

/** An approval lets its session read while the session is active, for SECRET_APPROVAL_TTL_MS at most. */
export const approvalHolds = (a: Doc<"secret_approvals"> | null | undefined, conversation: any, now: number) =>
  a?.status === "approved" && now - a.at < SECRET_APPROVAL_TTL_MS && conversation?.status === "active";

/**
 * Ask first: every gated secret of an agent's read needs an approval for
 * that conversation. Without one, a decision is filed on the conversation
 * (or the open one reused, its why rewritten when a newer one comes) and the
 * read answers with it instead of values.
 * Only the conversation's owner reads under its approval, so naming someone
 * else's approved session lends nothing.
 */
export async function askFirstGate(
  ctx: any,
  userId: Id<"users">,
  rows: SecretRow[],
  conversationId: Id<"conversations"> | undefined,
  purpose: SecretReadPurpose,
  why: string | undefined,
  // Restricted rows this session holds input on from people without use (lib/secretReadGate.ts): gated like Ask first.
  outsideBy: Map<string, Id<"users">[]> = new Map(),
  // Rows a manager's live give already opens for this session (lib/secretReadGate.ts givenFor): a person's
  // yes for this session and the ones it starts, so nothing here asks again or rewrites the give.
  given: ReadonlySet<string> = new Set(),
): Promise<SecretNeedsApproval | { error: string } | null> {
  const gated = rows.filter((r) => !given.has(String(r._id)) && (r.ask_first || outsideBy.has(String(r._id))));
  if (!gated.length) return null;
  const conversation: any = conversationId ? await ctx.db.get(conversationId) : null;
  // An ended session's approval lends nothing: its id is visible to every other session of the user.
  if (!conversation || !conversation.session_id || String(conversation.user_id) !== String(userId) || conversation.status !== "active") {
    return { error: `${gated[0].name} ${gated[0].ask_first ? "is Ask first" : "is restricted"}: a person approves each session's use, so read it from inside your own live agent session` };
  }
  const now = Date.now();
  const approvals: { decision: string; secret: string }[] = [];
  const fresh: { row: SecretRow; existing: Doc<"secret_approvals"> | null }[] = [];
  for (const row of gated) {
    const existing = await ctx.db
      .query("secret_approvals")
      .withIndex("by_secret_conversation", (q: any) => q.eq("secret_id", row._id).eq("conversation_id", conversation._id))
      .first();
    // An approval covers the outside input it named: input from someone new since asks again.
    const covered = (outsideBy.get(String(row._id)) ?? []).every((p) => existing?.outside?.some((o: Id<"users">) => String(o) === String(p)));
    if (approvalHolds(existing, conversation, now) && covered) continue;
    // A live give is never rewritten into a card (a lapsed one is over, and may be).
    if (existing?.via === "give" && approvalHolds(existing, conversation, now)) continue;
    const open = existing?.status === "pending" ? await ctx.db.get(existing.decision_id) : null;
    if (open?.status === "pending") {
      // A newer why rewrites the open decision in place; a repeat without one leaves it as asked.
      const context_md = approvalContext(await approvalSecrets(ctx, open._id), purpose, why);
      if (why?.trim() && open.context_md !== context_md) await ctx.db.patch(open._id, { context_md, updated_at: now });
      approvals.push({ decision: open.short_id, secret: row.name });
      continue;
    }
    fresh.push({ row, existing });
  }
  // Every secret this read still needs goes on one decision: one Approve, and at most one Touch ID, opens them all.
  if (fresh.length) {
    const batch = fresh.map((f) => f.row);
    const names = joinNames(batch.map((r) => r.name));
    // Everyone whose input made a row ask, named on the card as what is known, never as who asked.
    const outside = [...new Set(batch.flatMap((r) => (outsideBy.get(String(r._id)) ?? []).map(String)))] as Id<"users">[];
    const held = outside.length ? ` · holds input from ${joinNames(await Promise.all(outside.map(async (id) => displayName(await ctx.db.get(id)))))}, without access` : "";
    const asked = await askCore(ctx, { userId: conversation.user_id }, {
      session_id: conversation.session_id,
      question: `${conversation.title || conversation.short_id || "A session"}${ASKS_TO_USE}${names}${held}`,
      options: [{ label: APPROVE_FOR_SESSION }, { label: DENY }],
      context_md: approvalContext(batch, purpose, why),
      category: "access",
      blocking: true,
    });
    if (asked?.error) return { error: `Could not ask for ${names}: ${asked.error}` };
    if (batch.some((r) => r.touch_id)) await ctx.db.patch(asked.id, { touch_id: true });
    for (const { row, existing } of fresh) {
      const rowOutside = outsideBy.get(String(row._id));
      const fields = { decision_id: asked.id, status: "pending" as const, approved_by: undefined, at: now, via: undefined, outside: rowOutside?.length ? rowOutside : undefined };
      if (existing) await ctx.db.patch(existing._id, fields);
      else await ctx.db.insert("secret_approvals", { secret_id: row._id, workspace: row.workspace, conversation_id: conversation._id, ...fields });
      await recordSecretEvent(ctx, row, "approval_requested", { actor: userId, conversation_id: conversation._id, purpose, decision_id: asked.id });
      approvals.push({ decision: asked.short_id, secret: row.name });
    }
  }
  if (!approvals.length) return null;
  const ids = [...new Set(approvals.map((a) => a.decision))].join(", ");
  const names = approvals.map((a) => a.secret).join(", ");
  return {
    needs_approval: approvals[0],
    approvals,
    // Said as what gated it: Ask first, or input in this session from someone without access.
    message: `${names} ${approvals.length > 1 ? "need" : "needs"} a person's yes for this session (${gated.every((r) => r.ask_first) ? "Ask first" : "it holds input from someone without access"}) in ${ids}. End your turn dormant naming ${ids}; the answer wakes you, then run the same command again.`,
  };
}
