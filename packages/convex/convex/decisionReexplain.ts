// Re-explain on a decision card. A reader who can see the card taps
// Re-explain (or a nudge: simpler, an example, what if I say no) and gets the
// card's explanation in other words, for them alone. The card itself never
// changes: context_md stays the asker's words for every other reader, the
// holder, the asking agent's `cast decide show`, the digest and the parsers
// that read it. Each reader's rewrite is their entry in `reexplains`.
//
// The store's reexplainDecision action lands here (requestCore) through the
// dispatch side effect: it checks the reader may read the card, marks the
// reader's entry pending under the window's client id, counts the tap
// (`reexplain_count`, a sign the card was hard to read) and schedules
// `rewrite`, which always starts from the asker's words. `settle` puts the
// rewrite in the entry; restoreCore drops the entry (Original). An asker that
// writes new words (cast decide edit, a re-ask) clears every entry in
// sessionDecisions, since they were written against the old ones.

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

type Entry = NonNullable<Doc<"session_decisions">["reexplains"]>[number];

/** A reader's own rewrite request on a card, if they made one. */
export const readerEntry = (row: Pick<Doc<"session_decisions">, "reexplains">, userId: Id<"users">): Entry | undefined =>
  row.reexplains?.find((e) => e.user_id === userId);

const withEntry = (row: Pick<Doc<"session_decisions">, "reexplains">, entry: Entry): Entry[] =>
  [...(row.reexplains ?? []).filter((e) => e.user_id !== entry.user_id), entry];

type Refusal = { error: string };

async function readableCard(ctx: MutationCtx, userId: Id<"users">, decision: string): Promise<Doc<"session_decisions"> | Refusal> {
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
  const row = await readableCard(ctx, userId, args.decision);
  if ("error" in row) return row;
  const mine = readerEntry(row, userId);
  // A redriven send finds its own request and stops there.
  if (mine?.client_id === args.client_id) return { ok: true };
  if (row.status !== "pending") return { error: "This card is already answered" };
  if (mine?.status === "pending" && Date.now() - mine.at < REEXPLAIN_EXPIRE_MS) return { error: "Already rewriting this card" };
  const limited = await bumpWindow(ctx.db, `reexplain:${userId}`, REEXPLAIN_RATE.max, REEXPLAIN_RATE.window_ms);
  if (!limited.ok) return { error: "Too many rewrites this hour; try again later" };
  await ctx.db.patch(row._id, {
    reexplains: withEntry(row, { user_id: userId, client_id: args.client_id, style: args.style, status: "pending", at: Date.now() }),
    reexplain_count: (row.reexplain_count ?? 0) + 1,
  });
  const ref = { id: row._id, user_id: userId, client_id: args.client_id };
  await ctx.scheduler.runAfter(0, internal.decisionReexplain.rewrite, ref);
  await ctx.scheduler.runAfter(REEXPLAIN_EXPIRE_MS, internal.decisionReexplain.settle, { ...ref, error: "Took too long" });
  return { ok: true };
}

/** Back to the asker's words: the reader's rewrite goes. */
export async function restoreCore(ctx: MutationCtx, userId: Id<"users">, args: { decision: string }): Promise<{ ok: true } | Refusal> {
  const row = await readableCard(ctx, userId, args.decision);
  if ("error" in row) return row;
  if (!readerEntry(row, userId)) return { ok: true };
  const rest = (row.reexplains ?? []).filter((e) => e.user_id !== userId);
  await ctx.db.patch(row._id, { reexplains: rest.length ? rest : undefined });
  return { ok: true };
}

/** The dispatch side effects (dispatch.ts): a reader's rewrite of the card's explanation, and the way back. */
export const REEXPLAIN_SIDE_EFFECTS: Record<string, (ctx: any, userId: Id<"users">, args: any) => Promise<unknown>> = {
  reexplainDecision: async (ctx, userId, [decision, style, client_id]: [string, string, string]) => requestCore(ctx, userId, { decision, style, client_id }),
  restoreDecisionContext: async (ctx, userId, [decision]: [string]) => restoreCore(ctx, userId, { decision }),
};

export const row = internalQuery({
  args: { id: v.id("session_decisions") },
  handler: async (ctx, args): Promise<Doc<"session_decisions"> | null> => ctx.db.get(args.id),
});

/**
 * Land a reader's rewrite, or mark their request failed. Only the request
 * still in their entry settles, and a rewrite lands only on an open card whose
 * asker has not written new words since it was read (`from`).
 */
export const settle = internalMutation({
  args: { id: v.id("session_decisions"), user_id: v.id("users"), client_id: v.string(), text: v.optional(v.string()), from: v.optional(v.string()), error: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.id);
    const entry = row && readerEntry(row, args.user_id);
    if (!row || !entry || entry.client_id !== args.client_id || entry.status !== "pending") return;
    const fits = args.text !== undefined && args.from === (row.context_md ?? "") && row.status === "pending";
    const settled: Entry = fits
      ? { ...entry, status: "done", text: args.text }
      : { ...entry, status: "failed", error: args.error ?? (row.status !== "pending" ? "This card is already answered" : "The card changed while it was being rewritten") };
    await ctx.db.patch(row._id, { reexplains: withEntry(row, settled) });
  },
});

/** Rewrite one reader's pending request from the asker's words. */
export const rewrite = internalAction({
  args: { id: v.id("session_decisions"), user_id: v.id("users"), client_id: v.string() },
  handler: async (ctx, args): Promise<void> => {
    const card: Doc<"session_decisions"> | null = await ctx.runQuery(internal.decisionReexplain.row, { id: args.id });
    const entry = card && readerEntry(card, args.user_id);
    if (!card || !entry || entry.client_id !== args.client_id || entry.status !== "pending") return;
    const from = card.context_md ?? "";
    const reply = await callModel({
      ...reexplainRequest({ question: card.question, options: card.options, context_md: from }, entry.style as ReexplainStyle),
      label: "Decision re-explain",
      timeout_ms: REEXPLAIN_TIMEOUT_MS,
      gate: { ctx, scope: { conversationId: card.conversation_id } },
    }).catch(() => null);
    // A reply cut off at max_tokens is half an explanation: fail it rather than show it.
    const text = reply && reply.stop_reason !== "max_tokens" ? reply.text.trim() : "";
    const ref = { id: args.id, user_id: args.user_id, client_id: args.client_id };
    await ctx.runMutation(internal.decisionReexplain.settle, text ? { ...ref, text, from } : { ...ref, error: "Could not rewrite the explanation" });
  },
});
