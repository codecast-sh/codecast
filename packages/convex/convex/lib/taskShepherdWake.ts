// A wake of a session that shepherds tasks, from what waits on the tasks to the message (docs/architecture/task-shepherd.md).
//
// A session may shepherd many tasks and has ONE trigger for all of them: an `agent_tasks` event row of its own type,
// `task_shepherd`. What happens on a task is stored on its shepherd row as a wait and starts the session's chain with a
// short first wait (so a comment and an edit seconds apart are one message), or joins the chain that is live. When the
// chain fires the whole session is looked at: a run going means waiting on, an hour with six messages already means
// holding until it allows another, otherwise every task that waits goes out in one message, at most five.
//
// Nothing is lost on the way. A message is never cleared from the rows when it is handed to the trigger: its waits stay
// until a run of the trigger has finished (`settledRow`), so a trigger that is paused, cancelled or killed before anyone read the
// message hands everything back the next time anything looks. Comments are read from the task by a watermark
// (`told_at`) on the time they reached us (`_creationTime`, never a tracker's own clock), so the same comment is told
// once however many times the message is rebuilt. A message nobody has read is rebuilt only when something new came, and
// a rebuild is the same wake: no stamp. What did not fit in a message waits for the run that reads it to end
// (taskShepherd.triggerChanged "ended"), never for a timer.

import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { isTerminalTaskStatus } from "@codecast/shared/tasks";
import { patchTask, tasksOriginatedBy, triggerSpent } from "./agentTaskRows";
import { canAccessTask } from "./access";
import { insertTask } from "./triggerInsert";
import { BATCH_FIRST_WAIT_MS, MAX_WAKE_RETRIES, PICKUP_GRACE_MS, SHEPHERD_MAX_RUNTIME_MS, chainLive, newChainMark, wakeRetryDelay } from "./prWakeRetry";
import { triggerBusy } from "./prWakeUnread";
import { READ_CAP, commentJudge, gatherBrief, isOwnWords, keptStanding } from "./taskShepherdBrief";
import { buildStandingPrompt, buildTaskWakePrompt } from "./taskWakePrompt";

type Row = Doc<"task_shepherds">;
type Wait = NonNullable<Row["waits"]>[number];
export type Kept = NonNullable<Row["kept"]>[number];
type Ctx = { db: any; scheduler?: any };
type Result = { woken: boolean; reason?: string };

/** Messages a session gets an hour, over all its tasks: a chatty issue cannot keep it running. What is over waits and goes with the next. */
export const TASK_WAKES_PER_HOUR = 6;
/** Tasks one message covers. */
export const TASK_BATCH_MAX = 5;
/** Waits one row keeps. Past it the oldest go; their comments are still read from the task. */
export const MAX_WAITS = 30;
/** Kept items one row holds. Past it the oldest go; a kept comment is still read from the task with the next message. */
export const MAX_KEPT = 10;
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

/** Add a kept item: one per comment, one per kind of change. Oldest first, capped. */
export function withKept(kept: readonly Kept[], item: Kept): Kept[] {
  const rest = kept.filter((k) => (item.comment_id ? String(k.comment_id ?? "") !== String(item.comment_id) : k.comment_id != null || k.reason !== item.reason || (k.detail ?? "") !== (item.detail ?? "") || k.where !== item.where));
  return [...rest, item].sort((a, b) => a.at - b.at).slice(-MAX_KEPT);
}

/** When this session's messages went out inside the hour, each time once, oldest first. */
export const liveStamps = (rows: ReadonlyArray<Pick<Row, "wake_stamps">>, now: number): number[] =>
  [...new Set(rows.flatMap((r) => r.wake_stamps ?? []).filter((at) => now - at < HOUR_MS))].sort((a, b) => a - b);

/** When the hour allows another message; null when it already does. */
export const limitFreeAt = (stamps: number[]): number | null =>
  stamps.length < TASK_WAKES_PER_HOUR ? null : stamps[stamps.length - TASK_WAKES_PER_HOUR] + HOUR_MS;

type Carrier = Pick<Doc<"agent_tasks">, "status" | "run_at" | "last_run_at" | "firing_claimed_at"> | null | undefined;

/**
 * Did a run finish since this row's message went out? Then the message was heard. A claim does not say so: the machine
 * claims first and sends after, so a send that failed leaves the claim's stamp on a trigger whose session got nothing.
 */
export const delivered = (row: Pick<Row, "sent_at">, trigger: Carrier): boolean =>
  row.sent_at != null && !!trigger && (trigger.last_run_at ?? 0) >= row.sent_at;

