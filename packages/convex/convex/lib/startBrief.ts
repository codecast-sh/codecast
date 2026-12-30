import type { Doc, Id } from "../_generated/dataModel";
import { buildTaskSpawnPrompt } from "@codecast/shared/tasks";
import { buildOrchestratorStart, startLead } from "@codecast/shared/contracts/prioritySessionBrief";
import { canAccessDoc } from "./access";
import { priorityOfOwnSession } from "./prioritySessionRow";
import { byQueueOrder } from "./sessionQueue";

// The brief a session's first message carries under its person's words: a
// task's, for a session started to do it, and an orchestrator's, for a
// priority's own session. One message, so one start.
//
// A leaf on purpose: pendingMessages.ts imports these, and its static closure is
// budgeted (entryClosure.test.ts). lib/taskLaunch.ts reaches inboxFilters,
// projectPaths and privacy, which put every entry behind pendingMessages over.

/**
 * A session started to do a task from the new-session composer (createSession
 * task_start, stamped on the row) gets the task's brief with its first message,
 * under the person's words, as spawnSessionForTask's start gives it
 * (buildTaskSpawnPrompt). A session only linked to a task (a task page's chat,
 * the ops Fix start) is left alone. First: nothing reached it yet
 * (hasFirstMessage). `clientId`: a resend of the same message is
 * briefed the same way, so its de-duplication still matches.
 *
 * A priority's orchestrator (priorities.session_id, set as createSession makes
 * it) gets its brief the same way, with the body of the priority's plan as its
 * memory: an earlier orchestrator, or a teammate's, may have left one. Only a
 * person's message carries it, so what a machine queued does not count as first.
 */
export async function withStartBrief(
  ctx: { db: any },
  conversation: { _id: Id<"conversations">; active_task_id?: Id<"tasks">; task_start?: boolean; priority_id?: Id<"priorities">; message_count?: number } | null | undefined,
  content: string,
  clientId?: string,
): Promise<string> {
  const taskId = conversation?.task_start ? conversation.active_task_id : undefined;
  if (!conversation || !(taskId || conversation.priority_id)) return content;
  const p: Doc<"priorities"> | null = conversation.priority_id ? await ctx.db.get(conversation.priority_id) : null;
  const orchestrates = !!p && String(p.session_id ?? "") === String(conversation._id);
  if (await hasFirstMessage(ctx, conversation, { exceptClientId: clientId, byPerson: orchestrates })) return content;
  if (orchestrates) return orchestratorStart(ctx, p, content);
  const task = taskId ? await ctx.db.get(taskId) : null;
  return task ? buildTaskSpawnPrompt(task, content) : content;
}

/** Something is in the session or on its way to it, `exceptClientId` aside, and what a machine queued with `byPerson`. A message cancelled while it waited never was. */
export async function hasFirstMessage(ctx: { db: any }, conversation: { _id: Id<"conversations">; message_count?: number }, opts: { exceptClientId?: string; byPerson?: boolean } = {}): Promise<boolean> {
  if ((conversation.message_count ?? 0) > 0) return true;
  const queued: Doc<"pending_messages">[] = await ctx.db
    .query("pending_messages")
    .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conversation._id))
    .filter((q: any) => q.and(q.neq(q.field("status"), "cancelled"), ...(opts.byPerson ? [q.eq(q.field("human"), true)] : [])))
    .take(2);
  return queued.some((row) => !opts.exceptClientId || row.client_id !== opts.exceptClientId);
}

/** The body of a priority's spine plan, its session's memory: null when it has none, or its owner may not read the plan's doc. */
export async function planBodyOf(ctx: { db: any }, p: Pick<Doc<"priorities">, "plan_id" | "user_id">): Promise<{ short_id: string; body: string } | null> {
  const plan: Doc<"plans"> | null = p.plan_id ? await ctx.db.get(p.plan_id) : null;
  const doc: Doc<"docs"> | null = plan?.doc_id ? await ctx.db.get(plan.doc_id) : null;
  const body = doc && (await canAccessDoc(ctx, p.user_id, doc)) ? doc.content?.trim() : undefined;
  return plan && body ? { short_id: plan.short_id, body } : null;
}

/** `content`, the owner's first message to the priority's orchestrator, with its brief under it. */
export async function orchestratorStart(ctx: { db: any }, p: Doc<"priorities">, content: string): Promise<string> {
  const owner: Doc<"users"> | null = await ctx.db.get(p.user_id);
  return buildOrchestratorStart(content, { person: owner?.name?.trim() || "the person", title: p.title, id: p.short_id }, await planBodyOf(ctx, p));
}

/** Whether `stored` is `content` with a brief under it (withStartBrief): how a resend of a session's first message
 *  still matches the row its first attempt wrote. */
export function isBriefOf(stored: string, content: string): boolean {
  return startLead(stored) === content.trim();
}

/** A row whose delivery has begun: its words are the agent's by now. */
export const goingIn = (row: Pick<Doc<"pending_messages">, "status" | "delivery_status">): boolean =>
  row.status === "injected" || ["claimed", "delivery-started", "ambiguous"].includes(row.delivery_status ?? "");

/**
 * A person's message to a priority's orchestrator that has not started was cancelled, maybe the one with its
 * brief: the next person's message waiting takes the brief. With none, the notes queued behind it go too, or one
 * would start it with no brief; they are saved on the priority, where it reads them.
 */
export async function keepOrchestratorBrief(
  ctx: { db: any },
  conversationId: Id<"conversations">,
  cancelNotes: (ctx: { db: any }, conversation: Doc<"conversations">) => Promise<unknown>,
): Promise<void> {
  const conversation: Doc<"conversations"> | null = await ctx.db.get(conversationId);
  const priority = conversation && !conversation.message_count ? await priorityOfOwnSession(ctx, conversation) : null;
  if (!conversation || !priority) return;
  const rows: Doc<"pending_messages">[] = await ctx.db.query("pending_messages")
    .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conversationId))
    .collect();
  const sent = rows.filter((row) => row.human && row.status !== "cancelled").sort(byQueueOrder);
  if (!sent.length) await cancelNotes(ctx, conversation);
  else if (!goingIn(sent[0]) && sent[0].status !== "delivered" && !sent.some((row) => startLead(row.content) !== null)) {
    await ctx.db.patch(sent[0]._id, { content: await orchestratorStart(ctx, priority, sent[0].content) });
  }
}
