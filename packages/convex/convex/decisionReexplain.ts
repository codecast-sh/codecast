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
// dispatch side effect: it checks the reader may read the card and marks their
// row pending under the window's client id. The window also calls `run` at
// once, which records the same request (whichever arrives first) and rewrites
// it inline: the shared scheduler queue can lag minutes behind, so the tap
// never waits on it. A scheduled `rewrite` stays as the fallback for a window
// that went away; `claim` lets only one of them ask the model. A rewrite
// always starts from the card's words as a reader sees them (cardWords: the
// asker's explanation and its attached document). `settle` puts the rewrite in
// the row with a fingerprint of those words; restoreCore clears it (Original).
// A rewrite is shown only while the card still says what it was written from,
// so any writer of the card's words (cast decide edit, a re-ask, a secret
// approval refreshing its question) retires it; edit and re-ask also clear
// every reader's row (clearReexplains). A retired rewrite reaches the reader as
// `cleared` under its own client id, never as nothing, so a window still
// marking that request as rewriting sees it answered and offers the buttons,
// and a stale copy of the card that still holds the rewrite loses to it
// (freshestReexplain).

import { v } from "convex/values";
import { action, internalAction, internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { findDecision, userMayRead } from "./lib/decisionAccess";
import { requireUser } from "./lib/auth";
import { bumpWindow } from "./ipRateLimit";
import { callModel } from "./lib/anthropic";
import { reexplainRequest } from "./lib/decisionReexplainPrompt";
import { decisionWords } from "@codecast/shared/contracts/changeCard";
import { isReexplainStyle, REEXPLAIN_EXPIRE_MS, type ReexplainStyle } from "@codecast/shared/contracts/decisionReexplain";

/** Taps one person may spend in an hour, across every card. */
export const REEXPLAIN_RATE = { max: 30, window_ms: 60 * 60 * 1000 };
const REEXPLAIN_TIMEOUT_MS = 60_000;
/** The scheduled fallback starts this long after the tap, when the window's own run has not claimed the request. */
const FALLBACK_AFTER_MS = 20_000;

type Entry = Doc<"decision_reexplains">;
type Db = { db: { query: MutationCtx["db"]["query"] } };

/** A reader's own rewrite request on a card, if they made one. */
export const readerEntry = (ctx: Db, decisionId: Id<"session_decisions">, userId: Id<"users">): Promise<Entry | null> =>
  ctx.db.query("decision_reexplains").withIndex("by_decision_user", (q) => q.eq("decision_id", decisionId).eq("user_id", userId)).first();

type DocReader = { db: { get: (id: Id<"docs">) => Promise<Doc<"docs"> | null> } };

type CardText = Pick<Doc<"session_decisions">, "_id" | "context_md" | "doc_id">;

/** The card's words as a reader sees them: the asker's explanation, then its attached document. */
export async function cardWords(ctx: DocReader, card: Pick<CardText, "context_md" | "doc_id">): Promise<string> {
  const doc = card.doc_id ? await ctx.db.get(card.doc_id) : null;
  return decisionWords(card.context_md, doc?.content);
}

/** A short fingerprint of the words a rewrite was written from (FNV-1a and length), kept on the reader's row. */
export function wordsFingerprint(words: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < words.length; i++) h = Math.imul(h ^ words.charCodeAt(i), 0x01000193);
  return `${(h >>> 0).toString(16)}:${words.length}`;
}

/** The viewer's own rewrite as their feed carries it on the card's row (`reexplain`), or null. A finished
 *  rewrite of words the card no longer says is not shown. */
export async function viewerReexplain(ctx: Db & DocReader, card: CardText, userId: Id<"users">) {
  const mine = await readerEntry(ctx, card._id, userId);
  if (!mine) return null;
  const { client_id, style, status, at, text, error } = mine;
  if (status === "done" && mine.source !== wordsFingerprint(await cardWords(ctx, card))) return { client_id, style, status: "cleared" as const, at };
  return { client_id, style, status, at, ...(text !== undefined ? { text } : {}), ...(error !== undefined ? { error } : {}) };
}

/** Every reader's rewrite goes: the asker wrote new words, a new question or new options. A pending request ends too
 *  (settle leaves a cleared entry alone). */
export async function clearReexplains(ctx: { db: any }, decisionId: Id<"session_decisions">): Promise<void> {
  const rows: Entry[] = await ctx.db.query("decision_reexplains").withIndex("by_decision_user", (q: any) => q.eq("decision_id", decisionId)).collect();
  for (const r of rows) if (r.status !== "cleared") await ctx.db.patch(r._id, { status: "cleared", text: undefined, error: undefined, source: undefined });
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
  const request = { client_id: args.client_id, style: args.style, status: "pending" as const, at: Date.now(), text: undefined, error: undefined, source: undefined, started_at: undefined };
  if (mine) await ctx.db.patch(mine._id, request);
  else await ctx.db.insert("decision_reexplains", { decision_id: row._id, user_id: userId, ...request });
  const ref = { id: row._id, user_id: userId, client_id: args.client_id };
  await ctx.scheduler.runAfter(FALLBACK_AFTER_MS, internal.decisionReexplain.rewrite, ref);
  await ctx.scheduler.runAfter(REEXPLAIN_EXPIRE_MS, internal.decisionReexplain.settle, { ...ref, error: "Took too long" });
  return { ok: true };
}

