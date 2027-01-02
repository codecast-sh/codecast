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
import { answerRefusal, decisionRowsForViewer, askCore, finalizeAnswer, inViewerQueue, personMayResolve, withdrawCore, withLiveSession, userMayRead } from "../sessionDecisions";
import { writingSessionOfRef } from "../conversationSessionLookup";
import { enqueuePendingMessage } from "../pendingMessages";
import { decisionAnswerClientId, formatDecisionAnswer } from "@codecast/shared/contracts";
import { sha256Hex } from "./hash";
import { PLAN_OVERVIEW_BLOCK, PLAN_UNSENT_NOTES_MAX, planNoteTaken, planSessionGone, planNotesFullWords, planNotesTooLongWords, planFolders, planPathRefusal, planRootRefusal } from "@codecast/shared/contracts/planReview";
import { notesForViewer, parsePlanNotes, sentAmong, unsentNotesOf, writeNotes } from "./planNotes";
import {
  APPROVE, CHANGES, PLAN_FILE_MAX_BYTES, PLAN_OPTIONS,
  lineOf, latestRound, mayReadRoundText, mayReadRounds, planFileSource, recordRound, reviewRows, roundDocOpen, roundOf, roundText, standingOf, type PlanStanding,
} from "./planReview";

type Ctx = { db: any; scheduler?: any; runMutation?: any };

const bytesOf = (s: string) => new TextEncoder().encode(s).length;

/** Why this text cannot be a round, or null: empty, or too big for a Convex document (PLAN_FILE_MAX_BYTES). */
export function planTextRefusal(text: string): string | null {
  if (!text.trim()) return "The file is empty";
  const n = bytesOf(text);
  return n > PLAN_FILE_MAX_BYTES ? `The file is ${n} bytes; a plan to review is at most ${PLAN_FILE_MAX_BYTES} bytes` : null;
}

/** The plan a session's file belongs to, with its doc, if it was ever put up for review. */
async function planOfFile(ctx: Ctx, userId: Id<"users">, conversationId: Id<"conversations">, path: string): Promise<{ plan: Doc<"plans">; doc: Doc<"docs"> } | null> {
  const doc: Doc<"docs"> | null = await ctx.db.query("docs").withIndex("by_source_file", (q: any) => q.eq("source_file", planFileSource(String(conversationId), path))).order("desc").filter((q: any) => q.eq(q.field("user_id"), userId)).first();
  const plan: Doc<"plans"> | null = doc?.plan_id ? (await ctx.db.get(doc.plan_id)) ?? null : null;
  return doc && plan ? { plan, doc } : null;
}

