// The plan review kind of decision: ask for a round, answer it, check a file against the approval, keep the notes.
// The rules are in docs/architecture/plan-review.md; the rounds and the pure parts are lib/planReview.ts.
//
// A review card is an ordinary session_decisions row (the queue, the phone, the notification and the wake-up are the
// decisions'), asked through askCore with no page and no readers, and marked with `plan_review` { plan, round, hash }.
// Only answerPlanReview answers one: the other paths are refused (planReviewRefusal in answerRefusal), because an
// answer here is checked against the round, and carries the notes the server holds, not what a client composed.
import type { Doc, Id } from "../_generated/dataModel";
import { api } from "../_generated/api";
import { canAccessConversation } from "./access";
import { decisionRowsForViewer, askCore, finalizeAnswer, inViewerQueue, personMayResolve, withdrawCore, withLiveSession, userMayRead } from "../sessionDecisions";
import { writingSessionOfRef } from "../conversationSessionLookup";
import { enqueuePendingMessage } from "../pendingMessages";
import { decisionAnswerClientId, formatDecisionAnswer } from "@codecast/shared/contracts";
import { sha256Hex } from "./hash";
import { overviewNoteId, PLAN_OVERVIEW_BLOCK, planNoteTaken, planFolders, planPathRefusal, planRootRefusal } from "@codecast/shared/contracts/planReview";
import {
  APPROVE, CHANGES, PLAN_FILE_MAX_BYTES, PLAN_NOTES_PER_PLAN, PLAN_NOTES_PER_SAVE, PLAN_NOTE_MAX_CHARS, PLAN_NOTE_QUOTE_MAX_CHARS, PLAN_OPTIONS,
  lineOf, latestRound, mayReadRoundText, mayReadRounds, planFileSource, recordRound, reviewRows, roundOf, roundText, standingOf, type PlanStanding,
} from "./planReview";

type Ctx = { db: any; scheduler?: any; runMutation?: any };

const bytesOf = (s: string) => new TextEncoder().encode(s).length;

/** Why this text cannot be a round, or null: empty, or too big for a Convex document (PLAN_FILE_MAX_BYTES). */
export function planTextRefusal(text: string): string | null {
  if (!text.trim()) return "The file is empty";
  const n = bytesOf(text);
  return n > PLAN_FILE_MAX_BYTES ? `The file is ${n} bytes; a plan to review is at most ${PLAN_FILE_MAX_BYTES} bytes` : null;
}

/** The plan a session's file belongs to, if it was ever put up for review. */
async function planOfFile(ctx: Ctx, userId: Id<"users">, conversationId: Id<"conversations">, path: string): Promise<Doc<"plans"> | null> {
  const doc: Doc<"docs"> | null = await ctx.db.query("docs").withIndex("by_source_file", (q: any) => q.eq("source_file", planFileSource(String(conversationId), path))).order("desc").filter((q: any) => q.eq(q.field("user_id"), userId)).first();
  return doc?.plan_id ? (await ctx.db.get(doc.plan_id)) ?? null : null;
}

/** `cast plan review <file> --check`: is exactly this text the approved one? "new" for a file never put up, or changed since. */
export async function checkPlanReview(ctx: Ctx, auth: { userId: Id<"users"> }, a: { session_id: string; path: string; text: string; root: string }): Promise<PlanStanding | { error: string }> {
  const { conversation, error } = await writingSessionOfRef(ctx, a.session_id, auth.userId);
  if (!conversation) return { error: error ?? "Session not found" };
  if (String(conversation.user_id) !== String(auth.userId)) return { error: "Unauthorized: not your session" };
  const wrong = planRootRefusal(planFolders(conversation), a.root);
  if (wrong) return { error: wrong };
  const plan = await planOfFile(ctx, auth.userId, conversation._id, a.path);
  return plan ? standingOf(ctx, plan._id, await sha256Hex(a.text)) : { state: "new" };
}

/** The folders this session recorded: the command reads a plan only from inside one of them. */
export async function planFoldersOf(ctx: Ctx, auth: { userId: Id<"users"> }, sessionId: string): Promise<{ folders: string[] } | { error: string }> {
  const { conversation, error } = await writingSessionOfRef(ctx, sessionId, auth.userId);
  if (!conversation) return { error: error ?? "Session not found" };
  if (String(conversation.user_id) !== String(auth.userId)) return { error: "Unauthorized: not your session" };
  const folders = planFolders(conversation);
  return folders.length ? { folders } : { error: planRootRefusal([], "/") ?? "" };
}

