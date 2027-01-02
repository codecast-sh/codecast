import { checkConversationAccess } from "./privacy";
import type { Doc, Id } from "./_generated/dataModel";
import { byQueueOrder, isWaitingInQueue, queueAtBefore } from "./lib/sessionQueue";
import { nameUntitledSession, titleWaitingSession } from "./lib/provisionalTitle";
import { internal } from "./_generated/api";
import { isHostedAgentType, isMachineWake, isMemoryNoticeClientId, isRecoveryContinueClientId, DAEMON_COMMAND_TTL_MS } from "@codecast/shared/contracts";
import type { WakeCause } from "@codecast/shared/contracts/assistant";
import { isConversationSafetyBlocked } from "./conversationSafety";
import { firingDriven, resumedFiringOf } from "@codecast/shared/contracts/triggerAgent";
import { hasSessionTagRefs } from "@codecast/shared/contracts/sessionTags";

type DbCtx = { db: any; scheduler?: { runAfter: (delayMs: number, fn: any, args: any) => Promise<unknown> }; runMutation?: (fn: any, args: any) => Promise<any> };

/** A row queued for a conversation no device owns yet (schema pending_messages.target_device_id). */
export const UNOWNED_TARGET_DEVICE = "none";

/** It was ended for good (endsForGood) and nobody has reopened it since. Restore clears
 *  the kill stamp, and an unrelated later kill has its own. */
export function endedByDone(row: { inbox_done_at?: number; inbox_killed_at?: number }): boolean {
  return row.inbox_done_at != null && row.inbox_done_at === row.inbox_killed_at;
}

export function sameOptionalIds(left: unknown[] | undefined, right: unknown[] | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.length === right.length
    && left.every((value, index) => String(value) === String(right[index]));
}

/** The stops that end a session for good: a person's Done in the app, and `cast kill --final`.
 *  A worker taken down with its lead carries the lead's cause behind `cascade<-`. */
export const FINAL_KILL = "cli:kill-final";
const FINAL_CAUSES: ReadonlySet<string> = new Set(["web:killSession", "web:killSessions", FINAL_KILL]);
export function endsForGood(cause: string | undefined): boolean {
  return !!cause && FINAL_CAUSES.has(cause.replace(/^cascade<-/, ""));
}

/** Refuse a command that would bring back a session ended for good. A person reopens it first
 *  (the app's archive, or Run on a card that holds `cast restore`), and then any command works. */
export function refuseReviveOfDone(conversation: { inbox_done_at?: number; inbox_killed_at?: number; short_id?: string; _id: unknown }): void {
  if (!endedByDone(conversation)) return;
  const id = conversation.short_id ?? String(conversation._id).slice(0, 7);
  throw new Error(`${id} was ended for good, so nothing was done. Only a person can reopen it, from the archive in the app. If yours asked for it back, a card they press Run on does it too: cast decide --run "cast restore ${id}". To ask what it did: cast read ${id}.`);
}

export const DONE_SEND_REFUSAL = "This session is done. Its owner can reopen it from the archive.";

/** Done stands until one of the session's owners writes to it: whoever the
 *  send rule (canSendProductMessage) calls an owner (its runner, its owner set, a member of the
 *  team that owns it). Anyone else it would let send is refused. */
export async function refusedAsDone(ctx: { db: any }, userId: Id<"users">, conversation: any): Promise<boolean> {
  return endedByDone(conversation) && (await checkConversationAccess(ctx, userId, conversation)) !== "owner";
}

export type PendingMessageDeliveryAllocation = {
  protocolVersion: number;
  deliveryId: string;
  conversationSequence: number;
  executionEpoch: number;
};