/** Is a run that claimed this message going now? It counts as read while the run lasts, and is owed again if the run fails. */
export const beingRead = (row: Pick<Row, "sent_at">, trigger: Carrier): boolean =>
  row.sent_at != null && trigger?.status === "running" && (trigger.firing_claimed_at ?? 0) >= row.sent_at;

/** Does the trigger still hold the message, unread? */
export const holdsUnread = (row: Pick<Row, "sent_at">, trigger: Carrier): boolean =>
  row.sent_at != null && !!trigger && trigger.status !== "running" && trigger.run_at != null && !delivered(row, trigger);

/**
 * What a row's sent message has become: heard (its waits and comments are told), still unread (nothing to change), or
 * gone (the trigger was paused or cancelled before anyone read it, so everything is owed again). A row that goes off
 * while the run is going counts its message as heard: that run is most often the one that closed the task.
 */
export function settledRow(row: Row, trigger: Carrier, goingOff = false): Partial<Row> | null {
  if (row.sent_at == null) return null;
  if (delivered(row, trigger) || (goingOff && beingRead(row, trigger))) {
    // What is kept stays: it goes only when the person sends it (or its comment is deleted, or it is judged anew).
    return { waits: (row.waits ?? []).filter((w) => w.at > row.sent_at!), told_at: row.sent_at, sent_at: undefined };
  }
  if (holdsUnread(row, trigger) || trigger?.status === "running") return null;
  return { sent_at: undefined };
}

/** The trigger that carried a row's message: the session's own when the row names it, else what the row names. */
async function carrierOf(ctx: Ctx, row: Row, trigger?: Carrier & { _id?: Id<"agent_tasks"> }): Promise<Carrier> {
  if (!row.trigger_id) return trigger ?? null;
  if (trigger && (trigger as any)._id === row.trigger_id) return trigger;
  return await ctx.db.get(row.trigger_id);
}

/** Settle a row's sent message now (what was heard is told, the rest owed again) and return the row as it stands. */
export async function settleRow(ctx: Ctx, row: Row, trigger?: Carrier, goingOff = false): Promise<Row> {
  if (row.sent_at == null) return row;
  const patch = settledRow(row, await carrierOf(ctx, row, trigger as any), goingOff);
  if (!patch) return row;
  await ctx.db.patch(row._id, patch);
  return { ...row, ...patch } as Row;
}

/**
 * A row stops being woken for: what its last message said and was heard is settled first (so the comments it carried
 * are not told again after a reopen or an undo), what was not heard stays owed, and the message's stamp goes either way.
 */