/**
 * Put the plan's text up for a round of review and ask its people. The doc (the plan's current text) was written by
 * docs.create just before; this records the round and posts the card. The same text asked again changes nothing: a card
 * still open is the answer, an approved text says so, and text that was sent back needs an edit first.
 */
export async function askPlanReview(ctx: Ctx, auth: { userId: Id<"users"> }, a: { api_token: string; session_id: string; title: string; text: string; path: string; root: string; project_path?: string }): Promise<any> {
  const refused = planTextRefusal(a.text) ?? planPathRefusal(a.path);
  if (refused) return { error: refused };
  const { conversation, error } = await writingSessionOfRef(ctx, a.session_id, auth.userId);
  if (!conversation) return { error: error ?? "Session not found" };
  if (String(conversation.user_id) !== String(auth.userId)) return { error: "Unauthorized: not your session" };
  // The folder is the session's, never the shell's: what its row recorded.
  const wrong = planRootRefusal(planFolders(conversation), a.root);
  if (wrong) return { error: wrong };
  // The plan's doc shows the current text and is found by the file, so the next round lands on the same plan. A file with
  // no heading gets its title as one, which is what names its plan.
  const saved: { id: Id<"docs"> } = await ctx.runMutation!(api.docs.create, {
    api_token: a.api_token,
    title: a.title,
    content: /^#+\s/m.test(a.text) ? a.text : `# ${a.title}\n\n${a.text}`,
    source: "plan_mode",
    source_file: planFileSource(String(conversation._id), a.path),
    conversation_id: a.session_id,
    ...(a.project_path ? { project_path: a.project_path } : {}),
  });
  const doc: Doc<"docs"> | null = await ctx.db.get(saved.id);
  const plan: Doc<"plans"> | null = doc?.plan_id ? await ctx.db.get(doc.plan_id) : null;
  if (!doc || !plan) return { error: "The plan could not be saved from this file" };

  const hash = await sha256Hex(a.text);
  const standing = await standingOf(ctx, plan._id, hash);
  const base = { plan: plan.short_id, title: plan.title, plan_id: plan._id };
  if (standing.state === "approved" || standing.state === "waiting") return { ...base, ...standing, existing: true };
  if (standing.state === "changes") return { ...base, ...standing, error: `The file has not changed since round ${standing.round}, which asked for changes: edit it, then ask again` };

  const recorded = await recordRound(ctx, { doc, planId: plan._id, conversationId: conversation._id, text: a.text, path: a.path, kind: "agent" });
  if (!recorded) return { error: "The plan could not be saved from this file" };
  const { round } = recorded;
  const asked = await askCore(ctx, auth, {
    session_id: a.session_id,
    question: `Review plan: ${plan.title}, round ${round.round}`,
    options: PLAN_OPTIONS.map((o) => ({ ...o })),
    kind: "single",
    blocking: true,
    // The mark goes in with the row, so no card with the same words is joined and no role takes it before it is there.
    plan_review: { plan_id: plan._id, round: round.round, hash },
  });
  if (asked?.error) return asked;
  const now = Date.now();
  // The card of the round before no longer asks anything: its notes stay with their round, and go with the next Request changes.
  for (const row of await reviewRows(ctx, plan._id, ["pending"])) {
    if (row._id !== asked.id && (row.plan_review?.round ?? 0) < round.round) await withdrawCore(ctx, row, now, undefined, `superseded by round ${round.round}`);
  }
  return { ...base, state: "waiting", round: round.round, hash, short_id: asked.short_id, id: asked.id };
}

// ── Notes ─────────────────────────────────────────────────────────────────────

/** `writer` names the window that wrote the text and `rev` is the revision it was built on: they tell two windows of one person apart without comparing their clocks. */
export type PlanNoteDraft = { client_id: string; round: number; quote: string; body: string; block_index: number; created_at?: number; updated_at?: number; writer?: string; rev?: number };

