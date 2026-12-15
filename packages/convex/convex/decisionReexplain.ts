// Re-explain on a decision card. A reader who can see the card taps
// Re-explain (or a nudge: simpler, an example, what if I say no) and the
// card's explanation is rewritten in place. Nothing else on the card moves:
// the question, the options, what each answer does, its category and holder.
//
// The store's reexplainDecision action lands here (requestCore) through the
// dispatch side effect: it checks the reader may read the card, marks the
// row's `reexplain` pending under the window's client id, counts the tap
// (`reexplain_count`, a sign the card was hard to read) and schedules
// `rewrite`. The rewrite always starts from the asker's own words, never from
// an earlier rewrite, so taps do not drift. `apply` keeps those words in
// `context_original_md` and puts the rewrite in `context_md`; restoreCore puts
// them back. An asker that writes new context (cast decide edit, a re-ask)
// clears both in sessionDecisions, since its new words are the original now.

import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { findDecision, userMayRead } from "./lib/decisionAccess";
import { bumpWindow } from "./ipRateLimit";
import { callModel } from "./lib/anthropic";
import { reexplainRequest } from "./lib/decisionReexplainPrompt";
import { isReexplainStyle, REEXPLAIN_EXPIRE_MS, type ReexplainStyle } from "@codecast/shared/contracts/decisionReexplain";

/** Taps one person may spend in an hour, across every card. */
export const REEXPLAIN_RATE = { max: 30, window_ms: 60 * 60 * 1000 };
const REEXPLAIN_TIMEOUT_MS = 60_000;

/** The asker's own words on a row, whether or not a rewrite is showing. */
export const originalContext = (row: Pick<Doc<"session_decisions">, "context_md" | "context_original_md">): string =>
  row.context_original_md ?? row.context_md ?? "";

type Refusal = { error: string };

async function readableOpenCard(ctx: MutationCtx, userId: Id<"users">, decision: string): Promise<Doc<"session_decisions"> | Refusal> {
  const row = await findDecision(ctx, decision);
  if (!row || !(await userMayRead(ctx, userId, row))) return { error: "This card could not be found" };
  return row;
}

/** Ask for the card in other words. A refusal is returned, not thrown: the outbox would redrive a throw forever. */
export async function requestCore(
  ctx: MutationCtx,
  userId: Id<"users">,
  args: { decision: string; style: string; client_id: string },
): Promise<{ ok: true } | Refusal> {
  if (!isReexplainStyle(args.style)) return { error: "Unknown way to explain" };
  if (!args.client_id) return { error: "Missing client id" };
  const row = await readableOpenCard(ctx, userId, args.decision);
  if ("error" in row) return row;
  // A redriven send finds its own request and stops there.
  if (row.reexplain?.client_id === args.client_id) return { ok: true };
  if (row.status !== "pending") return { error: "This card is already answered" };
  if (row.reexplain?.status === "pending" && Date.now() - row.reexplain.at < REEXPLAIN_EXPIRE_MS) return { error: "Already rewriting this card" };
  const limited = await bumpWindow(ctx.db, `reexplain:${userId}`, REEXPLAIN_RATE.max, REEXPLAIN_RATE.window_ms);
  if (!limited.ok) return { error: "Too many rewrites this hour; try again later" };
  await ctx.db.patch(row._id, {
    reexplain: { client_id: args.client_id, style: args.style, status: "pending", at: Date.now(), user_id: userId },
    reexplain_count: (row.reexplain_count ?? 0) + 1,
  });
  await ctx.scheduler.runAfter(0, internal.decisionReexplain.rewrite, { id: row._id, client_id: args.client_id });
  await ctx.scheduler.runAfter(REEXPLAIN_EXPIRE_MS, internal.decisionReexplain.settle, { id: row._id, client_id: args.client_id, error: "Took too long" });
  return { ok: true };
}

/** Put the asker's own words back. */
export async function restoreCore(ctx: MutationCtx, userId: Id<"users">, args: { decision: string }): Promise<{ ok: true } | Refusal> {
  const row = await readableOpenCard(ctx, userId, args.decision);
  if ("error" in row) return row;
  if (row.context_original_md === undefined) return { ok: true };
  await ctx.db.patch(row._id, { context_md: row.context_original_md || undefined, context_original_md: undefined });
  return { ok: true };
}

/** The dispatch side effects (dispatch.ts): a reader's rewrite of the card's explanation, and the way back. A refusal is returned, not thrown. */
export const REEXPLAIN_SIDE_EFFECTS: Record<string, (ctx: any, userId: Id<"users">, args: any) => Promise<unknown>> = {
  reexplainDecision: async (ctx, userId, [decision, style, client_id]: [string, string, string]) => requestCore(ctx, userId, { decision, style, client_id }),
  restoreDecisionContext: async (ctx, userId, [decision]: [string]) => restoreCore(ctx, userId, { decision }),
};

export const row = internalQuery({
  args: { id: v.id("session_decisions") },
  handler: async (ctx, args): Promise<Doc<"session_decisions"> | null> => ctx.db.get(args.id),
});

/**
 * Land a rewrite, or mark the request failed. Only the request still on the
 * row settles, and a rewrite lands only on an open card whose asker has not
 * written new words since it was read (`from`).
 */
export const settle = internalMutation({
  args: { id: v.id("session_decisions"), client_id: v.string(), text: v.optional(v.string()), from: v.optional(v.string()), error: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.id);
    if (!row?.reexplain || row.reexplain.client_id !== args.client_id || row.reexplain.status !== "pending") return;
    const request = row.reexplain;
    const fits = args.text !== undefined && args.from === originalContext(row) && row.status === "pending";
    if (!fits) {
      const error = args.error ?? (row.status !== "pending" ? "This card is already answered" : "The card changed while it was being rewritten");
      await ctx.db.patch(row._id, { reexplain: { ...request, status: "failed", error } });
      return;
    }
    await ctx.db.patch(row._id, {
      context_original_md: originalContext(row),
      context_md: args.text,
      reexplain: { ...request, status: "done" },
    });
  },
});

/** Rewrite one pending request's card from the asker's own words. */
export const rewrite = internalAction({
  args: { id: v.id("session_decisions"), client_id: v.string() },
  handler: async (ctx, args): Promise<void> => {
    const card: Doc<"session_decisions"> | null = await ctx.runQuery(internal.decisionReexplain.row, { id: args.id });
    if (!card?.reexplain || card.reexplain.client_id !== args.client_id || card.reexplain.status !== "pending") return;
    const from = originalContext(card);
    const style = card.reexplain.style as ReexplainStyle;
    const reply = await callModel({
      ...reexplainRequest({ question: card.question, options: card.options, context_md: from }, style),
      label: "Decision re-explain",
      timeout_ms: REEXPLAIN_TIMEOUT_MS,
      gate: { ctx, scope: { conversationId: card.conversation_id } },
    }).catch(() => null);
    // A reply cut off at max_tokens is half an explanation: fail it rather than show it.
    const text = reply && reply.stop_reason !== "max_tokens" ? reply.text.trim() : "";
    await ctx.runMutation(internal.decisionReexplain.settle, text
      ? { id: args.id, client_id: args.client_id, text, from }
      : { id: args.id, client_id: args.client_id, error: "Could not rewrite the explanation" });
  },
});