export type PendingMessageInsertFields = {
  conversationId: Id<"conversations">;
  fromUserId: Id<"users">;
  ownerUserId: Id<"users">;
  fromConversationId?: Id<"conversations">;
  content: string;
  imageStorageId?: Id<"_storage">;
  imageStorageIds?: Id<"_storage">[];
  clientId?: string;
  origin?: "scheduler";
  // A person wrote this (see enqueuePendingMessage.human).
  human?: boolean;
  // Sent from a signed-in composer (schema pending_messages.channel).
  channel?: "composer";
  typedText?: string;
  // Codecast's own "continue" (schema pending_messages.codecast_resume).
  codecastResume?: ResumeMark;
  createdAt: number;
  // Park the row as "held" (a standing session's turn, released by the wake
  // rail's flush) instead of "pending".
  held?: boolean;
  // Held for the end of the agent's turn (schema pending_messages.queued).
  queued?: boolean;
  // Handed over out of sight (schema pending_messages.quiet).
  quiet?: boolean;
  // The server's own "continue" (schema pending_messages.recovery).
  recovery?: boolean;
  // The earlier role seat this was sent to (schema pending_messages.moved_from_conversation_id).
  movedFromConversationId?: Id<"conversations">;
};

/**
 * The channel a send on a session login carries: "composer", with the words
 * the person typed, only when the composer's own submit hands those words
 * over. Every other send through the same rail (a mod, an ask-agent brief, a
 * limit "continue", a button's words, a joint send carrying others' drafts)
 * leaves it unset and reads as a program.
 */
export function composerChannel(typed: unknown): { channel?: "composer"; typed_text?: string } {
  return typeof typed === "string" && typed.trim() ? { channel: "composer", typed_text: typed } : {};
}

export class PendingMessageWriteError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "PendingMessageWriteError";
  }
}

function fail(code: string, message: string): never {
  throw new PendingMessageWriteError(code, message);
}

function requireCanonicalId(value: string | undefined, field: string): string {
  if (!value?.trim() || value !== value.trim()) {
    fail("INVALID_PENDING_MESSAGE_ID", `${field} must be non-empty canonical text`);
  }
  return value;
}

function requirePositiveSafeInteger(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    fail("INVALID_PENDING_MESSAGE_DELIVERY", `${field} must be a positive safe integer`);
  }
}

function validateDelivery(
  clientId: string | undefined,
  delivery: PendingMessageDeliveryAllocation,
): void {
  const canonicalClientId = requireCanonicalId(clientId, "clientId");
  requireCanonicalId(delivery.deliveryId, "deliveryId");
  if (delivery.deliveryId !== canonicalClientId) {
    fail(
      "PENDING_MESSAGE_DELIVERY_ID_MISMATCH",
      "deliveryId must be the caller-stable clientId",
    );
  }
  requirePositiveSafeInteger(delivery.protocolVersion, "protocolVersion");
  requirePositiveSafeInteger(delivery.conversationSequence, "conversationSequence");
  requirePositiveSafeInteger(delivery.executionEpoch, "executionEpoch");
}

async function insertPendingMessageRow(
  ctx: DbCtx,
  fields: PendingMessageInsertFields,
  delivery?: PendingMessageDeliveryAllocation,
  resendOfDeliveryId?: string,
): Promise<{ id: Id<"pending_messages">; conversation: any }> {
  if (delivery) validateDelivery(fields.clientId, delivery);
  if (resendOfDeliveryId !== undefined) {
    const originalDeliveryId = requireCanonicalId(
      resendOfDeliveryId,
      "resendOfDeliveryId",
    );
    const clientId = requireCanonicalId(fields.clientId, "clientId");
    if (!delivery) {
      fail(
        "RISK_RESEND_REQUIRES_FENCED_DELIVERY",
        "risk-bearing resend must include a fenced delivery allocation",
      );
    }
    if (clientId === originalDeliveryId) {
      fail(
        "RISK_RESEND_REQUIRES_NEW_ID",
        "risk-bearing resend must use a new logical delivery id",
      );
    }
  }

  const conversation = await ctx.db.get(fields.conversationId);
  const id = await ctx.db.insert("pending_messages", {
    conversation_id: fields.conversationId,
    target_device_id: conversation?.owner_device_id || UNOWNED_TARGET_DEVICE,
    kill_generation: conversation?.pending_kill_generation ?? 0,
    from_user_id: fields.fromUserId,
    owner_user_id: fields.ownerUserId,
    from_conversation_id: fields.fromConversationId,
    ...(fields.movedFromConversationId ? { moved_from_conversation_id: fields.movedFromConversationId } : {}),
    content: fields.content,
    image_storage_id: fields.imageStorageId,
    image_storage_ids: fields.imageStorageIds,
    client_id: fields.clientId,
    origin: fields.origin,
    human: fields.human || undefined,
    ...(fields.channel ? { channel: fields.channel, ...(fields.typedText ? { typed_text: fields.typedText } : {}) } : {}),
    ...(fields.codecastResume ? { codecast_resume: fields.codecastResume } : {}),
    status: fields.held || fields.queued ? ("held" as const) : ("pending" as const),
    ...(fields.queued ? { queued: true } : {}),
    ...(fields.quiet ? { quiet: true } : {}),
    ...(fields.recovery ? { recovery: true } : {}),
    created_at: fields.createdAt,
    retry_count: 0,
    ...(delivery
      ? {
          delivery_protocol_version: delivery.protocolVersion,
          delivery_id: delivery.deliveryId,
          conversation_sequence: delivery.conversationSequence,
          execution_epoch: delivery.executionEpoch,
          delivery_status: "pending" as const,
        }
      : {}),
    ...(resendOfDeliveryId !== undefined
      ? { resend_of_delivery_id: resendOfDeliveryId }
      : {}),
  });
  return { id, conversation };
}

