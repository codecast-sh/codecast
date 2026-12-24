// A wake of a session that shepherds tasks, from what waits on the tasks to the message (docs/architecture/task-shepherd.md).
//
// A session may shepherd many tasks and has ONE trigger for all of them: an `agent_tasks` event row of its own type,
// `task_shepherd`. What happens on a task is stored on its shepherd row as a wait and starts the session's chain with a
// short first wait (so a comment and an edit seconds apart are one message), or joins the chain that is live. When the
// chain fires the whole session is looked at: a run going means waiting on, an hour with six messages already means
// holding until it allows another, otherwise every task that waits goes out in one message, at most five.
//
// Nothing is lost on the way. A message is never cleared from the rows when it is handed to the trigger: its waits stay
// until a run claims the trigger (`settleSent`), so a trigger that is paused, cancelled or killed before anyone read the
// message hands everything back the next time anything looks. Comments are read from the task by a watermark
// (`told_at`), so the same comment is told once however many times the message is rebuilt.

import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { isTerminalTaskStatus } from "@codecast/shared/tasks";
import { patchTask, tasksOriginatedBy, triggerSpent } from "./agentTaskRows";
import { canAccessTask } from "./access";
import { insertTask } from "./triggerInsert";
import { BATCH_FIRST_WAIT_MS, MAX_WAKE_RETRIES, PICKUP_GRACE_MS, SHEPHERD_MAX_RUNTIME_MS, chainLive, newChainMark, wakeRetryDelay } from "./prWakeRetry";
import { triggerBusy } from "./prWakeUnread";
import { gatherBrief } from "./taskShepherdBrief";
import { buildStandingPrompt, buildTaskWakePrompt } from "./taskWakePrompt";

type Row = Doc<"task_shepherds">;
type Wait = NonNullable<Row["waits"]>[number];
type Ctx = { db: any; scheduler?: any };
type Result = { woken: boolean; reason?: string };

/** Messages a session gets an hour, over all its tasks: a chatty issue cannot keep it running. What is over waits and goes with the next. */
export const TASK_WAKES_PER_HOUR = 6;
/** Tasks one message covers. */
export const TASK_BATCH_MAX = 5;
/** Waits one row keeps. Past it the oldest go; their comments are still read from the task. */
export const MAX_WAITS = 30;
const HOUR_MS = 60 * 60 * 1000;
export const TRIGGER_EVENT = "task_shepherd";

/* ---------------- the pure parts ---------------- */

/** Add a wait: a comment once, any other reason once (the newest says it). Oldest first, capped. */
export function withWait(waits: readonly Wait[], wait: Wait): { waits: Wait[]; cut: number } {
  const kept = waits.filter((w) => (wait.comment_id ? String(w.comment_id ?? "") !== String(wait.comment_id) : w.reason !== wait.reason || (w.detail ?? "") !== (wait.detail ?? "")));
  const next = [...kept, wait].sort((a, b) => a.at - b.at);
  const cut = Math.max(0, next.length - MAX_WAITS);
  return { waits: next.slice(cut), cut };
}

/** When this session's messages went out inside the hour, each time once, oldest first. */
export const liveStamps = (rows: ReadonlyArray<Pick<Row, "wake_stamps">>, now: number): number[] =>
  [...new Set(rows.flatMap((r) => r.wake_stamps ?? []).filter((at) => now - at < HOUR_MS))].sort((a, b) => a - b);

/** When the hour allows another message; null when it already does. */
export const limitFreeAt = (stamps: number[]): number | null =>
  stamps.length < TASK_WAKES_PER_HOUR ? null : stamps[stamps.length - TASK_WAKES_PER_HOUR] + HOUR_MS;

type Carrier = Pick<Doc<"agent_tasks">, "status" | "run_at" | "last_run_at" | "firing_claimed_at"> | null | undefined;

/** Did a run claim the trigger since this row's message went out? Then the message was heard. */
export const delivered = (row: Pick<Row, "sent_at">, trigger: Carrier): boolean =>
  row.sent_at != null && !!trigger && Math.max(trigger.last_run_at ?? 0, trigger.firing_claimed_at ?? 0) >= row.sent_at;

/** Does the trigger still hold the message, unread? */
export const holdsUnread = (row: Pick<Row, "sent_at">, trigger: Carrier): boolean =>
  row.sent_at != null && !!trigger && trigger.status !== "running" && trigger.run_at != null && !delivered(row, trigger);

/**
 * What a row's sent message has become: heard (its waits and comments are told), still unread (nothing to change), or
 * gone (the trigger was paused or cancelled before anyone read it, so everything is owed again).
 */
export function settledRow(row: Row, trigger: Carrier): Partial<Row> | null {
  if (row.sent_at == null) return null;
  if (delivered(row, trigger)) return { waits: (row.waits ?? []).filter((w) => w.at > row.sent_at!), told_at: row.sent_at, sent_at: undefined };
  if (holdsUnread(row, trigger) || trigger?.status === "running") return null;
  return { sent_at: undefined };
}