/** Back to the asker's words: the reader's rewrite goes. */
export async function restoreCore(ctx: MutationCtx, userId: Id<"users">, args: { decision: string }): Promise<{ ok: true } | Refusal> {
  const row = await readableCard(ctx, userId, args.decision);
  if ("error" in row) return row;
  const mine = await readerEntry(ctx, row._id, userId);
  if (mine && mine.status !== "cleared") await ctx.db.patch(mine._id, { status: "cleared", text: undefined, error: undefined, source: undefined });
  return { ok: true };
}

/** The dispatch side effects (dispatch.ts): a reader's rewrite of the card's explanation, and the way back. */
export const REEXPLAIN_SIDE_EFFECTS: Record<string, (ctx: any, userId: Id<"users">, args: any) => Promise<unknown>> = {
  reexplainDecision: async (ctx, userId, [decision, style, client_id]: [string, string, string]) => requestCore(ctx, userId, { decision, style, client_id }),
  restoreDecisionContext: async (ctx, userId, [decision]: [string]) => restoreCore(ctx, userId, { decision }),
};

/** Take a pending request to the model, once: null when it is settled, someone else's, or already taken. */
export const claim = internalMutation({
  args: { id: v.id("session_decisions"), user_id: v.id("users"), client_id: v.string() },
  handler: async (ctx, args): Promise<{ card: Doc<"session_decisions">; entry: Entry; words: string } | null> => {
    const card = await ctx.db.get(args.id);
    const entry = card && (await readerEntry(ctx, card._id, args.user_id));
    if (!card || !entry || entry.client_id !== args.client_id || entry.status !== "pending") return null;
    if (entry.started_at && Date.now() - entry.started_at < REEXPLAIN_TIMEOUT_MS + 10_000) return null;
    await ctx.db.patch(entry._id, { started_at: Date.now() });
    return { card, entry, words: await cardWords(ctx, card) };
  },
});

/** The window's own request, recorded as the dispatch side effect would (a second arrival finds it and stops). */
export const requestAsCaller = internalMutation({
  args: { decision: v.string(), style: v.string(), client_id: v.string() },
  handler: async (ctx, args): Promise<{ ok: true; id: Id<"session_decisions">; user_id: Id<"users"> } | Refusal> => {
    const userId = await requireUser(ctx);
    const done = await requestCore(ctx, userId, args);
    if ("error" in done) return done;
    const row = await findDecision(ctx, args.decision);
    return row ? { ok: true, id: row._id, user_id: userId } : { error: "This card could not be found" };
  },
});

/**
 * Land a reader's rewrite, or mark their request failed. Only the request
 * still in their entry settles, and a rewrite lands only on an open card that
 * still says the words it was written from (`from`).
 */
export const settle = internalMutation({
  args: { id: v.id("session_decisions"), user_id: v.id("users"), client_id: v.string(), text: v.optional(v.string()), from: v.optional(v.string()), error: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.id);
    const entry = row && (await readerEntry(ctx, row._id, args.user_id));
    if (!row || !entry || entry.client_id !== args.client_id || entry.status !== "pending") return;
    const fits = args.text !== undefined && args.from !== undefined && args.from === (await cardWords(ctx, row)) && row.status === "pending";
    await ctx.db.patch(entry._id, fits
      ? { status: "done", text: args.text, source: wordsFingerprint(args.from!) }
      : { status: "failed", error: args.error ?? (row.status !== "pending" ? "This card is already answered" : "The card changed while it was being rewritten") });
  },
});

async function rewriteNow(ctx: any, ref: { id: Id<"session_decisions">; user_id: Id<"users">; client_id: string }): Promise<void> {
  const found: { card: Doc<"session_decisions">; entry: Entry; words: string } | null = await ctx.runMutation(internal.decisionReexplain.claim, ref);
  if (!found) return;
  const { card, entry, words: from } = found;
  const reply = await callModel({
    ...reexplainRequest({ question: card.question, options: card.options, words: from }, entry.style as ReexplainStyle),
    label: "Decision re-explain",
    timeout_ms: REEXPLAIN_TIMEOUT_MS,
    gate: { ctx, scope: { conversationId: card.conversation_id } },
  }).catch(() => null);
  // A reply cut off at max_tokens is half an explanation: fail it rather than show it.
  const text = reply && reply.stop_reason !== "max_tokens" ? reply.text.trim() : "";
  await ctx.runMutation(internal.decisionReexplain.settle, text ? { ...ref, text, from } : { ...ref, error: "Could not rewrite the explanation" });
}

/** The window's tap, run now: record the request and rewrite it inline, with no scheduler hop. */
export const run = action({
  args: { decision: v.string(), style: v.string(), client_id: v.string() },
  handler: async (ctx, args): Promise<{ ok: true } | Refusal> => {
    const req: { ok: true; id: Id<"session_decisions">; user_id: Id<"users"> } | Refusal = await ctx.runMutation(internal.decisionReexplain.requestAsCaller, args);
    if ("error" in req) return req;
    await rewriteNow(ctx, { id: req.id, user_id: req.user_id, client_id: args.client_id });
    return { ok: true };
  },
});

/** The fallback: rewrite one reader's pending request when no window ran it. */
export const rewrite = internalAction({
  args: { id: v.id("session_decisions"), user_id: v.id("users"), client_id: v.string() },
  handler: async (ctx, args): Promise<void> => rewriteNow(ctx, args),
});