/**
 * A message brings a stopped session back: arm the triggers its stop took
 * (lib/agentTaskRows rearmStoppedTriggers). Every path where a message clears a
 * stop calls this before it does, while the row still says which stop it was.
 *
 * A person's message also reaches a session a machine already woke, when
 * triggers a person stopped are still down: stop_record is still there then. A
 * send into any other session reads nothing here.
 *
 * With `tell`, the session reads what came back and what did not
 * (closedTriggers.ts) before the message: call it before that message takes its
 * place in the queue. `held`: the caller releases held rows once its own message
 * is in, so a person's message is not moved ahead of the note.
 *
 * Called by reference: agentTaskRows' imports would sit behind every entry that sends (entryClosure.test.ts).
 */
export async function rearmTriggersOnWake(
  ctx: DbCtx,
  conversation: any,
  message: { human?: boolean; quiet?: boolean; origin?: string; content?: string; client_id?: string; from_user_id: Id<"users"> },
  tell?: { allocate: (clientId: string) => Promise<PendingMessageDeliveryAllocation | null>; at: number; held?: boolean },
): Promise<Id<"pending_messages"> | null> {
  const person = message.human === true && !isMachineWake(message);
  const stopped = conversation.inbox_killed_at || conversation.inbox_dismissed_at;
  if (!stopped && !(person && conversation.stop_record)) return null;
  const note: { content: string; at: number } | null | undefined = await ctx.runMutation?.(internal.agentTasks.rearmOnWake, { conversation_id: conversation._id, ...(person ? { person: message.from_user_id } : {}) });
  if (!note || !tell) return null;
  // One stop can be answered more than once: by a machine, then by each person whose triggers waited.
  const clientId = `closed-triggers:${conversation._id}:${note.at}:${person ? message.from_user_id : "machine"}`;
  return await insertEnqueuedPendingMessage(ctx, {
    conversationId: conversation._id,
    fromUserId: conversation.user_id,
    ownerUserId: conversation.user_id,
    content: note.content,
    clientId,
    // The queue goes by this time: a tie with the message would leave the order open.
    createdAt: tell.at - 1,
    held: tell.held,
    delivery: (await tell.allocate(clientId)) ?? undefined,
  });
}

/**
 * The DELIVERY-side twin of the enqueue wake-up rules (pendingMessages'
 * enqueuePendingMessage): if the system is injecting a message into a
 * conversation, that conversation is alive, whatever its inbox flags still say.
 *
 * Without this a message that outlived a kill — a leftover legacy row, or a
 * fenced delivery the kill could not cancel — lands in the pane and runs the
 * session while the row still carries inbox_killed_at. The record then
 * contradicts reality, and (since classifyWorkState now reads a killed row as
 * "idle") it does so INVISIBLY: a session busily working while the inbox files
 * it as retired. Record follows reality.
 *
 * Deliberately does NOT clear inbox_stashed_at: stash means "keep working out of
 * my sight", so delivering into a stashed session is its intended behavior and
 * must not drag it back into the active inbox (mirrors enqueue's machine-wake
 * rule). Lives here, not in pendingMessages, so both the legacy status path and
 * the fenced delivery path (executionBindings) can call it without an import
 * cycle.
 */