/** Notes from the web's dispatch rail, which carries no validator: the well formed ones, cut to their limits. */
export function parsePlanNotes(raw: unknown): PlanNoteDraft[] {
  if (!Array.isArray(raw)) return [];
  const out: PlanNoteDraft[] = [];
  for (const item of raw.slice(0, PLAN_NOTES_PER_SAVE)) {
    const d = item as Record<string, unknown> | null;
    if (!d || typeof d.client_id !== "string" || !d.client_id || typeof d.round !== "number" || !Number.isInteger(d.round) || d.round < 1) continue;
    out.push({
      client_id: d.client_id.slice(0, 100),
      round: d.round,
      quote: (typeof d.quote === "string" ? d.quote : "").slice(0, PLAN_NOTE_QUOTE_MAX_CHARS),
      body: (typeof d.body === "string" ? d.body : "").slice(0, PLAN_NOTE_MAX_CHARS),
      block_index: typeof d.block_index === "number" && Number.isFinite(d.block_index) ? d.block_index : 0,
      ...(typeof d.created_at === "number" ? { created_at: d.created_at } : {}),
      ...(typeof d.updated_at === "number" ? { updated_at: d.updated_at } : {}),
      ...(typeof d.writer === "string" && d.writer ? { writer: d.writer.slice(0, 64) } : {}),
      ...(typeof d.rev === "number" && Number.isInteger(d.rev) && d.rev >= 0 ? { rev: d.rev } : {}),
    });
  }
  return out;
}

/** Whoever may answer the plan's cards, or owns its session, writes notes on it, and reads the text. */
async function mayWriteNotes(ctx: Ctx, userId: Id<"users">, planId: Id<"plans">): Promise<boolean> {
  if (!(await mayReadRounds(ctx, userId, planId))) return false;
  const latest = await latestRound(ctx, planId);
  const conversation = latest ? await ctx.db.get(latest.conversation_id) : null;
  if (conversation && String(conversation.user_id) === String(userId)) return true;
  return (await reviewRows(ctx, planId)).some((r) => personMayResolve(r, userId));
}

const sameWords = (n: { quote: string; body: string }, d: { quote: string; body: string }): boolean => n.quote === d.quote && n.body === d.body;

/**
 * Write the drafts, each created or updated by its batch id. Two writes of one note are told apart without a shared
 * clock. A clock is only compared with itself: the same window (or an older client that names none) wins by its newer
 * time. Another window is accepted when its text was built on the revision now held, else both texts are kept, the
 * incoming one as a note of its own beside the first (an id derived from it, so a repeated delivery makes no second
 * copy, and the same words are never copied). A note already sent changes no more: other words become a new unsent note.
 */
