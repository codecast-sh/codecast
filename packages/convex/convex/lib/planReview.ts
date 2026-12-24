// A plan's review rounds: the leaf of the plan review kind of decision (docs/architecture/plan-review.md).
//
// A round is the text of a plan as it was asked about, with its hash, written
// once and never changed. The plan's doc shows the current text; a card, a
// note, an approval and (step 4) a diff all point at a round. Only the pure
// rules and the round rows live here: the ask, the answer and the notes are
// lib/planReviewFlow.ts, and nothing here imports sessionDecisions.ts, so the
// answer chokepoint (decisionAccess) can import it.
import type { Doc, Id } from "../_generated/dataModel";
import { canAccessConversation } from "./access";
import { sha256Hex } from "./hash";
import { PLAN_FILE_MAX_BYTES } from "@codecast/shared/contracts/planReview";

type Ctx = { db: any };
type RoundRow = Doc<"plan_rounds">;

export { PLAN_FILE_MAX_BYTES };
export const PLAN_NOTE_MAX_CHARS = 20_000;
export const PLAN_NOTE_QUOTE_MAX_CHARS = 2_000;
export const PLAN_NOTES_PER_SAVE = 100;
export const PLAN_NOTES_PER_PLAN = 500;

/** The two answers, by option index: the card is a decision with exactly these. */
export const PLAN_OPTIONS = [
  { label: "Approve", description: "Start on this text" },
  { label: "Request changes", description: "Send every note to the session" },
];
export const APPROVE = 0;
export const CHANGES = 1;

export const PLAN_ANSWER_ONLY_FROM_PLAN = "A plan review is answered from the plan's page: Approve, or Request changes with your notes";

/** The doc key of a plan that lives in a file of a session: one plan per file per session, so the next round finds it. */
export const planFileSource = (conversationId: string, path: string): string => `planfile/${conversationId}/${path}`;

/** The refusal every generic answer path returns for a plan review row: only lib/planReviewFlow answers it (by.plan_review). A dismissal says nothing to the session, so it stays open to every path. */
export function planReviewRefusal(row: { plan_review?: unknown }, by: { plan_review?: boolean }, verdict?: { status?: string }): string | null {
  return row.plan_review && !by.plan_review && verdict?.status !== "dismissed" ? PLAN_ANSWER_ONLY_FROM_PLAN : null;
}

/** Is this the same review card, or are both plain cards? A plan's card is joined only by a re-ask of the same plan and round, and a plain question never joins one. */
export const sameReviewCard = (a: { plan_id: unknown; round: number } | undefined | null, b: { plan_id: unknown; round: number } | undefined | null): boolean =>
  !a && !b ? true : !!a && !!b && String(a.plan_id) === String(b.plan_id) && a.round === b.round;

/**
 * What a source line says once its Markdown is gone, which is what the rail's quote holds: a quote is the words of a
 * rendered block (a heading without its #, a bullet without its dash, bold without its stars, a link's text without its
 * address, a table row's cells without their pipes), so both sides are compared in that form.
 */