export async function reviveConversationOnDelivery(
  ctx: DbCtx,
  conversationId: Id<"conversations">,
  message: any,
): Promise<boolean> {
  const conversation = await ctx.db.get(conversationId);
  if (!conversation || endedByDone(conversation)) return false;
  const revive: Record<string, unknown> = {};
  if (conversation.inbox_killed_at) revive.inbox_killed_at = undefined;
  if (conversation.inbox_dismissed_at) revive.inbox_dismissed_at = undefined;
  if (conversation.status === "completed") revive.status = "active";
  if (Object.keys(revive).length === 0) return false;
  // Words a person wrote before the stop are no answer to it.
  const after = message.created_at > (conversation.inbox_killed_at ?? conversation.inbox_dismissed_at ?? 0);
  await rearmTriggersOnWake(ctx, conversation, { ...message, human: message.human === true && after });
  await ctx.db.patch(conversationId, revive);
  return true;
}

/**
 * Whether a send that would set a stopped session going again goes nowhere. A machine sends a switch's continues when
 * it has room, up to hours later, so this is asked as each send arrives, and every installed cast obeys it.
 * - A killed session stays killed: any queued message would reopen it. A person's revive press (acct-revive-*) names a
 *   stopped session too, so one sent on after a kill goes nowhere either.
 * - A session held to its brief (keepsToBrief) takes no continue of recovery's own. A press on it alone was let
 *   through when it was made.
 * - The notice of a program ended for memory is for an agent at work, so it goes to neither.
 */
export function refusesResume(conv: Pick<Doc<"conversations">, "inbox_killed_at" | "one_brief">, clientId: string | null | undefined): boolean {
  if (isRecoveryContinueClientId(clientId) || isMemoryNoticeClientId(clientId)) return !!conv.inbox_killed_at || conv.one_brief === true;
  return !!conv.inbox_killed_at && !!clientId?.startsWith("acct-revive-");
}

/** Whether `conv` is the run a trigger's firing resumed from its park: before the first beat the parked id says so, after it
 *  only `parked_run_at` does, which goes with the firing. The one reading of that for recovery (heldByTrigger) and for a
 *  switch's late continue (refusesTakenSwitchContinue). */
export function triggerOwnsRun(task: Pick<Doc<"agent_tasks">, "parked_run_session_uuid" | "parked_run_at" | "last_run_conversation_id">, conv: Pick<Doc<"conversations">, "_id" | "session_id">): boolean {
  return task.parked_run_session_uuid === conv.session_id || (task.parked_run_at !== undefined && String(task.last_run_conversation_id) === String(conv._id));
}

/**
 * Whether a message continues a parked Codex thread for a firing that is over: stopped, paused, failed, or followed by another
 * (resumeClientId names it). Delivered then, the old thread would work beside the run that took its place. Asked when a daemon
 * sends one (also again, after a restart) and when one is claimed for delivery, so no way a firing ends has to find the message.
 */
export async function endedRunResume(ctx: DbCtx, clientId: string | null | undefined): Promise<boolean> {
  const firing = resumedFiringOf(clientId);
  if (!firing) return false;
  const taskId = ctx.db.normalizeId("agent_tasks", firing.taskId);
  const task = taskId ? await ctx.db.get(taskId) : null;
  return task?.status !== "running" || task.firing_generation !== firing.generation;
}

/**
 * Whether the continue an account switch owes a session goes nowhere because its trigger took that very run after the switch
 * was made. A machine keeps such a continue in its room queue up to six hours (cli switchContinues), so the trigger does not
 * wait for it: it takes the run, and the late send is refused where it arrives, asked as each one does and obeyed by every
 * installed cast. The machine takes the refusal as it takes refusesResume's and drops the entry. A switch made after the claim
 * (the resumed run met a second limit) goes through, and so does every other kind of continue. The same for a run the trigger
 * gave up (an edit, a claim that started anew), also once that firing is over: the trigger's own list says when (let_go_runs).
 */
