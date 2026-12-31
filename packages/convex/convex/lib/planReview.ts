// A plan's review rounds: the leaf of the plan review kind of decision (docs/architecture/plan-review.md).
//
// A round is the text of a plan as it was asked about. It keeps no copy: it points at a
// version row of the plan's doc (plan_versions, written once and never changed, which
// holds the text and its hash). The plan's doc shows the current text; a card, a
// note, an approval and (step 4) a diff all point at a round. Only the pure
// rules and the round rows live here: the ask, the answer and the notes are
// lib/planReviewFlow.ts, and nothing here imports sessionDecisions.ts, so the
// answer chokepoint (decisionAccess) can import it.
import type { Doc, Id } from "../_generated/dataModel";
import { PLAN_ANSWER_ONLY_FROM_PLAN } from "@codecast/shared/contracts/planReview";
import { canAccessConversation, canAccessPlan } from "./access";
import { insertPlanVersion, versionWithHash } from "./docBody";
import { sha256Hex } from "./hash";
import { limitLeavesOpen } from "./limitedDoc";
import { PLAN_FILE_MAX_BYTES, PLAN_NOTE_MAX_CHARS, PLAN_NOTE_QUOTE_MAX_CHARS, planLookOf, planUnderRevision, type PlanLook } from "@codecast/shared/contracts/planReview";

type Ctx = { db: any };
type RoundRow = Doc<"plan_rounds">;

export { PLAN_FILE_MAX_BYTES };
export { PLAN_NOTE_MAX_CHARS, PLAN_NOTE_QUOTE_MAX_CHARS };
export { PLAN_NOTES_PER_SAVE } from "@codecast/shared/contracts/planReview";

/** The two answers, by option index: the card is a decision with exactly these. */
export const PLAN_OPTIONS = [
  { label: "Approve", description: "Start on this text" },
  { label: "Request changes", description: "Send every note to the session" },
];
export const APPROVE = 0;
export const CHANGES = 1;

export { PLAN_ANSWER_ONLY_FROM_PLAN };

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
    .replace(/[*_`~]/g, "")
    .replace(/\|/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

type TextBlock = { words: string; parts: Array<{ line: number; words: string }> };

const MARKER = /^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)+/;
const STARTS = /^\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>|\||(?:`{3,}|~{3,}))/;