export const plainWords = (line: string): string =>
  line
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)+/, "")
    .replace(/[*_`~|]/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** The 1-based line of a round's text that a quote starts on: the line holding its first non-empty line (as words, Markdown aside), told apart by the quote's second line when several hold it. Null when the text no longer holds it. */
export const lineOf = (text: string, quote: string): number | null => {
  const wanted = quote.split("\n").map(plainWords).filter((l) => l.length > 0);
  if (wanted.length === 0) return null;
  const lines = text.split("\n").map(plainWords);
  const at = lines.flatMap((l, i) => (l.includes(wanted[0]) ? [i] : []));
  if (at.length === 0) return null;
  const next = wanted[1];
  const follows = next ? at.find((i) => lines.slice(i + 1, i + 4).some((l) => l.includes(next))) : undefined;
  return (follows ?? at[0]) + 1;
};

export async function latestRound(ctx: Ctx, planId: Id<"plans">): Promise<RoundRow | null> {
  return (await ctx.db.query("plan_rounds").withIndex("by_plan_round", (q: any) => q.eq("plan_id", planId)).order("desc").first()) ?? null;
}

export async function roundOf(ctx: Ctx, planId: Id<"plans">, round: number): Promise<RoundRow | null> {
  return (await ctx.db.query("plan_rounds").withIndex("by_plan_round", (q: any) => q.eq("plan_id", planId).eq("round", round)).first()) ?? null;
}

/**
 * The round for this text: the latest one when it is the same text (a retried
 * save, a re-run of the command), else the next. Never changes a row.
 */
export async function recordRound(ctx: Ctx, o: { planId: Id<"plans">; conversationId: Id<"conversations">; text: string; path?: string; now?: number }): Promise<{ round: RoundRow; created: boolean }> {
  const hash = await sha256Hex(o.text);
  const latest = await latestRound(ctx, o.planId);
  if (latest && latest.hash === hash) return { round: latest, created: false };
  const fields = { plan_id: o.planId, conversation_id: o.conversationId, round: (latest?.round ?? 0) + 1, text: o.text, hash, ...(o.path ? { path: o.path } : {}), created_at: o.now ?? Date.now() };
  const id = await ctx.db.insert("plan_rounds", fields);
  return { round: { ...fields, _id: id, _creationTime: fields.created_at } as RoundRow, created: true };
}

/**
 * A plan-mode plan saved again (docs.create, the daemon's ExitPlanMode sync) is
 * a round of its plan too. The doc names the plan; a doc with no plan, or no
 * session, has no rounds.
 */
export async function recordPlanModeRound(ctx: Ctx, docId: Id<"docs">, text: string): Promise<void> {
  const doc = await ctx.db.get(docId);
  // A plan in a file records its round when it is asked about (askPlanReview), with the file's own text.
  if (!doc?.plan_id || !doc.conversation_id || doc.source_file?.startsWith("planfile/") || !text.trim() || new TextEncoder().encode(text).length > PLAN_FILE_MAX_BYTES) return;
  await recordRound(ctx, { planId: doc.plan_id, conversationId: doc.conversation_id, text });
}

/** The session whose readers read the plan's rounds and notes: the plan's own, which no later change of the plan's text moves. Null when the plan has no round yet. */
export async function planSession(ctx: Ctx, planId: Id<"plans">): Promise<Doc<"conversations"> | null> {
  const round = await latestRound(ctx, planId);
  return round ? (await ctx.db.get(round.conversation_id)) ?? null : null;
}

/** Whether `userId` reads the plan's rounds, their text and notes: whoever reads the session, judged now, so a session made private takes them from everyone it no longer shows. */
export async function mayReadRounds(ctx: Ctx, userId: Id<"users">, planId: Id<"plans">): Promise<boolean> {
  const conversation = await planSession(ctx, planId);
  return !!conversation && (await canAccessConversation(ctx as any, userId, conversation as any));
}

/** The plan review cards of a plan, open or settled, oldest round first. */
export async function reviewRows(ctx: Ctx, planId: Id<"plans">, statuses: ReadonlyArray<string> = ["pending", "answered", "dismissed", "withdrawn"]): Promise<Doc<"session_decisions">[]> {
  const rows = (await Promise.all(statuses.map((status) => ctx.db.query("session_decisions").withIndex("by_plan_review", (q: any) => q.eq("plan_review.plan_id", planId).eq("status", status)).collect()))).flat();
  return rows.sort((a: Doc<"session_decisions">, b: Doc<"session_decisions">) => (a.plan_review?.round ?? 0) - (b.plan_review?.round ?? 0));
}

/** Where a plan stands for the agent that asks again or checks: the text's round, and what the people said of it. */
export type PlanStanding = { state: "approved" | "waiting" | "changes" | "new"; round?: number; hash?: string; short_id?: string };

/** The standing of exactly this text: the latest round when it has the same hash, and its card. Another text is "new". */
export async function standingOf(ctx: Ctx, planId: Id<"plans">, hash: string): Promise<PlanStanding> {
  const latest = await latestRound(ctx, planId);
  if (!latest || latest.hash !== hash) return { state: "new", ...(latest ? { round: latest.round } : {}) };
  const rows = (await reviewRows(ctx, planId)).filter((r) => r.plan_review?.round === latest.round && r.status !== "withdrawn");
  const open = rows.find((r) => r.status === "pending");
  if (open) return { state: "waiting", round: latest.round, hash, short_id: open.short_id };
  const answered = rows.filter((r) => r.status === "answered");
  if (answered.some((r) => r.answer_index === APPROVE)) return { state: "approved", round: latest.round, hash };
  return answered.length ? { state: "changes", round: latest.round, hash } : { state: "new", round: latest.round };
}

/**
 * What a plan's page draws for a plan that lives in a file: the latest round's own text and its hash, for whoever reads
 * the session. What the person reads is then the text the card asks about, and Approve names that text's hash, so
 * nobody approves words they did not read, whatever happened to the doc's copy by hand. Null for any other doc.
 */
export async function shownRound(ctx: Ctx, userId: Id<"users">, planId: Id<"plans">, doc: { source_file?: string } | null): Promise<{ text: string; hash: string } | null> {
  if (!doc?.source_file?.startsWith("planfile/") || !(await mayReadRounds(ctx, userId, planId))) return null;
  const latest = await latestRound(ctx, planId);
  return latest ? { text: latest.text, hash: latest.hash } : null;
}