export async function refusesTakenSwitchContinue(ctx: DbCtx, conv: Pick<Doc<"conversations">, "_id" | "session_id" | "agent_task_id">, clientId: string | null | undefined): Promise<boolean> {
  const [, commandRef, conversationRef] = clientId?.match(SWITCH_CONTINUE_ID_RE) ?? [];
  const pressed = !!clientId?.startsWith("acct-revive-"); // a person's press on the web paints its own id, which the switch's args carry back (client_ids)
  if (!conv.agent_task_id || !(pressed || (commandRef && conversationRef === String(conv._id)))) return false;
  const task = await ctx.db.get(conv.agent_task_id);
  if (!task) return false;
  const gaveUp = task.let_go_runs?.find((r: { uuid: string; at: number; replaced?: boolean }) => r.replaced && r.uuid === conv.session_id)?.at;
  const took = firingDriven(task, Date.now()) && triggerOwnsRun(task, conv) ? task.firing_claimed_at : undefined;
  if (gaveUp === undefined && took === undefined) return false;
  const takenAt = Math.max(gaveUp ?? 0, took ?? 0);
  if (pressed) { // the press is the switch command that names the id: made before the trigger took the run, or after (which goes through)
    const asked = (c: any) => c.command === "switch_account" && c.created_at <= takenAt && c.args?.includes(clientId) && JSON.parse(c.args).client_ids?.[String(conv._id)] === clientId;
    const [waiting, ran] = await Promise.all([
      ctx.db.query("daemon_commands").withIndex("by_user_pending", (q: any) => q.eq("user_id", task.user_id).eq("executed_at", undefined)).order("desc").take(200),
      ctx.db.query("daemon_commands").withIndex("by_user_pending", (q: any) => q.eq("user_id", task.user_id).gt("executed_at", Date.now() - RESUME_MARK_MAX_AGE_MS)).order("desc").take(200),
    ]);
    return [...waiting, ...ran].some(asked);
  }
  const commandId = ctx.db.normalizeId("daemon_commands", commandRef);
  const command = commandId ? await ctx.db.get(commandId) : null;
  return !!command && command.created_at <= takenAt;
}

/**
 * Whether a send that carries a trigger's firing may go in. The daemon must carry the identity it got at claim time: a
 * fresh claim on the same task, even by the same daemon, cannot admit an older send. `answer` is what the send returns
 * without queueing anything: null when refused, or the message this firing already has. Otherwise the message is queued
 * under `clientId` and noted on `taskId`; both are absent for a send that is no firing.
 */
export async function triggerSendAdmission(
  ctx: DbCtx,
  conversationId: Id<"conversations">,
  args: { content: string; origin?: "scheduler"; trigger_claim?: { task_id: Id<"agent_tasks">; generation: number; daemon_id: string } },
): Promise<{ answer?: Id<"pending_messages"> | null; clientId?: string; taskId?: Id<"agent_tasks"> }> {
  const refused = { answer: null };
  const triggerId = args.origin === "scheduler"
    ? args.content.match(/^<scheduled-task\b[^>]*\btask-id="([^"]+)"/)?.[1] : undefined;
  let claim = args.trigger_claim;
  const envelope = args.content.match(/^<scheduled-task\b[^>]*\bclaim-v1="([^"]+)"/)?.[1];
  if (!claim && envelope) {
    try { claim = JSON.parse(decodeURIComponent(envelope)); } catch { return refused; }
    if (!claim || typeof claim.task_id !== "string" || !Number.isSafeInteger(claim.generation)
      || typeof claim.daemon_id !== "string") return refused;
  }
  if (!claim && !triggerId) return {};
  if (!claim && triggerId) {
    const legacyId = ctx.db.normalizeId("agent_tasks", triggerId);
    const legacy = legacyId ? await ctx.db.get(legacyId) : null;
    if (!legacy || legacy.firing_generation !== undefined || legacy.firing_protocol
      || !legacy.lease_holder || legacy.firing_claimed_at === undefined) return refused;
    claim = { task_id: legacy._id, generation: 0, daemon_id: legacy.lease_holder };
  }
  if (!claim || args.origin !== "scheduler" || triggerId !== claim.task_id) return refused;
  if (!ctx.db.normalizeId("agent_tasks", claim.task_id)) return refused;
  const task = await ctx.db.get(claim.task_id);
  if (!task || task.originating_conversation_id !== conversationId
    || (task.firing_generation ?? 0) !== claim.generation) return refused;
  // The receipt survives completion, so retries never queue a second row.
  if (task.firing_message_id) return { answer: task.firing_message_id };
  if (task.status !== "running" || task.lease_holder !== claim.daemon_id
    || task.firing_claimed_at === undefined || (task.lease_expires_at ?? 0) <= Date.now()) return refused;
  return { clientId: `trigger:${claim.task_id}:${claim.generation}`, taskId: task._id };
}