/* ---------------- the trigger ---------------- */

/** The session's trigger, when it has one that can still fire. */
export async function triggerOfSession(ctx: Ctx, conversationId: Id<"conversations">): Promise<Doc<"agent_tasks"> | null> {
  const mine = (await tasksOriginatedBy(ctx as any, conversationId)).filter((t) => t.event_filter?.event_type === TRIGGER_EVENT && !triggerSpent(t.status));
  return mine.find((t) => t.status !== "paused") ?? mine[0] ?? null;
}

export async function ensureTrigger(ctx: Ctx, conversation: Doc<"conversations">, tasks: Array<{ short_id: string; title: string }>): Promise<Doc<"agent_tasks"> | null> {
  const existing = await triggerOfSession(ctx, conversation._id);
  if (existing) return existing;
  const { id } = await insertTask(ctx as any, conversation.user_id, {
    title: "Shepherd tasks",
    prompt: buildStandingPrompt(tasks),
    originating_conversation_id: String(conversation._id),
    project_path: conversation.project_path,
    schedule_type: "event",
    event_filter: { event_type: TRIGGER_EVENT },
    mode: "apply",
    max_runtime_ms: SHEPHERD_MAX_RUNTIME_MS,
  } as any);
  return await ctx.db.get(id);
}

/** Stand the session's trigger down: nothing is shepherded any more. */
export async function retireTrigger(ctx: Ctx, conversationId: Id<"conversations">): Promise<void> {
  const trigger = await triggerOfSession(ctx, conversationId);
  if (!trigger || trigger.status === "completed") return;
  await patchTask(ctx as any, trigger, { status: "completed", run_at: undefined, lease_holder: undefined, lease_expires_at: undefined });
}

/* ---------------- chains ---------------- */

/** Start the session's chain with the first short wait, unless one is live. A row names the chain it started. */
export async function startChain(ctx: Ctx, row: Row, siblings: Row[], now: number): Promise<void> {
  if (siblings.some((r) => chainLive(r.chain_until, now))) return;
  const mark = newChainMark(now);
  await ctx.db.patch(row._id, { chain_until: mark });
  await ctx.scheduler?.runAfter(BATCH_FIRST_WAIT_MS, (internal as any).taskShepherd.wake, { conversation_id: row.conversation_id, attempt: 1, chain: mark });
}

/** Record a wait on a row and make sure a chain will look at it. */
export async function recordWait(ctx: Ctx, row: Row, wait: Wait, now: number): Promise<void> {
  const { waits, cut } = withWait(row.waits ?? [], wait);
  await ctx.db.patch(row._id, { waits, ...(cut ? { waits_cut: (row.waits_cut ?? 0) + cut } : {}), updated_at: now });
  const rows: Row[] = await ctx.db.query("task_shepherds").withIndex("by_conversation", (q: any) => q.eq("conversation_id", row.conversation_id)).collect();
  await startChain(ctx, row, rows, now);
}

/* ---------------- the wake ---------------- */

/** Why a row can no longer be woken for, or null when it still can. A row whose task or access is gone is off for good. */
async function whyOff(ctx: Ctx, row: Row): Promise<{ task: Doc<"tasks"> | null; off?: NonNullable<Row["off_reason"]> }> {
  const task: Doc<"tasks"> | null = await ctx.db.get(row.task_id);
  if (!task) return { task, off: "stopped" };
  if (!(await canAccessTask(ctx as any, row.user_id, task))) return { task, off: "access" };
  if (isTerminalTaskStatus(task.status)) return { task, off: task.status === "dropped" ? "dropped" : "done" };
  return { task };
}

