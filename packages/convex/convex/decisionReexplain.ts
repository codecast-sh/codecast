// Re-explain on a decision card. A reader who can see the card taps
// Re-explain (or a nudge: simpler, an example, what if I say no) and gets the
// card's explanation in other words, for them alone. The card itself never
// changes: context_md stays the asker's words for every other reader, the
// holder, the asking agent's `cast decide show`, the digest and the parsers
// that read it. Each reader's rewrite is their own row in
// `decision_reexplains`, and a viewer's feed joins in only theirs
// (viewerReexplain, read by sessionDecisions decisionRowsForViewer).
//
// The store's reexplainDecision action lands here (requestCore) through the
// dispatch side effect: it checks the reader may read the card, marks their
// row pending under the window's client id and schedules `rewrite`, which
// always starts from the asker's words. `settle` puts the rewrite in the row;
// restoreCore deletes it (Original). An asker that writes new words (cast
// decide edit, a re-ask) clears every reader's row (clearReexplains), since
// they were written against the old ones.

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

type Entry = Doc<"decision_reexplains">;
type Db = { db: { query: MutationCtx["db"]["query"] } };

/** A reader's own rewrite request on a card, if they made one. */
export const readerEntry = (ctx: Db, decisionId: Id<"session_decisions">, userId: Id<"users">): Promise<Entry | null> =>
  ctx.db.query("decision_reexplains").withIndex("by_decision_user", (q) => q.eq("decision_id", decisionId).eq("user_id", userId)).first();

/** The viewer's own rewrite as their feed carries it on the card's row (`reexplain`), or null. */
export async function viewerReexplain(ctx: Db, decisionId: Id<"session_decisions">, userId: Id<"users">) {
  const mine = await readerEntry(ctx, decisionId, userId);
  if (!mine) return null;
  const { client_id, style, status, at, text, error } = mine;
  return { client_id, style, status, at, ...(text !== undefined ? { text } : {}), ...(error !== undefined ? { error } : {}) };
}

/** Every reader's rewrite goes: the asker wrote new words, a new question or new options. */
export async function clearReexplains(ctx: { db: any }, decisionId: Id<"session_decisions">): Promise<void> {
  const rows: Entry[] = await ctx.db.query("decision_reexplains").withIndex("by_decision_user", (q: any) => q.eq("decision_id", decisionId)).collect();
  for (const r of rows) await ctx.db.delete(r._id);
}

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
  const mine = await readerEntry(ctx, row._id, userId);
  // A redriven send finds its own request and stops there.
  if (mine?.client_id === args.client_id) return { ok: true };
  if (row.status !== "pending") return { error: "This card is already answered" };
  if (mine?.status === "pending" && Date.now() - mine.at < REEXPLAIN_EXPIRE_MS) return { error: "Already rewriting this card" };
  const limited = await bumpWindow(ctx.db, `reexplain:${userId}`, REEXPLAIN_RATE.max, REEXPLAIN_RATE.window_ms);
  if (!limited.ok) return { error: "Too many rewrites this hour; try again later" };
  const request = { client_id: args.client_id, style: args.style, status: "pending" as const, at: Date.now(), text: undefined, error: undefined };
  if (mine) await ctx.db.patch(mine._id, request);
  else await ctx.db.insert("decision_reexplains", { decision_id: row._id, user_id: userId, ...request });
  const ref = { id: row._id, user_id: userId, client_id: args.client_id };
  await ctx.scheduler.runAfter(0, internal.decisionReexplain.rewrite, ref);
  await ctx.scheduler.runAfter(REEXPLAIN_EXPIRE_MS, internal.decisionReexplain.settle, { ...ref, error: "Took too long" });
  return { ok: true };
}

/** Back to the asker's words: the reader's rewrite goes. */
export async function restoreCore(ctx: MutationCtx, userId: Id<"users">, args: { decision: string }): Promise<{ ok: true } | Refusal> {
  const row = await readableCard(ctx, userId, args.decision);
  if ("error" in row) return row;
  const mine = await readerEntry(ctx, row._id, userId);
  if (mine) await ctx.db.delete(mine._id);
  return { ok: true };
}

/** The dispatch side effects (dispatch.ts): a reader's rewrite of the card's explanation, and the way back. */
export const REEXPLAIN_SIDE_EFFECTS: Record<string, (ctx: any, userId: Id<"users">, args: any) => Promise<unknown>> = {
  reexplainDecision: async (ctx, userId, [decision, style, client_id]: [string, string, string]) => requestCore(ctx, userId, { decision, style, client_id }),
  restoreDecisionContext: async (ctx, userId, [decision]: [string]) => restoreCore(ctx, userId, { decision }),
};

export const forRewrite = internalQuery({
  args: { id: v.id("session_decisions"), user_id: v.id("users") },
  handler: async (ctx, args): Promise<{ card: Doc<"session_decisions">; entry: Entry } | null> => {
    const card = await ctx.db.get(args.id);
    const entry = card && (await readerEntry(ctx, card._id, args.user_id));
    return card && entry ? { card, entry } : null;
  },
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
    const entry = row && (await readerEntry(ctx, row._id, args.user_id));
    if (!row || !entry || entry.client_id !== args.client_id || entry.status !== "pending") return;
    const fits = args.text !== undefined && args.from === (row.context_md ?? "") && row.status === "pending";
    await ctx.db.patch(entry._id, fits
      ? { status: "done", text: args.text }
      : { status: "failed", error: args.error ?? (row.status !== "pending" ? "This card is already answered" : "The card changed while it was being rewritten") });
  },
});

/** Rewrite one reader's pending request from the asker's words. */
export const rewrite = internalAction({
  args: { id: v.id("session_decisions"), user_id: v.id("users"), client_id: v.string() },
  handler: async (ctx, args): Promise<void> => {
    const found: { card: Doc<"session_decisions">; entry: Entry } | null = await ctx.runQuery(internal.decisionReexplain.forRewrite, { id: args.id, user_id: args.user_id });
    if (!found || found.entry.client_id !== args.client_id || found.entry.status !== "pending") return;
    const { card, entry } = found;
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