/** The sole raw insertion path for a newly admitted product/legacy message. */
export async function insertEnqueuedPendingMessage(
  ctx: DbCtx,
  fields: PendingMessageInsertFields & {
    delivery?: PendingMessageDeliveryAllocation;
  },
): Promise<Id<"pending_messages">> {
  const { id, conversation } = await insertPendingMessageRow(ctx, fields, fields.delivery);
  // The first words into a row nobody named (the composer's pre-made
  // session, a fire-and-forget start) name it until the titler runs. It reuses
  // the row the insert read, so a batch of sends (a takeover) reads nothing more.
  if (!fields.held) await nameUntitledSession(ctx, conversation, fields.content);
  // A first message held while its session waits to start names it now.
  if (!fields.held) await titleWaitingSession(ctx, conversation);
  // A person's own typed words @-naming a teammate tell them, from every composer (sessionTags.ts).
  // Scheduled, not imported: sessionTags' imports would sit behind every entry that sends (entryClosure.test.ts).
  if (fields.channel === "composer" && fields.typedText && hasSessionTagRefs(fields.typedText) && ctx.scheduler) {
    await ctx.scheduler.runAfter(0, internal.sessionTags.tagSent, { conversation_id: conversation._id, writer_id: fields.fromUserId, typed: fields.typedText });
  }
  return id;
}

/** The sole raw insertion path for an explicitly accepted ambiguity-risk resend. */
export async function insertRiskResendPendingMessage(
  ctx: DbCtx,
  fields: PendingMessageInsertFields & {
    clientId: string;
    delivery: PendingMessageDeliveryAllocation;
    resendOfDeliveryId: string;
  },
): Promise<Id<"pending_messages">> {
  const { id } = await insertPendingMessageRow(
    ctx,
    fields,
    fields.delivery,
    fields.resendOfDeliveryId,
  );
  return id;
}

/**
 * Release what was queued for the end of the agent's turn (pending_messages
 * .queued): held rows go to "pending" in queue order, so the session takes
 * them next. Called where a turn is seen to end (managedSessions'
 * applyAgentStatus) and by anyone who may send into the session. Idempotent.
 */
export async function releaseQueuedRows(ctx: { db: any }, conversationId: Id<"conversations">): Promise<number> {
  const held: any[] = await ctx.db.query("pending_messages")
    .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversationId).eq("status", "held")).collect();
  const queued = held.filter((r) => r.queued);
  for (const row of queued) await ctx.db.patch(row._id, { status: "pending" });
  return queued.length;
}

/**
 * A person's message goes in ahead of the agent and worker messages waiting
 * in the session's queue, and behind other people's. A busy lead takes a
 * worker report a minute, so first-come order left a person's message 30
 * minutes behind reports (jx790pj, 2026-12-08). Placed by queue_at, so the
 * daemon's head of queue and the web's queue card show the same order, and
 * anyone can still drag it back. `note` is what the session reads right before
 * it (rearmTriggersOnWake), so it moves along.
 */
export async function putAheadOfMachineRows(ctx: { db: any }, conversationId: Id<"conversations">, messageId: Id<"pending_messages">, note?: Id<"pending_messages"> | null): Promise<void> {
  const others = (await ctx.db.query("pending_messages")
    .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversationId).eq("status", "pending"))
    .collect())
    .filter((m: any) => String(m._id) !== String(messageId))
    .sort(byQueueOrder);
  const waiting = others.filter((m: any) => isWaitingInQueue(m));
  const firstMachine = waiting[waiting.findLastIndex((m: any) => m.human === true) + 1];
  if (!firstMachine) return;
  const at = queueAtBefore(others, String(firstMachine._id));
  if (at === null) return;
  await ctx.db.patch(messageId, { queue_at: at });
  if (!note) return;
  const upTo = [...others.slice(0, others.indexOf(firstMachine)), { ...firstMachine, _id: messageId, queue_at: at }];
  await ctx.db.patch(note, { queue_at: queueAtBefore(upTo, String(messageId)) ?? undefined });
}