/** The text a doc holds for a file's text: a file with no heading gets its title as one (what names its plan). */
const docTextOf = (text: string, title: string): string => (/^#+\s/m.test(text) ? text : `# ${title}\n\n${text}`);

/**
 * Has a person changed the plan's page since the text of this round? The page holds what the file said, headed or not; any
 * other text there was written on the page by a person after the round was approved (while it waits or is revised the page
 * is read only), and an agent that starts from the file would start from a text the person did not leave.
 */
async function pageEditedSince(ctx: Ctx, doc: Doc<"docs">, round: number, planId: Id<"plans">, title: string): Promise<boolean> {
  const row = await roundOf(ctx, planId, round);
  const text = row ? (await roundText(ctx, row))?.text : undefined;
  if (text === undefined) return false;
  const page = doc.content.trim();
  return page !== text.trim() && page !== docTextOf(text, title).trim();
}

/** `cast plan review <file> --check`: is exactly this text the approved one? "new" for a file never put up, or changed since. */
export async function checkPlanReview(ctx: Ctx, auth: { userId: Id<"users"> }, a: { session_id: string; path: string; text: string; root: string }): Promise<PlanStanding | { error: string }> {
  const { conversation, error } = await writingSessionOfRef(ctx, a.session_id, auth.userId);
  if (!conversation) return { error: error ?? "Session not found" };
  if (String(conversation.user_id) !== String(auth.userId)) return { error: "Unauthorized: not your session" };
  const wrong = planRootRefusal(planFolders(conversation), a.root);
  if (wrong) return { error: wrong };
  const found = await planOfFile(ctx, auth.userId, conversation._id, a.path);
  if (!found) return { state: "new" };
  const standing = await standingOf(ctx, found.plan._id, await sha256Hex(a.text));
  return standing.state === "approved" && standing.round && (await pageEditedSince(ctx, found.doc, standing.round, found.plan._id, found.plan.title)) ? { ...standing, page_edited: true, plan: found.plan.short_id } : standing;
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
  // The plan is found by the file and judged before anything is written: asking again about a text that waits, or was
  // approved, replaces nothing (the page may hold words a person wrote since).
  const hash = await sha256Hex(a.text);
  const found = await planOfFile(ctx, auth.userId, conversation._id, a.path);
  if (found) {
    const standing = await standingOf(ctx, found.plan._id, hash);
    const base = { plan: found.plan.short_id, title: found.plan.title, plan_id: found.plan._id };
    if (standing.state === "waiting") return { ...base, ...standing, existing: true };
    if (standing.state === "approved") return { ...base, ...standing, existing: true, ...(standing.round && (await pageEditedSince(ctx, found.doc, standing.round, found.plan._id, found.plan.title)) ? { page_edited: true } : {}) };
    if (standing.state === "changes") return { ...base, ...standing, error: `The file has not changed since round ${standing.round}, which asked for changes: edit it, then ask again` };
  }
  // The plan's doc shows the current text, so the next round lands on the same plan.
  const saved: { id: Id<"docs"> } = await ctx.runMutation!(api.docs.create, {
    api_token: a.api_token,
    title: a.title,
    content: docTextOf(a.text, a.title),
    source: "plan_mode",
    source_file: planFileSource(String(conversation._id), a.path),
    conversation_id: a.session_id,
    ...(a.project_path ? { project_path: a.project_path } : {}),
  });
  const doc: Doc<"docs"> | null = await ctx.db.get(saved.id);
  const plan: Doc<"plans"> | null = doc?.plan_id ? await ctx.db.get(doc.plan_id) : null;
  if (!doc || !plan) return { error: "The plan could not be saved from this file" };

  const base = { plan: plan.short_id, title: plan.title, plan_id: plan._id };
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
export async function answerPlanReview(ctx: Ctx, userId: Id<"users">, a: { decision_id: string; action: PlanReviewAnswer; hash?: string; notes?: unknown; agent_tab?: boolean }): Promise<any> {
  const id = ctx.db.normalizeId("session_decisions", a.decision_id);
  const row: Doc<"session_decisions"> | null = id ? await ctx.db.get(id) : null;
  const review = row?.plan_review;
  if (!row || !review) return { error: "Plan review not found" };
  if (!(await userMayRead(ctx, userId, row)) || !personMayResolve(row, userId)) return { error: "Unauthorized: not your decision" };
  const conversation = await ctx.db.get(row.conversation_id);
  if (planSessionGone(conversation)) return { refused: "gone", error: "The session is gone, so nobody is waiting for this answer" };
  if (!(await canAccessConversation(ctx as any, userId, conversation))) return { error: "Unauthorized: not your decision" };
  const latest = await latestRound(ctx, review.plan_id);
  // A card a newer round took over (withdrawn) or still waiting on an old round: Approve is refused, and the new card is named.
  if (latest && latest.round !== review.round && (row.status === "pending" || row.status === "withdrawn")) {
    const open = (await reviewRows(ctx, review.plan_id, ["pending"])).find((r) => r.plan_review?.round === latest.round);
    return { refused: "superseded", error: `Round ${latest.round} replaced this one`, round: latest.round, ...(open ? { decision_id: open._id, short_id: open.short_id } : {}) };
  }
  // What the card is now (status, and which answer when answered), so a press that arrives late says what really happened.
  if (row.status !== "pending") return { already_resolved: true, status: row.status, ...(row.status === "answered" && row.answer_index !== undefined ? { answer_index: row.answer_index } : {}), sent: await sentAmong(ctx, userId, review.plan_id, a.notes) };
  // Who answers, and by which route (lib/answerRoute.ts): refused as any card's answer is, before a note is written.
  const verdict = { status: "answered" as const, answer_index: a.action === "approve" ? APPROVE : CHANGES };
  const by = { kind: "user" as const, id: String(userId), user_id: userId, signed_in: true, plan_review: true, ...(a.agent_tab ? { agent_tab: true } : {}) };
  const refusal = await answerRefusal(ctx as any, row, by, verdict);
  if (refusal) return { error: refusal };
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
  // A press that cannot carry all of its notes goes nowhere: an answer without the notes the person wrote is not the answer they gave.
  // More notes than the plan keeps for a person: the way on is to delete some, which is what this refusal says.
  const past = Array.isArray(a.notes) ? a.notes.length - PLAN_UNSENT_NOTES_MAX : 0;
  if (past > 0) return { refused: "too_many", over: past, error: planNotesFullWords(past) };
  const carried = parsePlanNotes(a.notes, PLAN_UNSENT_NOTES_MAX);
  const written = carried.drafts.length ? await writeNotes(ctx, userId, review.plan_id, carried.drafts) : null;
  if (written?.over) return { refused: "too_many", over: written.over, error: planNotesFullWords(written.over) };
  const notTaken = carried.skipped + (written?.refused.length ?? 0);
  // Nothing is cut to fit: a note past its limits is named as such, the others by what is wrong with a note the server cannot hold.
  if (notTaken) return { refused: "not_taken", count: notTaken, ...(carried.tooLong ? { reason: "too_long" } : {}), error: carried.tooLong ? planNotesTooLongWords(carried.tooLong) : `${notTaken} of your notes could not be saved (a round that is not open, or a note that is not valid): reload the page and try again` };
  // The person's own notes only: another person's unsent drafts stay theirs to send, never sent under this name. Read by index, at most what the plan keeps for them.
  const unsent = (await unsentNotesOf(ctx, userId, review.plan_id))
    .filter((n) => planNoteTaken(n))
    .sort((x, y) => x.round - y.round || x.created_at - y.created_at);
  if (a.action === "changes" && unsent.length === 0) return { refused: "no_notes", error: "Write a note first" };

  const now = Date.now();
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
  // The viewer's own unsent notes, and the newest sent ones (they are in the session already), read by index. A sent note quotes the document, so a limit on it leaves a viewer only their own.
  const notes = (await roundDocOpen(ctx, userId, planId)) ? await notesForViewer(ctx, userId, planId) : await unsentNotesOf(ctx, userId, planId);
  const rows = await decisionRowsForViewer(ctx, userId, await withLiveSession(ctx, visible), (r) => inViewerQueue(ctx, r, userId));
  // A card says its session has ended before anyone presses on it, whether or not the viewer's queue holds it.
  const ended = new Map<string, boolean>();
  for (const r of rows) if (!ended.has(String(r.conversation_id))) { const c = await ctx.db.get(r.conversation_id); ended.set(String(r.conversation_id), planSessionGone(c)); }
  return { decisions: rows.map((r) => (ended.get(String(r.conversation_id)) ? { ...r, asker_ended: true } : r)), notes };
}

/** One round's text, for whoever reads the session. */
export async function planRoundText(ctx: Ctx, userId: Id<"users">, planId: Id<"plans">, round: number): Promise<{ round: number; text: string; hash: string; path?: string } | null> {
  if (!(await mayReadRoundText(ctx, userId, planId))) return null;
  const row = await roundOf(ctx, planId, round);
  const text = row ? await roundText(ctx, row) : null;
  return row && text ? { round: row.round, text: text.text, hash: text.hash, ...(row.path ? { path: row.path } : {}) } : null;
}