/** A round's text as the rail draws it: one block per paragraph (its hard wraps joined), heading, list item (wrapped lines joined), quote, table row and fenced code block, each as the words it shows. */
function blocksOf(text: string): TextBlock[] {
  const lines = text.split("\n");
  const blocks: TextBlock[] = [];
  const make = (at: number[]): TextBlock => {
    const parts = at.map((i) => ({ line: i + 1, words: plainWords(lines[i].replace(MARKER, "")) }));
    return { words: plainWords(at.map((i) => lines[i].replace(MARKER, "")).join(" ")), parts };
  };
  for (let i = 0; i < lines.length; ) {
    const l = lines[i];
    const fence = /^\s*(`{3,}|~{3,})/.exec(l);
    if (fence) {
      const inner: number[] = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith(fence[1]); i++) inner.push(i);
      i++;
      const parts = inner.map((n) => ({ line: n + 1, words: plainWords(lines[n]) })).filter((p) => p.words);
      if (parts.length) blocks.push({ words: parts.map((p) => p.words).join(" "), parts });
      continue;
    }
    if (!l.trim()) { i++; continue; }
    if (/^\s*\|/.test(l)) {
      if (!/^[\s|:-]+$/.test(l)) blocks.push(make([i]));
      i++;
      continue;
    }
    const at = [i++];
    // A heading is alone, a list item or paragraph takes the lines that wrap it.
    if (!/^\s*#{1,6}\s/.test(l)) while (i < lines.length && lines[i].trim() && !STARTS.test(lines[i])) at.push(i++);
    blocks.push(make(at));
  }
  return blocks.filter((b) => b.words);
}

/**
 * The 1-based line of a round's text that a quote starts on, found by whole blocks: the quote's words against each
 * block's (hard wraps joined, list, heading, quote and task markers off, Markdown aside), then against runs of blocks for a
 * quote that spans several. A block equal to the quote wins over one that only contains it. A quote that fits more than
 * one block equally gets no line, since a wrong line is worse than none, and so does one the text no longer holds.
 */
export const lineOf = (text: string, quote: string): number | null => {
  const wanted = quote.split("\n").map(plainWords).filter((l) => l.length > 0);
  if (wanted.length === 0) return null;
  const all = wanted.join(" ");
  const blocks = blocksOf(text);
  const equal = new Set<number>();
  for (let i = 0; i < blocks.length; i++) {
    let run = "";
    for (let j = i; j < blocks.length && j < i + 60 && run.length <= all.length; j++) {
      run = run ? `${run} ${blocks[j].words}` : blocks[j].words;
      if (run === all) { equal.add(blocks[i].parts[0].line); break; }
    }
  }
  if (equal.size > 0) return equal.size === 1 ? [...equal][0] : null;
  const holding = new Map<number, number>();
  for (const b of blocks) {
    if (!b.words.includes(all)) continue;
    // Inside a block of several lines (code, a long paragraph) the line holding the quote's first words.
    holding.set(b.parts[0].line, (b.parts.find((p) => p.words.includes(wanted[0])) ?? b.parts[0]).line);
  }
  return holding.size === 1 ? [...holding.values()][0] : null;
};

/** A round's text and hash, read from the version it points at. Null when the version is gone (its doc or session was deleted): such a round is never drawn as if it had text. */
export async function roundText(ctx: Ctx, round: RoundRow): Promise<{ text: string; hash: string } | null> {
  const version = await ctx.db.get(round.version_id);
  return version && String(version.plan_id) === String(round.plan_id) ? { text: version.content, hash: version.hash } : null;
}

export async function latestRound(ctx: Ctx, planId: Id<"plans">): Promise<RoundRow | null> {
  return (await ctx.db.query("plan_rounds").withIndex("by_plan_round", (q: any) => q.eq("plan_id", planId)).order("desc").first()) ?? null;
}

export async function roundOf(ctx: Ctx, planId: Id<"plans">, round: number): Promise<RoundRow | null> {
  return (await ctx.db.query("plan_rounds").withIndex("by_plan_round", (q: any) => q.eq("plan_id", planId).eq("round", round)).first()) ?? null;
}

/**
 * The version row that holds this text for the plan's doc: the newest one with the same hash (whatever sent it), else a
 * new row written by the function that writes every version (docBody insertPlanVersion), when `kind` asks for one: a file
 * asked for review is an agent version with no tool call. With no kind only a row that is already there counts, as for a
 * plan-mode save, whose version row is written (or not, for a call that names no id) by docs.create. Never changes a row.
 */
export async function versionOfRound(ctx: Ctx, o: { doc: Doc<"docs">; planId: Id<"plans">; conversationId: Id<"conversations">; text: string; kind: "agent" | null; now?: number }): Promise<Id<"plan_versions"> | null> {
  const hash = await sha256Hex(o.text);
  const held = await versionWithHash(ctx as any, o.doc._id, hash);
  if (held && String(held.plan_id) === String(o.planId)) return held._id;
  if (!o.kind) return null;
  return await insertPlanVersion(ctx as any, { userId: o.doc.user_id, docId: o.doc._id, planId: o.planId, conversationId: o.conversationId, calledAt: o.now ?? Date.now(), content: o.text, kind: o.kind });
}

/**
 * The round for this text: the latest one when it is the same text (a retried save, a re-run of the command), else the
 * next, pointing at the text's version row. Never changes a row.
 */
export async function recordRound(ctx: Ctx, o: { doc: Doc<"docs">; planId: Id<"plans">; conversationId: Id<"conversations">; text: string; path?: string; kind: "agent" | null; now?: number }): Promise<{ round: RoundRow; created: boolean } | null> {
  const hash = await sha256Hex(o.text);
  const latest = await latestRound(ctx, o.planId);
  if (latest && (await roundText(ctx, latest))?.hash === hash) return { round: latest, created: false };
  const version_id = await versionOfRound(ctx, { doc: o.doc, planId: o.planId, conversationId: o.conversationId, text: o.text, kind: o.kind, now: o.now });
  if (!version_id) return null;
  const fields = { plan_id: o.planId, conversation_id: o.conversationId, round: (latest?.round ?? 0) + 1, version_id, ...(o.path ? { path: o.path } : {}), created_at: o.now ?? Date.now() };
  const id = await ctx.db.insert("plan_rounds", fields);
  return { round: { ...fields, _id: id, _creationTime: fields.created_at } as RoundRow, created: true };
}

/**
 * A plan-mode plan saved again (docs.create, the daemon's ExitPlanMode sync) is a round of its plan too, pointing at the
 * version row that save wrote (an agent version with its tool call). A save whose call names no id holds no row (docs.create), so
 * it makes no round: a round with no text to point at would be nothing. The doc names the plan; a doc with no plan, or no
 * session, has no rounds. Call it after the version row is written.
 */
export async function recordPlanModeRound(ctx: Ctx, docId: Id<"docs">, text: string): Promise<void> {
  const doc = await ctx.db.get(docId);
  // A plan in a file records its round when it is asked about (askPlanReview), with the file's own text.
  if (!doc?.plan_id || !doc.conversation_id || doc.source_file?.startsWith("planfile/") || !text.trim() || new TextEncoder().encode(text).length > PLAN_FILE_MAX_BYTES) return;
  await recordRound(ctx, { doc, planId: doc.plan_id, conversationId: doc.conversation_id, text, kind: null });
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

/**
 * Whether `userId` reads a round's TEXT. The round is the session's (mayReadRounds) and the text it points at is a version row of
 * the plan, read by the plan's readers (canAccessPlan, as docs.planVersions reads it). Both must hold: where the two
 * disagree the stricter one wins, so neither a session reader the plan hides from nor a plan reader the session hides from
 * gets the words through a round. A limit on a document of the plan closes both ways in (roundDocOpen).
 */
export async function mayReadRoundText(ctx: Ctx, userId: Id<"users">, planId: Id<"plans">): Promise<boolean> {
  if (!(await mayReadRounds(ctx, userId, planId))) return false;
  const plan = await ctx.db.get(planId);
  return !!plan && (await canAccessPlan(ctx as any, userId, plan)) && (await roundDocOpen(ctx, userId, planId));
}

/** Whether a limit leaves the plan's words readable to `userId` (lib/limitedDoc): a round and the quote of a note are a document's text. A plan can have several documents (`cast plan update --doc` points it at another), and any of its rounds may be an older one's, so one that is closed closes them all. */
export async function roundDocOpen(ctx: Ctx, userId: Id<"users">, planId: Id<"plans">): Promise<boolean> {
  const docs: Doc<"docs">[] = await ctx.db.query("docs").withIndex("by_plan_id", (q: any) => q.eq("plan_id", planId)).collect();
  for (const doc of docs) if (!(await limitLeavesOpen(ctx, doc, userId))) return false;
  return true;
}

/** The plan review cards of a plan, open or settled, oldest round first. */
export async function reviewRows(ctx: Ctx, planId: Id<"plans">, statuses: ReadonlyArray<string> = ["pending", "answered", "dismissed", "withdrawn"]): Promise<Doc<"session_decisions">[]> {
  const rows = (await Promise.all(statuses.map((status) => ctx.db.query("session_decisions").withIndex("by_plan_review", (q: any) => q.eq("plan_review.plan_id", planId).eq("status", status)).collect()))).flat();
  return rows.sort((a: Doc<"session_decisions">, b: Doc<"session_decisions">) => (a.plan_review?.round ?? 0) - (b.plan_review?.round ?? 0));
}

/** Where a plan stands for the agent that asks again or checks: the text's round, and what the people said of it. */
export type PlanStanding = { state: "approved" | "waiting" | "changes" | "new"; round?: number; hash?: string; short_id?: string; /** The plan, named when the page moved on. */ plan?: string; /** An approved round whose plan page a person has since changed: the page is no longer the approved text. */ page_edited?: true };

/** The standing of exactly this text: the latest round when it has the same hash, and its card. Another text is "new". */
export async function standingOf(ctx: Ctx, planId: Id<"plans">, hash: string): Promise<PlanStanding> {
  const latest = await latestRound(ctx, planId);
  if (!latest || (await roundText(ctx, latest))?.hash !== hash) return { state: "new", ...(latest ? { round: latest.round } : {}) };
  const rows = (await reviewRows(ctx, planId)).filter((r) => r.plan_review?.round === latest.round && r.status !== "withdrawn");
  const open = rows.find((r) => r.status === "pending");
  if (open) return { state: "waiting", round: latest.round, hash, short_id: open.short_id };
  const answered = rows.filter((r) => r.status === "answered");
  if (answered.some((r) => r.answer_index === APPROVE)) return { state: "approved", round: latest.round, hash };
  return answered.length ? { state: "changes", round: latest.round, hash } : { state: "new", round: latest.round };
}

/** How the plan's newest card reads (planLookOf), or null when it never had one. The newest round's card: an open one before a settled one of the same round. */
export async function planLook(ctx: Ctx, planId: Id<"plans">): Promise<PlanLook | null> {
  const rows = await reviewRows(ctx, planId);
  const top = rows.length ? Math.max(...rows.map((r) => r.plan_review?.round ?? 0)) : 0;
  const card = rows.filter((r) => (r.plan_review?.round ?? 0) === top).sort((a, b) => Number(b.status === "pending") - Number(a.status === "pending") || b._creationTime - a._creationTime)[0];
  if (!card) return null;
  const conversation = await ctx.db.get(card.conversation_id);
  return planLookOf({ status: card.status, answer_index: card.answer_index, asker_ended: !conversation || !!conversation.ended_at || !!conversation.inbox_killed_at });
}

/**
 * What a plan's page draws for a plan that lives in a file while an agent waits on it or revises it (planUnderRevision):
 * the latest round's own text and its hash, for whoever reads the session, whether or not they read the doc, unless it is limited. What the
 * person reads is then the text the card asks about, and Approve names that text's hash. Once nobody revises it
 * (approved, taken back, ended) the plan is ordinary and its doc is what it draws, so an edit shows. Null then, and for
 * any other doc.
 */
export async function shownRound(ctx: Ctx, userId: Id<"users">, planId: Id<"plans">, doc: { source_file?: string } | null): Promise<{ text: string; hash: string } | null> {
  if (!doc?.source_file?.startsWith("planfile/") || !(await mayReadRoundText(ctx, userId, planId)) || !planUnderRevision(await planLook(ctx, planId))) return null;
  const latest = await latestRound(ctx, planId);
  return latest ? roundText(ctx, latest) : null;
}
