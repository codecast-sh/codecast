// A plan's notes: what a person writes on a round of a plan under review, kept as written and sent once with a press.
// The flow around them (the card, the answer) is lib/planReviewFlow.ts; the rules are in docs/architecture/plan-review.md.
//
// Every read here is of one person's notes by index, and never of the whole plan's: a plan after many rounds holds the
// notes of many people, and a save or a press has to cost what the person wrote, not what the plan has gathered.
import type { Doc, Id } from "../_generated/dataModel";
import { personMayResolve } from "../sessionDecisions";
import { overviewNoteId, planNoteTooLong, PLAN_OVERVIEW_BLOCK, PLAN_SENT_NOTES_READ, PLAN_UNSENT_NOTES_MAX } from "@codecast/shared/contracts/planReview";
import { PLAN_NOTES_PER_SAVE, latestRound, mayReadRounds, reviewRows } from "./planReview";

type Ctx = { db: any };

/** `writer` names the window that wrote the text and `rev` is the revision it was built on: they tell two windows of one person apart without comparing their clocks. */
export type PlanNoteDraft = { client_id: string; round: number; quote: string; body: string; block_index: number; created_at?: number; updated_at?: number; writer?: string; rev?: number };

/** What a write did with its drafts. Nothing is dropped in silence: `over` is the new notes that found no room, `refused` the ids of the drafts the plan cannot hold (a round that is not open, a note of another plan). */
export type NotesWritten = { saved: number; over: number; refused: string[] };

/** Notes from the web's dispatch rail, which carries no validator: the well formed ones, whole. `skipped` counts what was not taken: not well formed, past `max`, or too long (`tooLong` of them, which are never cut: a short note reaching the agent in place of the one written is worse than none). */
export function parsePlanNotes(raw: unknown, max = PLAN_NOTES_PER_SAVE): { drafts: PlanNoteDraft[]; skipped: number; tooLong: number } {
  if (!Array.isArray(raw)) return { drafts: [], skipped: 0, tooLong: 0 };
  const out: PlanNoteDraft[] = [];
  let tooLong = 0;
  for (const item of raw.slice(0, max)) {
    const d = item as Record<string, unknown> | null;
    if (!d || typeof d.client_id !== "string" || !d.client_id || typeof d.round !== "number" || !Number.isInteger(d.round) || d.round < 1) continue;
    const quote = typeof d.quote === "string" ? d.quote : "";
    const body = typeof d.body === "string" ? d.body : "";
    if (planNoteTooLong({ client_id: d.client_id, quote, body })) { tooLong++; continue; }
    out.push({
      client_id: d.client_id,
      round: d.round,
      quote,
      body,
      block_index: typeof d.block_index === "number" && Number.isFinite(d.block_index) ? d.block_index : 0,
      ...(typeof d.created_at === "number" ? { created_at: d.created_at } : {}),
      ...(typeof d.updated_at === "number" ? { updated_at: d.updated_at } : {}),
      ...(typeof d.writer === "string" && d.writer ? { writer: d.writer.slice(0, 64) } : {}),
      ...(typeof d.rev === "number" && Number.isInteger(d.rev) && d.rev >= 0 ? { rev: d.rev } : {}),
    });
  }
  return { drafts: out, skipped: raw.length - out.length, tooLong };
}

/** Whoever may answer the plan's cards, or owns its session, writes notes on it, and reads the text. */
export async function mayWriteNotes(ctx: Ctx, userId: Id<"users">, planId: Id<"plans">): Promise<boolean> {
  if (!(await mayReadRounds(ctx, userId, planId))) return false;
  const latest = await latestRound(ctx, planId);
  const conversation = latest ? await ctx.db.get(latest.conversation_id) : null;
  if (conversation && String(conversation.user_id) === String(userId)) return true;
  return (await reviewRows(ctx, planId)).some((r) => personMayResolve(r, userId));
}

/** The person's notes on the plan that were never sent: at most what the plan keeps for them, which is also what a press sends. */
export async function unsentNotesOf(ctx: Ctx, userId: Id<"users">, planId: Id<"plans">): Promise<Doc<"plan_notes">[]> {
  return ctx.db.query("plan_notes").withIndex("by_plan_author_sent", (q: any) => q.eq("plan_id", planId).eq("author_id", userId).eq("sent_at", undefined)).take(PLAN_UNSENT_NOTES_MAX);
}

/** Which of a press's notes went out already with another press of theirs: those are not given back to the person as unsent. */
export async function sentAmong(ctx: Ctx, userId: Id<"users">, planId: Id<"plans">, raw: unknown): Promise<string[]> {
  const out: string[] = [];
  for (const d of parsePlanNotes(raw, PLAN_UNSENT_NOTES_MAX).drafts) {
    const n: Doc<"plan_notes"> | null = await ctx.db.query("plan_notes").withIndex("by_author_client", (q: any) => q.eq("author_id", userId).eq("client_id", d.client_id)).first();
    if (n && n.sent_at !== undefined && String(n.plan_id) === String(planId) && sameWords(n, d)) out.push(d.client_id);
  }
  return out;
}

const sameWords = (n: { quote: string; body: string }, d: { quote: string; body: string }): boolean => n.quote === d.quote && n.body === d.body;

/**
 * Write the drafts, each created or updated by its batch id. Two writes of one note are told apart without a shared
 * clock. A clock is only compared with itself: the same window (or an older client that names none) wins by its newer
 * time. Another window is accepted when its text was built on the revision now held, else both texts are kept, the
 * incoming one as a note of its own beside the first (an id derived from it, so a repeated delivery makes no second
 * copy, and the same words are never copied). A note already sent changes no more: other words become a new unsent note.
 * A person keeps at most PLAN_UNSENT_NOTES_MAX unsent notes on a plan: a new note past that is not written, and is said so
 * in the result (`over`), never dropped in silence. Sent notes and other people's notes use none of that room.
 */
