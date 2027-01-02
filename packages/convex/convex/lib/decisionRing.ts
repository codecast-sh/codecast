// What a decision card's phone push says, and whether it still should. A leaf
// (no pushRouter import), so the push flush can re-check a staged card push
// without closing a cycle through lib/decisionPush.ts.
import { parkedNow, type ParkFields } from "@codecast/shared/contracts/decisionPark";
import type { Doc, Id } from "../_generated/dataModel";
import { CARD_GATE_NODE_ID } from "@codecast/shared/contracts/changeCard";
import { DECISION_PUSH_MAX_OPTIONS, decisionPushAnswer, decisionPushCategory, decisionPushOn } from "@codecast/shared/contracts";
import { answerableByNumber } from "./linqProtocol";

type Ctx = { db: any };

export const DECISION_PUSH_TYPE = "decision_waiting";

type Card = { _id: any; question: string; short_id?: string; status: string; blocking: boolean; silent?: boolean; trial?: boolean };

/** A person's own pending cards from before asked_user_ids existed: they have no
 *  queue row, so the owner index is the only way to them. The index names the
 *  absent field, since a card is about 17 KB and a runner can hold a hundred
 *  newer ones, which their queue rows already carry. */
export function ownPendingBeforeAsked(ctx: Ctx, userId: Id<"users">): Promise<Doc<"session_decisions">[]> {
  return ctx.db.query("session_decisions")
    .withIndex("by_user_status_asked", (q: any) => q.eq("user_id", userId).eq("status", "pending").eq("asked_user_ids", undefined))
    .collect();
}

/** Whether a person parked their queue row (snoozed to a time, or on a thing) and it has not come back yet. */
export { parkedNow };

/** Whether a decision's queue row waits on this person now: theirs, pending, and not snoozed. */
export function queueRowWaits(row: { user_id: unknown; status: string } & ParkFields, userId: unknown, now: number = Date.now()): boolean {
  return String(row.user_id) === String(userId) && row.status === "pending" && !parkedNow(row, now);
}

/** A card that rings a phone: open, parking its session, a person's to answer (not a pointer card, not a trial's). */
export function ringsPhone(d: Card): boolean {
  return d.status === "pending" && d.blocking && !d.silent && !d.trial;
}

/**
 * A run's change card held by a person: the line already tells them with its
 * own "card waiting" notice (workflow_runs → lineNotices.noticeCardWaiting,
 * the same predicate), so it does not ring a second time as a decision.
 */
export function lineNoticesCard(d: { workflow_run_id?: unknown; task_id?: unknown; card?: unknown; gate_node_id?: string; holder?: { kind: string } }): boolean {
  return !!d.workflow_run_id && !!d.task_id && d.holder?.kind === "user" && (!!d.card || d.gate_node_id === CARD_GATE_NODE_ID);
}

/** The ringing cards this session asked that still wait in this person's queue. */
async function cardsWaitingOn(ctx: Ctx, conversationId: Id<"conversations">, userId: Id<"users">): Promise<number> {
  const open = await ctx.db
    .query("session_decisions")
    .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversationId).eq("status", "pending"))
    .collect();
  let n = 0;
  for (const d of open) {
    if (!ringsPhone(d) || lineNoticesCard(d)) continue;
    const queued = await ctx.db
      .query("decision_inbox")
      .withIndex("by_decision", (q: any) => q.eq("decision_id", d._id))
      .collect();
    if (queued.some((r: any) => queueRowWaits(r, userId))) n++;
  }
  return n;
}

/** Whether this person's "waiting for you" would repeat a card that already rang them. */
export async function cardRangFor(ctx: Ctx, conversationId: Id<"conversations">, user: { _id: Id<"users">; notification_preferences?: { mention?: boolean; decision?: boolean } }): Promise<boolean> {
  if (!decisionPushOn(user.notification_preferences)) return false;
  return (await cardsWaitingOn(ctx, conversationId, user._id)) > 0;
}

/**
 * The bell stops claiming a card waits once none of this session's cards waits
 * on the person: answered, withdrawn, or handed to someone else.
 */