export async function settleBeforeOff(ctx: Ctx, row: Row): Promise<Row> {
  const settled = await settleRow(ctx, row, undefined, true);
  if (settled.sent_at == null) return settled;
  await ctx.db.patch(row._id, { sent_at: undefined });
  return { ...settled, sent_at: undefined } as Row;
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

/** Keep something on a row that may not wake the session: no chain starts, it waits for the person to send it. */
export async function recordKept(ctx: Ctx, row: Row, item: Kept, now: number): Promise<void> {
  await ctx.db.patch(row._id, { kept: withKept(await keptStanding(ctx, row.kept), item), updated_at: now });
}

/** A reopened task: what came while it was closed and may not wake the session is kept, as it would have been had the row been on. */
export async function keepWhileClosed(ctx: Ctx, row: Row, task: Doc<"tasks">, now: number): Promise<void> {
  const owner: Doc<"users"> | null = await ctx.db.get(row.user_id);
  const judge = commentJudge(ctx, task, owner);
  const since = row.told_at ?? row.created_at;
  const came: Doc<"task_comments">[] = await ctx.db.query("task_comments").withIndex("by_task_id", (q: any) => q.eq("task_id", task._id).gt("_creationTime", since)).order("desc").take(READ_CAP);
  let kept = await keptStanding(ctx, row.kept);
  // What already waits (a press before the close, an answer before the kill) is on its way: kept as well, it would be named as not sent.
  const waiting = new Set((row.waits ?? []).map((w) => String(w.comment_id ?? "")));
  for (const c of came.reverse()) {
    if (waiting.has(String(c._id)) || isOwnWords(c, row, owner) || kept.some((k) => String(k.comment_id ?? "") === String(c._id))) continue;
    const judged = await judge(c);
    if (!judged.go && judged.why !== "own") kept = withKept(kept, { at: c._creationTime, why: judged.why, where: judged.where, who: judged.who, comment_id: c._id });
  }
  await ctx.db.patch(row._id, { kept: kept.length ? kept : undefined, updated_at: now });
}

/** What a close keeps of the waits: what the person pressed, for the reopen to send. The rest is judged anew when it comes. */
export const pressedWaits = (waits: readonly Wait[] | undefined): Wait[] | undefined => {
  const kept = (waits ?? []).filter((w) => w.pressed);
  return kept.length ? kept : undefined;
};

/** Which kept things a press sends: one comment, the changes no comment carries, or everything (the CLI's `tell`). */
export type KeptPick = { comment_id: Id<"task_comments"> } | { changes: true } | undefined;

/** Move what is kept into the waits, so the session hears it now: the person's own say, which needs no other check. */
export async function tellKept(ctx: Ctx, row: Row, now: number, pick?: KeptPick): Promise<number> {
  const standing = await keptStanding(ctx, row.kept);
  const chosen = (k: Kept) => !pick || ("comment_id" in pick ? String(k.comment_id ?? "") === String(pick.comment_id) : !k.comment_id);
  const kept = standing.filter(chosen);
  if (kept.length === 0) {
    // Nothing to send, but a comment that was deleted leaves the list all the same.
    if (standing.length !== (row.kept ?? []).length) await ctx.db.patch(row._id, { kept: standing.length ? standing : undefined });
    return 0;
  }
  const rest = standing.filter((k) => !chosen(k));
  let waits: Wait[] = row.waits ?? [];
  let cut = 0;
  // The press is stamped by our own clock and never at or before a message that is out: no message heard or unread can count it as told.
  const at = Math.max(now, (row.sent_at ?? 0) + 1);
  for (const k of kept) {
    const wait: Wait = k.comment_id
      ? { reason: "comment", at, detail: k.who, comment_id: k.comment_id, pressed: true }
      : { reason: k.reason ?? "edited", at, detail: k.detail, pressed: true };
    const next = withWait(waits, wait);
    waits = next.waits;
    cut += next.cut;
  }
  await ctx.db.patch(row._id, { waits, kept: rest.length ? rest : undefined, ...(cut ? { waits_cut: (row.waits_cut ?? 0) + cut } : {}), updated_at: now });
  const rows: Row[] = await ctx.db.query("task_shepherds").withIndex("by_conversation", (q: any) => q.eq("conversation_id", row.conversation_id)).collect();
  await startChain(ctx, row, rows, now);
  return kept.length;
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
  // The message covers what reached us up to this instant. A wait a note stamped a moment after this call began is
  // already on the rows: the instant is never before the newest of them, so a settle by it cannot drop one the message missed.
  const now = Math.max(Date.now(), ...rows.flatMap((r) => [...(r.waits ?? []).map((w) => w.at), ...(r.kept ?? []).map((k) => k.at)]));
  const clearChain = async () => { for (const r of rows) if (r.chain_until != null) await ctx.db.patch(r._id, { chain_until: undefined }); };
  const conversation: Doc<"conversations"> | null = await ctx.db.get(conversationId);
  if (!conversation) { await clearChain(); return { woken: false, reason: "no_session" }; }

  const live: Array<{ row: Row; task: Doc<"tasks"> }> = [];
  for (const row of rows.filter((r) => r.enabled)) {
    const { task, off } = await whyOff(ctx, row);
    if (off || !task) {
      // What the last message said and was heard is settled before the row goes off: a reopen must not tell it again.
      const settled = await settleBeforeOff(ctx, row);
      await ctx.db.patch(row._id, { enabled: false, off_reason: off, ...(off === "done" || off === "dropped" ? { waits: pressedWaits(settled.waits) } : { waits: undefined, kept: undefined }), sent_at: undefined, chain_until: undefined, ...(settled.told_at !== row.told_at ? { told_at: settled.told_at } : {}), updated_at: now });
    } else live.push({ row, task });
  }
  if (live.length === 0) { await retireTrigger(ctx, conversationId); await clearChain(); return { woken: false, reason: "disabled" }; }

  const trigger = await ensureTrigger(ctx, conversation, live.map((l) => ({ short_id: l.task.short_id ?? "", title: l.task.title ?? "" })));
  if (!trigger) { await clearChain(); return { woken: false, reason: "no_trigger" }; }
  // A paused trigger ends the chain here, with every wait kept: the resume starts it again, and the line says it is paused.
  if (trigger.status === "paused") { await clearChain(); return { woken: false, reason: "paused" }; }

  // What the last message became. A heard one is told; one the trigger no longer holds is owed again.
  for (const l of live) {
    l.row = await settleRow(ctx, l.row, trigger);
    // A row that sent nothing yet holds the trigger that is there now (the trigger events name it).
    if (l.row.sent_at == null && l.row.trigger_id !== trigger._id) { await ctx.db.patch(l.row._id, { trigger_id: trigger._id }); l.row = { ...l.row, trigger_id: trigger._id } as Row; }
  }
  const waiting = live.filter((l) => l.row.waits?.length);
  if (waiting.length === 0) { await clearChain(); return { woken: false, reason: "nothing" }; }

  // A run going, or a message handed over a moment ago and not picked up: wait on. A run has a limit, and when it is
  // spent the end of that run starts the chain again (taskShepherd.triggerChanged "ended"), so nothing is left with
  // nobody coming back. A pickup has no limit: the grace ends and the message is looked at again.
  if (triggerBusy(trigger, now)) {
    const running = trigger.status === "running";
    if (running && attempt >= MAX_WAKE_RETRIES) { await clearChain(); return { woken: false, reason: "still_running" }; }
    const wait = running ? wakeRetryDelay(attempt) : Math.max(5000, trigger.run_at! + PICKUP_GRACE_MS - now + 1000);
    await ctx.scheduler?.runAfter(wait, (internal as any).taskShepherd.wake, { conversation_id: conversationId, attempt: running ? attempt + 1 : attempt, chain });
    return { woken: false, reason: "retry_scheduled" };
  }

  // A message nobody read, still on the trigger, is rebuilt only when something new came, and the rebuild is the same wake.
  // Its tasks come first: the new text replaces the old, so one left out would count as told without having been read.
  const held = (l: { row: Row }) => l.row.sent_at != null && l.row.trigger_id === trigger._id;
  waiting.sort((a, b) => Number(held(b)) - Number(held(a)) || a.row.waits![0].at - b.row.waits![0].at);
  const rebuilding = waiting.slice(0, TASK_BATCH_MAX).some(held);
  const stamps = liveStamps(rows, now);
  const freeAt = limitFreeAt(stamps);
  if (freeAt != null && !rebuilding) {
    // The hour is spent: one call when it allows another, not a poll. What waits keeps waiting, and goes with that message.
    const mark = freeAt + 1000 + Math.random();
    await ctx.db.patch(rows.find((r) => r.chain_until === chain)!._id, { chain_until: mark });
    await ctx.scheduler?.runAfter(freeAt - now + 1000, (internal as any).taskShepherd.wake, { conversation_id: conversationId, attempt: 1, chain: mark });
    return { woken: false, reason: "limited" };
  }

  const briefs: Array<{ l: (typeof live)[number]; brief: Awaited<ReturnType<typeof gatherBrief>>["brief"]; reason: Wait["reason"]; fresh: boolean; later: Wait[] }> = [];
  const heard: Array<{ row: Row; later: Wait[] }> = [];
  for (const l of waiting) {
    if (briefs.length >= TASK_BATCH_MAX) break;
    const { brief, waits, later, fresh } = await gatherBrief(ctx, l.row, l.task, now);
    // What the session already heard (a comment handed to it directly) leaves nothing to say.
    if (waits.length === 0) { heard.push({ row: l.row, later }); continue; }
    briefs.push({ l: { ...l, row: { ...l.row, waits } as Row }, brief, reason: waits[waits.length - 1].reason, fresh, later });
  }
  for (const h of heard) await ctx.db.patch(h.row._id, { waits: h.later, updated_at: now });
  if (briefs.length === 0) { await clearChain(); return { woken: false, reason: "delivered_directly" }; }
  if (!briefs.some((b) => b.fresh)) { await clearChain(); return { woken: false, reason: "unread_held" }; }

  await patchTask(ctx as any, trigger, { prompt: buildTaskWakePrompt(briefs.map((b) => b.brief), now), status: "scheduled", run_at: now });
  const sentRows = new Set<string>();
  const again = briefs.some((b) => held(b.l));
  for (const { l, reason, later } of briefs) {
    sentRows.add(String(l.row._id));
    await ctx.db.patch(l.row._id, {
      waits: [...l.row.waits!, ...later],
      sent_at: now,
      trigger_id: trigger._id,
      last_wake_at: now,
      last_wake_reason: reason,
      // The row as it stands after the settle: one whose message was heard counts this as a new message, one built again does not.
      wake_count: (l.row.wake_count ?? 0) + (l.row.sent_at != null ? 0 : 1),
      // A message built again before anyone read it is the same wake: it adds no stamp.
      ...(again ? {} : { wake_stamps: [...liveStamps([l.row], now), now].slice(-TASK_WAKES_PER_HOUR) }),
      chain_until: undefined,
      updated_at: now,
    });
  }
  // The rest of the session's rows keep their waits: what did not fit goes when the run that reads this message ends.
  for (const r of rows) if (!sentRows.has(String(r._id)) && r.chain_until != null) await ctx.db.patch(r._id, { chain_until: undefined });
  return { woken: true };
}