async function writeNotes(ctx: Ctx, userId: Id<"users">, planId: Id<"plans">, drafts: PlanNoteDraft[]): Promise<{ saved: number }> {
  const latest = await latestRound(ctx, planId);
  const have: Doc<"plan_notes">[] = await ctx.db.query("plan_notes").withIndex("by_plan_round", (q: any) => q.eq("plan_id", planId)).collect();
  const mine = (n: Doc<"plan_notes">) => String(n.author_id) === String(userId);
  const now = Date.now();
  let saved = 0;
  const put = async (d: PlanNoteDraft, clientId: string, at: number) => {
    if (have.length >= PLAN_NOTES_PER_PLAN) throw new Error(`A plan holds at most ${PLAN_NOTES_PER_PLAN} notes`);
    const fields = { plan_id: planId, conversation_id: latest!.conversation_id, round: d.round, author_id: userId, client_id: clientId, quote: d.quote, body: d.body, block_index: d.block_index, created_at: d.created_at ?? now, updated_at: at, rev: 1, ...(d.writer ? { writer: d.writer } : {}) };
    have.push({ ...fields, _id: await ctx.db.insert("plan_notes", fields) } as Doc<"plan_notes">);
  };
  const change = async (n: Doc<"plan_notes">, d: PlanNoteDraft, at: number) => {
    const fields = { quote: d.quote, body: d.body, block_index: d.block_index, updated_at: at, rev: (n.rev ?? 0) + 1, writer: d.writer };
    await ctx.db.patch(n._id, fields);
    Object.assign(n, fields);
  };
  for (const d of drafts) {
    if (!latest || d.round > latest.round) continue;
    // The overview comment is one per person and round: nothing else sits at its block, and its id says whose round it is.
    if (d.block_index === PLAN_OVERVIEW_BLOCK && (d.quote || d.client_id !== overviewNoteId(String(planId), d.round))) continue;
    const at = Math.min(d.updated_at ?? now, now);
    const existing = have.find((n) => mine(n) && n.client_id === d.client_id);
    if (!existing) { await put(d, d.client_id, at); saved++; continue; }
    if (sameWords(existing, d)) {
      if (existing.block_index !== d.block_index && existing.sent_at === undefined && at >= existing.updated_at) await change(existing, d, at);
      continue;
    }
    const oneClock = !d.writer || !existing.writer || existing.writer === d.writer;
    if (existing.sent_at === undefined && (oneClock ? at >= existing.updated_at : (d.rev ?? 0) === (existing.rev ?? 0))) { await change(existing, d, at); saved++; continue; }
    if (existing.sent_at === undefined && oneClock) continue;
    // Both texts are kept: the incoming one beside the first. Words a sibling already holds are not copied again.
    const base = existing.client_id.split("~")[0];
    const kin = have.filter((n) => mine(n) && (n.client_id === base || n.client_id.startsWith(`${base}~`)));
    if (kin.some((n) => sameWords(n, d))) continue;
    const own = kin.find((n) => n.client_id !== base && n.sent_at === undefined && (n.writer ?? "") === (d.writer ?? ""));
    if (own) { if (at >= own.updated_at) { await change(own, d, at); saved++; } continue; }
    const tag = (d.writer ?? "w").slice(0, 8);
    let id = `${base}~${tag}`;
    for (let k = 2; have.some((n) => mine(n) && n.client_id === id); k++) id = `${base}~${tag}.${k}`;
    await put(d, id, at);
    saved++;
  }
  return { saved };
}