export async function settleDecisionWaiting(ctx: Ctx, conversationId: Id<"conversations">, userIds: Iterable<Id<"users"> | string>): Promise<void> {
  for (const userId of new Set([...userIds].map(String))) {
    const notes = (await ctx.db
      .query("notifications")
      .withIndex("by_recipient_conversation", (q: any) => q.eq("recipient_user_id", userId).eq("conversation_id", conversationId))
      .collect()).filter((n: any) => n.type === DECISION_PUSH_TYPE && !n.read);
    if (notes.length === 0) continue;
    if ((await cardsWaitingOn(ctx, conversationId, userId as Id<"users">)) > 0) continue;
    for (const n of notes) await ctx.db.patch(n._id, { read: true });
  }
}

export function sessionLabel(conv: { title?: string; project_path?: string } | null | undefined): string {
  return conv?.title?.trim() || conv?.project_path?.split("/").pop() || "Session";
}

function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** One card: the session asks the question. Several from one turn: one push listing them. */
export function decisionPushContent(
  conv: { title?: string; project_path?: string } | null | undefined,
  cards: Array<Pick<Card, "question" | "short_id">>,
): { title: string; body: string; link: string } {
  const label = sessionLabel(conv);
  if (cards.length === 1) {
    const [d] = cards;
    return { title: label, body: clip(d.question, 200), link: d.short_id ? `/decisions/${d.short_id}` : "/decisions" };
  }
  return {
    title: `${label}: ${cards.length} decisions`,
    body: cards.map((d, i) => `${i + 1}. ${clip(d.question, 100)}`).join("\n"),
    link: "/decisions",
  };
}

/**
 * A staged card push as it should go out now: only the cards still waiting on
 * this person (answered, withdrawn or handed elsewhere drop out). Null when
 * none is left; the same row when nothing changed.
 */
export async function liveDecisionPush<R extends { user_id: any; title: string; body: string; data?: any }>(
  ctx: Ctx,
  row: R,
): Promise<R | null> {
  const ids: string[] = row.data?.decision_ids ?? [];
  const live: Card[] = [];
  for (const id of ids) {
    const d = await ctx.db.get(id);
    if (!d || !ringsPhone(d)) continue;
    const queued = await ctx.db
      .query("decision_inbox")
      .withIndex("by_decision", (q: any) => q.eq("decision_id", d._id))
      .collect();
    if (queued.some((r: any) => queueRowWaits(r, row.user_id))) live.push(d);
  }
  if (live.length === 0) return null;
  if (live.length === ids.length) return row;
  const conv = await ctx.db.get((live[0] as any).conversation_id);
  const content = decisionPushContent(conv, live);
  return {
    ...row,
    title: content.title,
    body: content.body,
    data: { ...row.data, decision_ids: live.map((d) => String(d._id)), link: content.link },
  };
}

/** The longest question and option a numbered push carries: one that would be cut is answered in the app, where it is read whole. */
const NUMBERED_QUESTION_MAX = 300;
const NUMBERED_OPTION_MAX = 120;

/**
 * A card push its person can answer with a number: the question and its
 * options as the card says them now, the category whose buttons are those
 * numbers, and the mark the phone checks before it answers. Null for a push
 * about several cards, and for a card that must be read in the app first: a
 * protected one (answerableByNumber), one that runs a command, a plan review,
 * or one too long to show whole.
 */
export async function numberedDecisionPush(ctx: Ctx, row: { data?: any }): Promise<{ body: string; data: any; category_id: string } | null> {
  const ids: string[] = row.data?.decision_ids ?? [];
  if (ids.length !== 1) return null;
  const d: Doc<"session_decisions"> | null = await ctx.db.get(ids[0]);
  if (!d || d.run || d.plan_review || !answerableByNumber(d)) return null;
  const question = d.question.replace(/\s+/g, " ").trim();
  const labels = d.options.map((o) => o.label.replace(/\s+/g, " ").trim());
  if (labels.length > DECISION_PUSH_MAX_OPTIONS || question.length > NUMBERED_QUESTION_MAX || labels.some((l) => l.length > NUMBERED_OPTION_MAX)) return null;
  return {
    body: [question, ...labels.map((l, i) => `${i + 1}. ${l}`)].join("\n"),
    data: { ...row.data, answer: decisionPushAnswer({ id: d.short_id ?? String(d._id), question: d.question, options: d.options }) },
    category_id: decisionPushCategory(labels.length),
  };
}