/** One session's chain fired: look at the whole session, then wait, hold or send. */
export async function fireSession(ctx: Ctx, conversationId: Id<"conversations">, attempt: number, chain: number): Promise<Result> {
  const rows: Row[] = await ctx.db.query("task_shepherds").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conversationId)).collect();
  if (!rows.some((r) => r.chain_until === chain)) return { woken: false, reason: "stale" };
  const now = Date.now();
  const clearChain = async () => { for (const r of rows) if (r.chain_until != null) await ctx.db.patch(r._id, { chain_until: undefined }); };
  const conversation: Doc<"conversations"> | null = await ctx.db.get(conversationId);
  if (!conversation) { await clearChain(); return { woken: false, reason: "no_session" }; }

  const live: Array<{ row: Row; task: Doc<"tasks"> }> = [];
  for (const row of rows.filter((r) => r.enabled)) {
    const { task, off } = await whyOff(ctx, row);
    if (off || !task) await ctx.db.patch(row._id, { enabled: false, off_reason: off, waits: undefined, sent_at: undefined, chain_until: undefined, updated_at: now });
    else live.push({ row, task });
  }
  if (live.length === 0) { await retireTrigger(ctx, conversationId); await clearChain(); return { woken: false, reason: "disabled" }; }

  const trigger = await ensureTrigger(ctx, conversation, live.map((l) => ({ short_id: l.task.short_id ?? "", title: l.task.title ?? "" })));
  if (!trigger) { await clearChain(); return { woken: false, reason: "no_trigger" }; }
  // A paused trigger ends the chain here, with every wait kept: the resume starts it again, and the line says it is paused.
  if (trigger.status === "paused") { await clearChain(); return { woken: false, reason: "paused" }; }

  // What the last message became. A heard one is told; one the trigger no longer holds is owed again.
  for (const l of live) {
    const carrier = l.row.trigger_id ? (l.row.trigger_id === trigger._id ? trigger : await ctx.db.get(l.row.trigger_id)) : trigger;
    const settled = settledRow(l.row, carrier);
    if (settled) { await ctx.db.patch(l.row._id, settled); l.row = { ...l.row, ...settled } as Row; }
  }
  const waiting = live.filter((l) => l.row.waits?.length);
  if (waiting.length === 0) { await clearChain(); return { woken: false, reason: "nothing" }; }

  // A run going, or a message handed over a moment ago and not picked up: wait on. A run has a limit, a pickup has none
  // (the grace ends and the message is taken back by being built again).
  if (triggerBusy(trigger, now)) {
    const running = trigger.status === "running";
    if (running && attempt >= MAX_WAKE_RETRIES) { await clearChain(); return { woken: false, reason: "still_running" }; }
    const wait = running ? wakeRetryDelay(attempt) : Math.max(5000, trigger.run_at! + PICKUP_GRACE_MS - now + 1000);
    await ctx.scheduler?.runAfter(wait, (internal as any).taskShepherd.wake, { conversation_id: conversationId, attempt: running ? attempt + 1 : attempt, chain });
    return { woken: false, reason: "retry_scheduled" };
  }

  const stamps = liveStamps(rows, now);
  const freeAt = limitFreeAt(stamps);
  if (freeAt != null) {
    // The hour is spent: one call when it allows another, not a poll. What waits keeps waiting, and goes with that message.
    const mark = freeAt + 1000 + Math.random();
    await ctx.db.patch(rows.find((r) => r.chain_until === chain)!._id, { chain_until: mark });
    await ctx.scheduler?.runAfter(freeAt - now + 1000, (internal as any).taskShepherd.wake, { conversation_id: conversationId, attempt: 1, chain: mark });
    return { woken: false, reason: "limited" };
  }

  waiting.sort((a, b) => a.row.waits![0].at - b.row.waits![0].at);
  const briefs: Array<{ l: (typeof live)[number]; brief: Awaited<ReturnType<typeof gatherBrief>>["brief"]; reason: Wait["reason"] }> = [];
  const heard: Row[] = [];
  for (const l of waiting) {
    if (briefs.length >= TASK_BATCH_MAX) break;
    const { brief, waits } = await gatherBrief(ctx, l.row, l.task, now);
    // What the session already heard (a comment handed to it directly) leaves nothing to say.
    if (waits.length === 0) { heard.push(l.row); continue; }
    briefs.push({ l: { ...l, row: { ...l.row, waits } as Row }, brief, reason: waits[waits.length - 1].reason });
  }
  for (const row of heard) await ctx.db.patch(row._id, { waits: [], updated_at: now });
  if (briefs.length === 0) { await clearChain(); return { woken: false, reason: "delivered_directly" }; }

  await patchTask(ctx as any, trigger, { prompt: buildTaskWakePrompt(briefs.map((b) => b.brief), now), status: "scheduled", run_at: now });
  const sentRows = new Set<string>();
  for (const { l, reason } of briefs) {
    sentRows.add(String(l.row._id));
    await ctx.db.patch(l.row._id, {
      waits: l.row.waits,
      sent_at: now,
      trigger_id: trigger._id,
      last_wake_at: now,
      last_wake_reason: reason,
      // A message built again before anyone read it is the same wake.
      wake_count: (l.row.wake_count ?? 0) + (rows.find((r) => r._id === l.row._id)?.sent_at != null ? 0 : 1),
      wake_stamps: [...liveStamps([l.row], now), now].slice(-TASK_WAKES_PER_HOUR),
      kept_why: undefined,
      chain_until: undefined,
      updated_at: now,
    });
  }
  // The rest of the session's rows keep the stamp too: the hour counts this session's messages, not one row's.
  for (const r of rows) if (!sentRows.has(String(r._id))) await ctx.db.patch(r._id, { chain_until: undefined });
  // Tasks that did not fit keep their waits and get a chain of their own: the next message goes when this run has been read.
  const left = waiting.filter((l) => !sentRows.has(String(l.row._id)) && !heard.some((h) => h._id === l.row._id));
  if (left.length) await startChain(ctx, left[0].row, [], now);
  return { woken: true };
}