/** Save the caller's notes on a plan, each created or updated by its batch id. */
export async function savePlanNotes(ctx: Ctx, userId: Id<"users">, planId: Id<"plans">, drafts: PlanNoteDraft[]): Promise<{ saved: number }> {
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

// ── Answer ────────────────────────────────────────────────────────────────────

export type PlanReviewAnswer = "approve" | "changes";

export type SentNote = { round: number; line: number | null; quote: string; body: string };

/** The notes as the session reads them: the comments on the whole plan first, then each note with its round, `file:line` and quote. */
function notesBlock(path: string | undefined, notes: SentNote[], overviews: Array<{ round: number; body: string }>, current: number): string {
  const head = overviews.map((o) => `Comment on the whole plan${o.round !== current ? ` (round ${o.round})` : ""}:\n${o.body.trim()}`);
  const parts = notes.map((n, i) => {
    const quote = n.quote.trim().split("\n").map((l) => `> ${l}`).join("\n");
    return `${i + 1}. ${path ?? "plan"}${n.line ? `:${n.line}` : ""}${n.round !== current ? ` (round ${n.round})` : ""}${quote ? `\n${quote}` : ""}${n.body.trim() ? `\n${n.body.trim()}` : ""}`;
  });
  return [...head, ...parts].join("\n\n");
}

const countWords = (n: number, o: number): string => [n ? `${n} note${n === 1 ? "" : "s"}` : "", o ? (o === 1 ? "a comment" : `${o} comments`) + " on the whole plan" : ""].filter(Boolean).join(" and ");

/** What the session reads for Request changes: the comment on the whole plan, then each unsent note with its round, `file:line` and quote, oldest round first. */
export function changesMessage(title: string, path: string | undefined, notes: SentNote[], current: number, overviews: Array<{ round: number; body: string }> = []): string {
  const where = path ?? "the plan";
  return `Changes requested on "${title}", round ${current}: ${countWords(notes.length, overviews.length)}.\n\n${notesBlock(path, notes, overviews, current)}\n\nNot approved. Edit ${where}, then run ${path ? `\`cast plan review ${path}\`` : "the plan review again"} to ask for round ${current + 1}.`;
}

/** What the session reads for Approve: the start, and the notes and comments the person wrote on the way, taken along. */
export const approvalMessage = (title: string, round: number, hash: string, path?: string, notes: SentNote[] = [], overviews: Array<{ round: number; body: string }> = []): string =>
  `Approved "${title}", round ${round} (sha256 ${hash.slice(0, 12)}). Start.${path ? ` Before you start, run \`cast plan review ${path} --check\`: if it does not say approved, the file changed and you ask again.` : ""}${notes.length + overviews.length ? ` ${countWords(notes.length, overviews.length)} to take along:\n\n${notesBlock(path, notes, overviews, round)}` : ""}`;

/**
 * Approve the round a card asks about, or send the notes back. Checked here, on the server, against the round: a newer
 * round exists (Approve on the old one is refused and names the new card), the screen showed another text (stale), no
 * notes (nothing to send). One press wins; a second, or one from another device, finds the card answered and changes
 * nothing, so every note goes once. The answer is delivered into the asking session, which a stopped one wakes for.
 */
export async function answerPlanReview(ctx: Ctx, userId: Id<"users">, a: { decision_id: string; action: PlanReviewAnswer; hash?: string; notes?: unknown }): Promise<any> {
  const id = ctx.db.normalizeId("session_decisions", a.decision_id);
  const row: Doc<"session_decisions"> | null = id ? await ctx.db.get(id) : null;
  const review = row?.plan_review;
  if (!row || !review) return { error: "Plan review not found" };
  if (!(await userMayRead(ctx, userId, row)) || !personMayResolve(row, userId)) return { error: "Unauthorized: not your decision" };
  const conversation = await ctx.db.get(row.conversation_id);
  if (!conversation || conversation.ended_at || conversation.inbox_killed_at) return { refused: "gone", error: "The session is gone, so nobody is waiting for this answer" };
  if (!(await canAccessConversation(ctx as any, userId, conversation))) return { error: "Unauthorized: not your decision" };
  const latest = await latestRound(ctx, review.plan_id);
  // A card a newer round took over (withdrawn) or still waiting on an old round: Approve is refused, and the new card is named.
  if (latest && latest.round !== review.round && (row.status === "pending" || row.status === "withdrawn")) {
    const open = (await reviewRows(ctx, review.plan_id, ["pending"])).find((r) => r.plan_review?.round === latest.round);
    return { refused: "superseded", error: `Round ${latest.round} replaced this one`, round: latest.round, ...(open ? { decision_id: open._id, short_id: open.short_id } : {}) };
  }
  if (row.status !== "pending") return { already_resolved: true, status: row.status };
  // Approve names the text the screen drew (the plan's page draws the round's own text, plans.webGet), so no one approves words they did not read.
  if ((a.action === "approve" && !a.hash) || (a.hash && a.hash !== review.hash)) return { refused: "stale", error: "The plan on your screen is not the one this card asks about" };
  const plan: Doc<"plans"> | null = await ctx.db.get(review.plan_id);
  const round = await roundOf(ctx, review.plan_id, review.round);
  if (!plan || !round) return { error: "Plan review not found" };
  // The hash that counts is the one of the version the round points at, which never changes. A round whose version is gone has no text to approve.
  const shown = await roundText(ctx, round);
  if (!shown) return { refused: "stale", error: "The text of this round is gone: ask the agent for a new round" };
  if (shown.hash !== review.hash || (a.hash && a.hash !== shown.hash) || (a.action === "approve" && !a.hash)) return { refused: "stale", error: "The plan on your screen is not the one this card asks about" };

  // The notes this window holds go in first, in this mutation: one that was saved late or never still goes out with the press, and a newer text of one wins over an older (the writer's time).
  const carried = parsePlanNotes(a.notes);
  if (carried.length) await writeNotes(ctx, userId, review.plan_id, carried);
  // The person's own notes only: another person's unsent drafts stay theirs to send, never sent under this name.
  const unsent: Doc<"plan_notes">[] = (await ctx.db.query("plan_notes").withIndex("by_plan_round", (q: any) => q.eq("plan_id", review.plan_id)).collect())
    .filter((n: Doc<"plan_notes">) => String(n.author_id) === String(userId) && n.sent_at === undefined && planNoteTaken(n))
    .sort((x: Doc<"plan_notes">, y: Doc<"plan_notes">) => x.round - y.round || x.created_at - y.created_at);
  if (a.action === "changes" && unsent.length === 0) return { refused: "no_notes", error: "Write a note first" };

  const now = Date.now();
  const verdict = { status: "answered" as const, answer_index: a.action === "approve" ? APPROVE : CHANGES };
  const by = { kind: "user" as const, id: String(userId), user_id: userId, signed_in: true, plan_review: true };
  const result = await finalizeAnswer(ctx as any, row, verdict, by, { deliver: false, now });
  if (result.already_resolved) return { already_resolved: true };

  // Both answers send every unsent note, once: they are stamped here, in the press that wins.
  const texts = new Map<number, string>([[round.round, shown.text]]);
  for (const n of unsent) if (!texts.has(n.round)) { const earlier = await roundOf(ctx, review.plan_id, n.round); texts.set(n.round, (earlier && (await roundText(ctx, earlier))?.text) || ""); }
  for (const n of unsent) await ctx.db.patch(n._id, { sent_at: now });
  const overviews = unsent.filter((n) => n.block_index === PLAN_OVERVIEW_BLOCK && !n.quote.trim()).map((n) => ({ round: n.round, body: n.body }));
  const anchored = unsent.filter((n) => !(n.block_index === PLAN_OVERVIEW_BLOCK && !n.quote.trim())).map((n) => ({ round: n.round, line: lineOf(texts.get(n.round) ?? "", n.quote), quote: n.quote, body: n.body }));
  const detail = a.action === "approve"
    ? approvalMessage(plan.title, review.round, review.hash, round.path, anchored, overviews)
    : changesMessage(plan.title, round.path, anchored, review.round, overviews);
  await enqueuePendingMessage(ctx, conversation, userId, {
    content: formatDecisionAnswer({ id: String(row._id), question: row.question, answer: PLAN_OPTIONS[verdict.answer_index].label, detail }),
    client_id: decisionAnswerClientId(String(row._id)),
    human: true,
    wake_cause: "approval",
  });
  return { ok: true, answer: a.action, round: review.round, notes: unsent.length };
}

// ── Read ──────────────────────────────────────────────────────────────────────

/**
 * What the plan's screen reads beyond the doc: the plan's review cards (as the web's one decision collection holds
 * them) and its notes. Nothing for a person who cannot read the session: the rounds are the session's.
 */
export async function planReviewFor(ctx: Ctx, userId: Id<"users">, planId: Id<"plans">): Promise<{ decisions: any[]; notes: Doc<"plan_notes">[] } | null> {
  if (!(await mayReadRounds(ctx, userId, planId))) return null;
  const visible: Doc<"session_decisions">[] = [];
  for (const r of await reviewRows(ctx, planId)) if (await userMayRead(ctx, userId, r)) visible.push(r);
  // The viewer's own notes, and every sent one (they are in the session already). Another person's unsent draft is theirs alone.
  const notes: Doc<"plan_notes">[] = (await ctx.db.query("plan_notes").withIndex("by_plan_round", (q: any) => q.eq("plan_id", planId)).collect())
    .filter((n: Doc<"plan_notes">) => n.sent_at !== undefined || String(n.author_id) === String(userId));
  const rows = await decisionRowsForViewer(ctx, userId, await withLiveSession(ctx, visible), (r) => inViewerQueue(ctx, r, userId));
  // A card says its session has ended before anyone presses on it, whether or not the viewer's queue holds it.
  const ended = new Map<string, boolean>();
  for (const r of rows) if (!ended.has(String(r.conversation_id))) { const c = await ctx.db.get(r.conversation_id); ended.set(String(r.conversation_id), !c || !!c.ended_at || !!c.inbox_killed_at); }
  return { decisions: rows.map((r) => (ended.get(String(r.conversation_id)) ? { ...r, asker_ended: true } : r)), notes };
}

/** One round's text, for whoever reads the session. */
export async function planRoundText(ctx: Ctx, userId: Id<"users">, planId: Id<"plans">, round: number): Promise<{ round: number; text: string; hash: string; path?: string } | null> {
  if (!(await mayReadRoundText(ctx, userId, planId))) return null;
  const row = await roundOf(ctx, planId, round);
  const text = row ? await roundText(ctx, row) : null;
  return row && text ? { round: row.round, text: text.text, hash: text.hash, ...(row.path ? { path: row.path } : {}) } : null;
}