export type PendingRowFields = {
  retry_count?: number;
  delivered_at?: number;
  paste_verified_at?: number;
  claimed_at?: number;
  delivery_disposition_reason?: string;
  delivery_hold_screen?: string;
  delivery_force?: boolean;
};

/** A pending row a repend to this retry count and hold would write back
 *  unchanged. A patch rewrites the whole row, content and hold screen included
 *  (~6.7 KB on prod), so such a repend writes nothing. retry_count is part of
 *  the test: it is the daemon's backoff rung, so a bump is a real change (ct-101300).
 *  So is a daemon's claim: clearing it lets `cast send --cancel` take the row. */
export function isAlreadyRepended(
  msg: { status: string } & PendingRowFields,
  retryCount = 0,
  hold?: { reason: string; screen?: string },
  force?: boolean,
): boolean {
  return msg.status === "pending" && (msg.retry_count ?? 0) === retryCount && msg.delivered_at === undefined
    && msg.paste_verified_at === undefined && msg.claimed_at === undefined && msg.delivery_disposition_reason === hold?.reason
    && msg.delivery_hold_screen === hold?.screen && (!force || msg.delivery_force === true);
}

/** The hold a queued row carries, for a repend that must keep it. The daemon that wrote it
 *  tries again by its own clock; dropping it here only made that daemon write it back. */
export function heldAs(msg: { status: string } & PendingRowFields): { reason: string; screen?: string } | undefined {
  if (msg.status !== "pending" || !msg.delivery_disposition_reason) return undefined;
  return { reason: msg.delivery_disposition_reason, screen: msg.delivery_hold_screen };
}

export type WakeScheduler = { runAfter: (delayMs: number, fn: any, args: any) => Promise<unknown> };

/** The one wake rule for a hosted conversation: a row became pending, so the
 *  turn engine runs (assistant/entry.ts wake). A safety stop never starts a
 *  turn. Returns false for any other conversation, which a daemon serves. */
export async function wakeHostedConversation(
  ctx: { scheduler?: WakeScheduler },
  conversation: any,
  cause: WakeCause,
): Promise<boolean> {
  if (!isHostedAgentType(conversation?.agent_type)) return false;
  if (isConversationSafetyBlocked(conversation)) return true;
  if (!ctx.scheduler) throw new Error("A hosted conversation needs a scheduler to wake");
  await ctx.scheduler.runAfter(0, internal.assistant.entry.wake, { conversation_id: conversation._id, cause });
  return true;
}

// ---------------------------------------------------------------------------
// The mark on codecast's own "continue": the message that sets a stopped session going again (its account's limit, a
// dropped connection), sent by the automatic pass or by `cast accounts use --continue`. A reader that must know whether anyone wrote to
// a session (Union's landing voids a reviewer's verdict when somebody did) can then leave exactly these out.
//
// The mark lives on the queue row (pending_messages.codecast_resume) and is computed for the reader, never taken
// from a caller: no public function has an argument for it. The server marks its own sends (true). A machine sends the
// continue itself after a switch, on the same API token its sessions hold, and may pass a listed session over because
// it needs none. So that send only points at its switch, and counts once the machine's report on that switch names the
// session among those it took on (`continues`): a reader sees no mark before the report, or from a machine whose cast
// reports no names. Whoever sends first under such an id can only send the word the switch was about to send, once.
// ---------------------------------------------------------------------------

/** The only text that is ever sent or read under the mark. */
export const RESUME_TEXT = "continue";

/** A machine holds a continue up to six hours while it waits for room (cli switchContinues QUEUE_ENTRY_MAX_AGE_MS), counted from when it ran the switch. */
export const RESUME_MARK_MAX_AGE_MS = 6 * 60 * 60_000 + DAEMON_COMMAND_TTL_MS;

const SWITCH_CONTINUE_ID_RE = /^acct-switch-([^-]+)-([^-]+)$/;