export async function writeNotes(ctx: Ctx, userId: Id<"users">, planId: Id<"plans">, drafts: PlanNoteDraft[]): Promise<NotesWritten> {
  const latest = await latestRound(ctx, planId);
  const now = Date.now();
  const written: NotesWritten = { saved: 0, over: 0, refused: [] };
  // The room left for new unsent notes, read once and only when a note needs it.
  let room: number | null = null;
  const byClient = async (clientId: string): Promise<Doc<"plan_notes"> | null> => (await ctx.db.query("plan_notes").withIndex("by_author_client", (q: any) => q.eq("author_id", userId).eq("client_id", clientId)).first()) ?? null;
  const put = async (d: PlanNoteDraft, clientId: string, at: number): Promise<void> => {
    if (room === null) room = PLAN_UNSENT_NOTES_MAX - (await unsentNotesOf(ctx, userId, planId)).length;
    if (room <= 0) { written.over++; return; }
    room--;
    await ctx.db.insert("plan_notes", { plan_id: planId, conversation_id: latest!.conversation_id, round: d.round, author_id: userId, client_id: clientId, quote: d.quote, body: d.body, block_index: d.block_index, created_at: d.created_at ?? now, updated_at: at, rev: 1, ...(d.writer ? { writer: d.writer } : {}) });
    written.saved++;
  };
  const change = async (n: Doc<"plan_notes">, d: PlanNoteDraft, at: number) => {
    await ctx.db.patch(n._id, { quote: d.quote, body: d.body, block_index: d.block_index, updated_at: at, rev: (n.rev ?? 0) + 1, writer: d.writer });
    written.saved++;
  };
  for (const d of drafts) {
    // A note of a round that is not open, or an overview comment that is not the round's own, is not held: it is said so.
    if (!latest || d.round > latest.round || (d.block_index === PLAN_OVERVIEW_BLOCK && (d.quote || d.client_id !== overviewNoteId(String(planId), d.round)))) { written.refused.push(d.client_id); continue; }
    const at = Math.min(d.updated_at ?? now, now);
    const existing = await byClient(d.client_id);
    if (!existing) { await put(d, d.client_id, at); continue; }
    if (String(existing.plan_id) !== String(planId)) { written.refused.push(d.client_id); continue; }
    if (sameWords(existing, d)) {
      if (existing.block_index !== d.block_index && existing.sent_at === undefined && at >= existing.updated_at) await change(existing, d, at);
      continue;
    }
    const oneClock = !d.writer || !existing.writer || existing.writer === d.writer;
    if (existing.sent_at === undefined && (oneClock ? at >= existing.updated_at : (d.rev ?? 0) === (existing.rev ?? 0))) { await change(existing, d, at); continue; }
    if (existing.sent_at === undefined && oneClock) continue;
    // Both texts are kept: the incoming one beside the first. Words a sibling already holds are not copied again.
    const base = existing.client_id.split("~")[0];
    const family: Doc<"plan_notes">[] = await ctx.db.query("plan_notes").withIndex("by_author_client", (q: any) => q.eq("author_id", userId).gte("client_id", base).lt("client_id", `${base}\uffff`)).take(200);
    const kin = family.filter((n) => n.client_id === base || n.client_id.startsWith(`${base}~`));
    if (kin.some((n) => sameWords(n, d))) continue;
    const own = kin.find((n) => n.client_id !== base && n.sent_at === undefined && (n.writer ?? "") === (d.writer ?? ""));
    if (own) { if (at >= own.updated_at) await change(own, d, at); continue; }
    const tag = (d.writer ?? "w").slice(0, 8);
    let id = `${base}~${tag}`;
    for (let k = 2; await byClient(id); k++) id = `${base}~${tag}.${k}`;
    await put(d, id, at);
  }
  return written;
}

/** Save the caller's notes on a plan, each created or updated by its batch id. */
export async function savePlanNotes(ctx: Ctx, userId: Id<"users">, planId: Id<"plans">, drafts: PlanNoteDraft[]): Promise<NotesWritten> {
  if (!(await mayWriteNotes(ctx, userId, planId))) throw new Error("Plan not found");
  return writeNotes(ctx, userId, planId, drafts);
}

/** Drop the caller's unsent notes by batch id. A sent note is a record and stays. */
export async function removePlanNotes(ctx: Ctx, userId: Id<"users">, clientIds: string[]): Promise<{ removed: number }> {
  let removed = 0;
  for (const clientId of clientIds.slice(0, PLAN_NOTES_PER_SAVE)) {
    const row: Doc<"plan_notes"> | null = (await ctx.db.query("plan_notes").withIndex("by_author_client", (q: any) => q.eq("author_id", userId).eq("client_id", clientId)).first()) ?? null;
    if (!row || row.sent_at !== undefined) continue;
    await ctx.db.delete(row._id);
    removed++;
  }
  return { removed };
}

/**
 * The notes a person's page reads: all of their own unsent ones (at most the room the plan keeps for them), and the newest
 * sent ones of anyone, which are in the session already. Another person's unsent draft is theirs alone.
 */
export async function notesForViewer(ctx: Ctx, userId: Id<"users">, planId: Id<"plans">): Promise<Doc<"plan_notes">[]> {
  const mine = await unsentNotesOf(ctx, userId, planId);
  const sent: Doc<"plan_notes">[] = await ctx.db.query("plan_notes").withIndex("by_plan_sent", (q: any) => q.eq("plan_id", planId).gt("sent_at", 0)).order("desc").take(PLAN_SENT_NOTES_READ);
  return [...mine, ...sent];
}