/** The client id of the continue a switch sends to one session. The daemon mints the same one. */
export function switchContinueClientId(commandId: string, conversationId: string): string {
  return `acct-switch-${commandId}-${conversationId}`;
}

/** Codecast's own send, or the switch a machine's send names, which has yet to say so. */
export type ResumeMark = true | Id<"daemon_commands">;

/** Whether this switch may owe the session a continue of codecast's own, not one a person's press painted an id for. */
export function switchOwesResume(command: Doc<"daemon_commands"> | null, userId: Id<"users">, conversationId: string, now: number): boolean {
  if (!command || command.command !== "switch_account" || String(command.user_id) !== String(userId)) return false;
  if (now - command.created_at > RESUME_MARK_MAX_AGE_MS) return false;
  let args: any;
  try { args = JSON.parse(command.args ?? ""); } catch { return false; }
  if (!args || args.continue_blocked === false || args.client_ids?.[conversationId]) return false;
  return [args.conversation_ids, args.follow_ids].some((ids) => Array.isArray(ids) && ids.includes(conversationId));
}

/** The switch a send to a public function names as its own, when that switch may owe this session a continue. Never for a person's send. */
export async function switchOfResumeSend(
  ctx: { db: any },
  userId: Id<"users">,
  conversationId: Id<"conversations">,
  send: { content: string; client_id?: string; human?: boolean; image_storage_id?: unknown; image_storage_ids?: unknown[] },
): Promise<Id<"daemon_commands"> | undefined> {
  if (send.human || send.content !== RESUME_TEXT || send.image_storage_id || send.image_storage_ids?.length) return undefined;
  const [, commandRef, conversationRef] = send.client_id?.match(SWITCH_CONTINUE_ID_RE) ?? [];
  if (!commandRef || conversationRef !== String(conversationId)) return undefined;
  const commandId = ctx.db.normalizeId("daemon_commands", commandRef);
  return commandId && switchOwesResume(await ctx.db.get(commandId), userId, String(conversationId), Date.now()) ? commandId : undefined;
}

/** Whether the machine that ran this switch reported the session among those it took on to continue. */
function switchContinued(command: Doc<"daemon_commands"> | null, conversationId: string): boolean {
  if (!command?.executed_at || !command.result) return false;
  try {
    const { continues } = JSON.parse(command.result);
    return Array.isArray(continues) && continues.includes(conversationId);
  } catch { return false; }
}

/** The mark of the queue row this very line settled on, while both still say only that. Of a machine's send, its report is not read here. */
async function resumeMarkOf(ctx: { db: any }, message: Doc<"messages">): Promise<ResumeMark | undefined> {
  if (message.role !== "user" || message.content !== RESUME_TEXT || !message.client_id) return undefined;
  if (message.images?.length || message.files?.length || message.tool_results?.length) return undefined;
  const row: Doc<"pending_messages"> | null = await ctx.db.query("pending_messages")
    .withIndex("by_conversation_client_id", (q: any) => q.eq("conversation_id", message.conversation_id).eq("client_id", message.client_id))
    .first();
  if (!row?.codecast_resume || row.human || row.content !== RESUME_TEXT || String(row.echo_message_id) !== String(message._id)) return undefined;
  return row.codecast_resume;
}

/** Whether a transcript line is a marked continue. */
export async function isCodecastResume(ctx: { db: any }, message: Doc<"messages">): Promise<boolean> {
  const mark = await resumeMarkOf(ctx, message);
  return mark === true || (!!mark && switchContinued(await ctx.db.get(mark), String(message.conversation_id)));
}

/**
 * The recent lines a user turn that names no delivery may be folded into as a copy (messages.ts findDuplicateUserRow).
 * Someone who types "continue" soon after codecast sent its own said it too, and folded in, their word would read as
 * codecast's. So a marked line takes only a copy of itself, which carries its time, whether or not the report is in.
 */
export async function withoutResumeLines(ctx: { db: any }, recent: Doc<"messages">[], timestamp: number): Promise<Doc<"messages">[]> {
  const kept = await Promise.all(recent.map(async (m) => m.timestamp === timestamp || !(await resumeMarkOf(ctx, m))));
  return recent.filter((_, i) => kept[i]);
}
