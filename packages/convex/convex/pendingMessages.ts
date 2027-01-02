import { publicPersonName } from "./lib/personNaming";
import { isClosedSession } from "@codecast/shared/contracts";
import { UNCONFIRMED_DELIVERY_REASON, isMidWorkReviveNotice, isMoveInterruptNotice, isRecoveryContinueClientId, isReservedDevice } from "@codecast/shared/contracts";
import { noteScreenRecordingSent } from "./lib/screenRecordingSent";
import { clearHasPendingIfQuiet } from "./lib/queueWait";
export { clearHasPendingIfQuiet };
import { isWaitReach, sendWaitNoticeBody, STUCK_SEND_WAIT_NOTIFY_MS } from "./sendWaitNotice";
import { parkForAttendingOwner, personSendContent, steeringOwnerFor, suggestFromTeammate } from "./teamSuggestions";
import { runsInParentProcess } from "@codecast/shared/contracts/runsInParent";
import { takeOverInProcessChild } from "./lib/inProcessTakeover";
import { unreachableTerminalOf } from "@codecast/shared/contracts/deliveryHold";
import { isWorkflowRunLog } from "./lib/runLog";
import { canDaemonSeePendingMessage, collectDeliverableForOwner, collectDeliverableForRelay, pendingMessageOwnerId } from "./lib/deliverableRead";
export { canDaemonSeePendingMessage, canRelaySeePendingMessage, collectDeliverableForOwner, pendingMessageOwnerId } from "./lib/deliverableRead";
import { clientRunAnswerRefusal } from "./lib/commandRuns";
import { formatShare, formatTokens, wakeCost, wakeFieldsOf } from "./wakeCost";
import { noteWriteCause } from "./lifecycleEvents";
import type { RegisteredMutation } from "convex/server";
import { mutation, query, internalMutation, internalQuery, internalAction } from "./functions";
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { verifyApiToken } from "./apiTokens";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { HOSTED_IMAGE_REFUSAL, HOSTED_INPUT_MAX_CHARS, type WakeCause } from "@codecast/shared/contracts/assistant";
import { callerFirst, distinctShortRef, findConversationByAnyRef, findConversationByAnyRefWhere, nameTwins, otherShortIdMatches } from "./conversationSessionLookup";
import { checkConversationAccess, standsWithRunner } from "./privacy";
import { hasGrantedSendAccess } from "./collab";
import { SEAT_RUNNER_LEFT, seatRunnerStands } from "./lib/seatPlace";
import { briefedByRun, leads, sentToEarlierSeat, successorSeatOf } from "./lib/roleSeats";
import { ackAssignmentOnEngage, addSessionOwnerRow, conversationHasHumanStarter, listSessionOwnerIds, listSessionPartyIds, syncPrimaryOwnerCache } from "./sessionOwners";
import { withOwnersAudit } from "./lib/ownersAudit";
import { clearViewerTriageOnSend, hideViewerClosesOnWake, isTeamOwnedConversation } from "./lib/viewerTriage";
import { recordTeamAnswer } from "./lib/teamSessionAnswer";
import { requireUser } from "./lib/auth";
import { runLocalCommand } from "./localFirstCommands";
import { switchOfResumeSend, type ResumeMark, DONE_SEND_REFUSAL, endedByDone, refusedAsDone, composerChannel, sameOptionalIds, insertEnqueuedPendingMessage, rearmTriggersOnWake, wakeHostedConversation, type WakeScheduler, putAheadOfMachineRows, heldAs, isAlreadyRepended, type PendingRowFields, refusesResume, endedRunResume, refusesTakenSwitchContinue, releaseQueuedRows, reviveConversationOnDelivery, triggerSendAdmission } from "./pendingMessageWrites";
import { answeredThreadStateFields, formatUserMessage, opensFrame, hasThreadState, HEARTBEAT_ALIVE_MS, isHostedAgentType, isReviveClientId, isMachineWake, wakeHideFields, SETTLE_VERDICT_STATUSES, formatSessionMessage, sendArrival, trustedAgentStatus, SESSION_MESSAGE_OPEN_TAG, type SendArrival, type SessionMessageIntent } from "@codecast/shared/contracts";
import { autoRecoveryEnabled, listOnlineDevices, releaseUnreachableWorkerPark } from "./ccAccountsShared";
import { resolveOwnerDeviceView } from "./lib/ownerDevice";
import {
  messagesCommandCoverageTarget,
} from "./messageViewContracts";
import {
  allocateFencedDeliveryMetadata,
  cancelFencedDeliveriesOnKill,
  endParked,
  isFencedPendingMessage,
  legacyConversationAcceptsDaemonWork,
} from "./executionBindings";
import { isRecoveryContinue, requestRemoteWake } from "./cloudWake";
import { clearPaneRefused } from "./lib/paneRefusal";
import { bringNestedThreadToInbox } from "./inboxFilters";
import { hostedInputWaits } from "./assistant/input";
import { isConversationSafetyBlocked } from "./conversationSafety";
import { workspaceHasFeature } from "./lib/teamFeatureGuard";
import { countersFor } from "./lib/orgCaps";
import { liveRolesByHandle } from "./lib/orgAccess";
import { cancelRows, claimView, isUnconfirmedRow, SEND_HISTORY_READ_LIMIT, sendRef, sendRowsInto, sendStatusRow, stampClaim, type ClaimUse, type SendCancelOutcome, type SendStatusRow } from "./lib/sendRows";
import { byQueueOrder, headOfEachQueue, isControlMessage, isWaitingInQueue, queueAtBefore } from "./lib/sessionQueue";
export { DONE_SEND_REFUSAL, headOfEachQueue, isControlMessage, refusedAsDone };
import { formatJointMessage, jointPartsOf } from "@codecast/shared/contracts/jointMessage";
import { jointTurnBody, pendingAuthors, publicTranscriptOf, SYSTEM_SENDER } from "./sendAttribution";
import { isBriefOf, withStartBrief } from "./lib/startBrief";
import { cancelPendingMessageForUser, humanSendEndsQuietTurn } from "./lib/cancelMessages";
import { closedOrchestratorOf } from "./lib/prioritySessionRow";
import { quotesWaiting, stampQuotesSent } from "./quoteDrafts";

export {
  MESSAGES_VIEW_CONTRACT_ID,
  messagesCommandCoverageTarget,
  messagesGrantKey,
  messagesViewKey,
} from "./messageViewContracts";

/** One authorization rule for runner, assigned/team collaborators, and grants. */
export async function canSendProductMessage(
  ctx: { db: any },
  userId: Id<"users">,
  conversation: any,
): Promise<boolean> {
  const access = await checkConversationAccess(ctx, userId, conversation);
  // A hosted conversation runs its owner's connectors and spends its owner's
  // wallet on every turn, so only its owner may give it input, whoever can
  // read it.
  if (isHostedAgentType(conversation.agent_type)) return access === "owner";
  if (access === "owner" || access === "team") return true;
  return access === "shared"
    && await hasGrantedSendAccess(ctx, conversation._id, userId);
}

/** Exact intent comparison before legacy client-id dedupe may be trusted. */
export function pendingMessageMatchesProductIntent(
  message: any,
  conversation: any,
  userId: Id<"users">,
  intent: {
    content: string;
    imageStorageIds?: Id<"_storage">[];
    clientId: string;
  },
): boolean {
  return String(message.conversation_id) === String(conversation._id)
    && String(message.from_user_id) === String(userId)
    && String(message.owner_user_id) === String(conversation.user_id)
    && message.content === intent.content
    && message.client_id === intent.clientId
    && message.image_storage_id === undefined
    && sameOptionalIds(message.image_storage_ids, intent.imageStorageIds)
    && message.from_conversation_id === undefined
    && message.origin === undefined
    && message.resend_of_delivery_id === undefined;
}

export async function getAuthenticatedUserId(
  ctx: { db: any },
  apiToken?: string
): Promise<Id<"users"> | null> {
  return (await getAuthenticatedActor(ctx, apiToken))?.userId ?? null;
}

/** Who is calling, and through which API token when it is not a signed-in
 *  app window (the CLI, a script): what an audit row names as the actor. */
export async function getAuthenticatedActor(
  ctx: { db: any },
  apiToken?: string
): Promise<{ userId: Id<"users">; tokenId?: Id<"api_tokens"> } | null> {
  const sessionUserId = await getAuthUserId(ctx as any);
  if (sessionUserId) {
    return { userId: sessionUserId };
  }

  if (apiToken) {
    const result = await verifyApiToken(ctx, apiToken);
    if (result) {
      return { userId: result.userId as Id<"users">, tokenId: result.tokenId as Id<"api_tokens"> };
    }
  }

  return null;
}

type PendingStatus = "pending" | "injected" | "delivered" | "failed" | "undeliverable" | "cancelled" | "held";
const TERMINAL_STATUSES = new Set<PendingStatus>(["delivered", "cancelled"]);
const UNDELIVERED_STATUSES = ["pending", "injected", "failed", "undeliverable", "held"] as const;

export function isTerminalPendingStatus(status: string): boolean {
  return TERMINAL_STATUSES.has(status as PendingStatus);
}

// Enough for the bottom of a 220-column pane (the dialog and the composer
// under it); the rest is scrollback nobody needs to decide.
const HOLD_SCREEN_MAX_CHARS = 6000;

async function rependPendingMessage(
  ctx: { db: any },
  message: { _id: Id<"pending_messages">; conversation_id: Id<"conversations">; status: string; retry_count: number } & PendingRowFields,
  retryCount: number,
  hold?: { reason: string; screen?: string },
  force?: boolean,
): Promise<boolean> {
  if (isFencedPendingMessage(message)) return false;
  if (isTerminalPendingStatus(message.status)) return false;
  const conversation = await ctx.db.get(message.conversation_id);
  if (conversation && isConversationSafetyBlocked(conversation)) return false;
  if (isAlreadyRepended(message, retryCount, hold, force)) return true;
  await ctx.db.patch(message._id, {
    status: "pending" as const,
    retry_count: retryCount,
    delivered_at: undefined,
    paste_verified_at: undefined,
    claimed_at: undefined,
    delivery_disposition_reason: hold?.reason,
    delivery_hold_screen: hold?.screen,
    ...(force ? { delivery_force: true } : {}),
  });
  return true;
}

export async function patchPendingMessageStatus(
  ctx: { db: any },
  message: { _id: Id<"pending_messages">; conversation_id: Id<"conversations">; status: string } & PendingRowFields,
  patch: { status: PendingStatus; delivered_at?: number; paste_verified_at?: number; expired_from?: string }
): Promise<boolean> {
  if (isFencedPendingMessage(message)) return false;
  if (isTerminalPendingStatus(message.status)) return false;
  // Leaving the unconfirmed state (a late echo, a cancel) drops the reason with it.
  const leavesUnconfirmed = isUnconfirmedRow(message) && patch.status !== "failed";
  // A repeated status report (the daemon's dedup pass re-marks "injected" on
  // every scan) changes nothing: same status, same delivered_at, and a paste
  // already stamped keeps its first stamp, which is when the ack grace began.
  if (
    !leavesUnconfirmed
    && message.status === patch.status
    && message.delivered_at === patch.delivered_at
    && (patch.paste_verified_at === undefined || message.paste_verified_at !== undefined)
  ) return true;
  await ctx.db.patch(message._id, leavesUnconfirmed ? { ...patch, delivery_disposition_reason: undefined } : patch);
  if (patch.status === "delivered") await clearPaneRefused(ctx, message.conversation_id);
  if (patch.status === "delivered" || patch.status === "cancelled") {
    await clearHasPendingIfQuiet(ctx, message.conversation_id);
  }
  return true;
}

// When a conversation changes runner (a cross-account move or device claim), every row still
// waiting to be delivered follows it. The denormalized owner_user_id otherwise keeps pointing at
// the previous runner, whose daemon no longer serves the conversation, while the new runner's
// daemon refuses the row as someone else's: the message strands as "pending" forever.
export async function rehomeUndeliveredMessages(
  ctx: { db: any },
  conversationId: Id<"conversations">,
  runnerId: Id<"users">,
): Promise<number> {
  let moved = 0;
  for (const status of ["pending", "held", "injected", "failed", "undeliverable"] as const) {
    const rows = await ctx.db
      .query("pending_messages")
      .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversationId).eq("status", status))
      .collect();
    for (const row of rows) {
      if (String(row.owner_user_id) === String(runnerId)) continue;
      await ctx.db.patch(row._id, { owner_user_id: runnerId });
      moved++;
    }
  }
  return moved;
}

/** A machine reserved for one job never adopts an unowned conversation: work reaches it only by name. */
async function reservedAdopter(ctx: { db: any }, userId: Id<"users">, deviceId: string): Promise<boolean> {
  const device = await ctx.db
    .query("devices")
    .withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", deviceId))
    .first();
  return !!device && isReservedDevice(device);
}

export async function claimPendingMessageForDaemon(
  ctx: { db: any },
  messageId: Id<"pending_messages">,
  userId: Id<"users">,
  deviceId: string,
  targetConversationId?: Id<"conversations">,
  use?: ClaimUse,
): Promise<any | null> {
  const message = await ctx.db.get(messageId);
  if (!message) return null;
  const conversation = await ctx.db.get(message.conversation_id);
  if (!conversation) return null;
  if (!canDaemonSeePendingMessage(claimView(message, use), conversation, userId, deviceId)) return null;
  if (await endedRunResume(ctx, message.client_id)) {
    if (message.status === "pending") await patchPendingMessageStatus(ctx, message, { status: "cancelled" });
    return null;
  }
  if (targetConversationId && targetConversationId !== message.conversation_id) {
    const target = await ctx.db.get(targetConversationId);
    if (!target || target.user_id !== userId || isConversationSafetyBlocked(target)) return null;
  }
  if (!conversation.owner_device_id) {
    if (await reservedAdopter(ctx, userId, deviceId)) return null;
    await ctx.db.patch(message.conversation_id, { owner_device_id: deviceId });
  }
  await stampClaim(ctx, message, use);
  return message;
}

async function daemonCanMutatePendingMessage(
  ctx: { db: any },
  message: { conversation_id: Id<"conversations">; from_user_id: Id<"users">; owner_user_id?: Id<"users"> },
  userId: Id<"users">,
  deviceId?: string
): Promise<boolean> {
  // The mutating daemon must own the TARGET conversation (it's the one delivering the message),
  // not be the sender — a teammate's send is delivered & status-updated by the owner's daemon.
  const conversation = await ctx.db.get(message.conversation_id);
  if (isFencedPendingMessage(message)) return false;
  if (!conversation || pendingMessageOwnerId(message, conversation) !== userId.toString()) return false;
  if (!legacyConversationAcceptsDaemonWork(conversation)) return false;
  if (!deviceId) return true;
  const owner = conversation.owner_device_id as string | undefined;
  if (owner && owner !== deviceId) return false;
  if (!owner) {
    if (await reservedAdopter(ctx, userId, deviceId)) return false;
    await ctx.db.patch(message.conversation_id, { owner_device_id: deviceId });
  }
  return true;
}

async function daemonCanMutateConversation(
  ctx: { db: any },
  conversationId: Id<"conversations">,
  userId: Id<"users">,
  deviceId?: string
): Promise<boolean> {
  const conversation = await ctx.db.get(conversationId);
  if (!conversation || conversation.user_id.toString() !== userId.toString()) return false;
  if (!legacyConversationAcceptsDaemonWork(conversation)) return false;
  if (!deviceId) return true;
  const owner = conversation.owner_device_id as string | undefined;
  if (owner && owner !== deviceId) return false;
  if (!owner) {
    if (await reservedAdopter(ctx, userId, deviceId)) return false;
    await ctx.db.patch(conversationId, { owner_device_id: deviceId });
  }
  return true;
}

// A pending message has two parties with rights over it: the SENDER (from_user_id — can cancel,
// retry, and read status of their own outgoing message) and the OWNER (whose daemon delivers it
// and writes its status). For a self-send they're the same user; for a team send they differ.
// Every non-delivery mutation funnels through this so a teammate's daemon and the original sender
// can both act, but no unrelated user can.
export async function senderOrOwnerCanAct(
  ctx: { db: any },
  message: { conversation_id: Id<"conversations">; from_user_id: Id<"users">; owner_user_id?: Id<"users"> },
  authUserId: Id<"users">
): Promise<boolean> {
  if (message.from_user_id.toString() === authUserId.toString()) return true;
  const conversation = await ctx.db.get(message.conversation_id);
  return !!conversation && pendingMessageOwnerId(message, conversation) === authUserId.toString();
}

export async function updatePendingMessageStatusForDaemon(
  ctx: { db: any },
  messageId: Id<"pending_messages">,
  userId: Id<"users">,
  deviceId: string,
  patch: { status: PendingStatus; delivered_at?: number; paste_verified_at?: number }
): Promise<{ updated: boolean; skipped?: boolean }> {
  const message = await ctx.db.get(messageId);
  if (!message) return { updated: false, skipped: true };
  if (isTerminalPendingStatus(message.status)) return { updated: false, skipped: true };
  if (isFencedPendingMessage(message)) return { updated: false, skipped: true };
  if (!(await daemonCanMutatePendingMessage(ctx, message, userId, deviceId))) {
    return { updated: false, skipped: true };
  }
  const updated = await patchPendingMessageStatus(ctx, message, patch);
  // DELIVERY wakes the conversation — but ONLY here, behind the daemon gate.
  // This must NOT live in patchPendingMessageStatus: the public
  // updateMessageStatus mutation calls that helper directly when device_id is
  // omitted, and its authorization (senderOrOwnerCanAct) passes on
  // message.from_user_id alone — no conversation ownership. A teammate who sent
  // into my session (or a replay of their client) could then post
  // status:"injected" and un-retire a session I killed, with nothing delivered.
  // "injected" is self-reported and reversible (the healer re-pends it), so it
  // is only evidence of a landing when the DAEMON that owns the session says so.
  if (updated && (patch.status === "injected" || patch.status === "delivered")) {
    await reviveConversationOnDelivery(ctx, message.conversation_id, message);
  }
  return { updated, skipped: !updated };
}

export async function bounceFromEndedSession(ctx: { db: any }, msg: any): Promise<void> {
  if (msg.from_conversation_id) {
    await notifyStuckSend(ctx, msg, "gone");
  } else {
    await patchPendingMessageStatus(ctx, msg, { status: "cancelled" as const });
  }
}

// Shared insert path for queueing a message to a conversation's daemon: dedups on
// client_id, inserts the pending row, and wakes the conversation (un-dismisses,
// flips completed→active). Both human sends (sendMessageToSession) and session→
// session sends (sendSessionMessage) funnel through here so the wake-up rules
// stay in one place.
export async function enqueuePendingMessage(
  // `scheduler` is required for a hosted conversation, whose turn engine is
  // woken from here; tests driving a daemon conversation may pass `{ db }`.
  ctx: { db: any; scheduler?: { runAfter: (delayMs: number, fn: any, args: any) => Promise<unknown> } },
  conversation: any,
  fromUserId: Id<"users">,
  fields: {
    content: string;
    parentRequest?: boolean;
    parentReport?: { worker: Id<"conversations">; request?: Id<"pending_messages">; done: boolean };
    image_storage_id?: Id<"_storage">;
    image_storage_ids?: Id<"_storage">[];
    client_id?: string;
    // The sender's own conversation, so the cron can notify the sending session if this message
    // can't be delivered. Only meaningful for cross-user (team) sends; omitted for self-sends.
    from_conversation_id?: Id<"conversations">;
    // The earlier role seat this was sent to, when `conversation` is the one
    // that took over from it (successorSeatOf).
    moved_from_conversation_id?: Id<"conversations">;
    // "scheduler" = machine-initiated (the daemon's task scheduler firing a
    // `cast trigger` injection). Every human send — web composer, cast send,
    // team send — leaves this unset.
    origin?: "scheduler";
    // A PERSON wrote this to the session: the web/mobile composer, the receipt
    // path, a doc review, a link collaborator's composer, `cast send` from a
    // plain terminal. Positive and caller-declared, so a path nobody marked
    // keeps today's behaviour. A session relaying to another session and a
    // trigger firing are not people, and neither are the machine notices
    // (account-switch "continue", undeliverable receipts, model/effort slash
    // commands) that leave `origin` unset.
    human?: boolean;
    pressed_at?: number;
    // Sent from a signed-in person's web or phone composer, never through an
    // API token (schema pending_messages.channel). Set only through
    // composerChannel, when the composer's own submit hands over its words;
    // every other producer leaves it unset, which reads as a program
    // (lib/messageProvenance.ts).
    channel?: "composer";
    // With channel: what the person typed in the box (composerChannel).
    typed_text?: string;
    // Codecast's own "continue" to a stopped session. Never a caller's word: true where
    // the server sends it, else the switch the server traced it to (pendingMessageWrites.ts).
    codecast_resume?: ResumeMark;
    // A note the session reads on its NEXT turn, never a turn of its own: the
    // row is parked as "held" (the daemon and the retry cron read "pending"
    // only) and nothing about the conversation moves, so a session whose
    // prompt cache is gone is not woken, resurfaced or resurrected to read one
    // sentence. The next ordinary message into the session releases it, and
    // it delivers first because it is older.
    defer?: boolean;
    // A note for the session's own record, never a turn of its own, on ANY
    // session: parked as "held" like `defer`. For a line the session itself
    // caused, such as a role's own escalation divider, so the role is not
    // woken to read what it just wrote.
    hold?: boolean;
    // Stop and send only (stopAndSendForUser): held until the turn it stops
    // has ended (schema pending_messages.queued). No other send waits.
    until_stopped?: boolean;
    // Work a session hands another out of sight: a flow run's brief to the
    // session it runs for (flows.md FL4). A hidden stash and a snooze survive
    // it, as they survive a trigger's wake; everything else wakes as for any send.
    quiet?: boolean;
    // The server's own "continue" to a stopped session (schema pending_messages.recovery).
    recovery?: boolean;
    // Why a hosted conversation wakes for this row, when the caller knows
    // better than the origin says (an answered approval). Ignored for every
    // other conversation.
    wake_cause?: WakeCause;
    // The API token the sender came through: named in the audit of an owners
    // change this message makes (an in-process child taken over). Not stored.
    actor_token_id?: Id<"api_tokens">;
  }
): Promise<Id<"pending_messages">> {
  // Every producer reaches this point, not only the ones that check
  // canSendProductMessage (session-to-session sends, role messages), so the
  // owner-only rule for hosted input is enforced here as well.
  if (isHostedAgentType(conversation.agent_type) && String(fromUserId) !== String(conversation.user_id)) {
    throw new Error("Only the owner can send to a hosted conversation");
  }
  // Machine frames (a routine firing, a run outcome) are built by server code
  // and bounded by their writers; what a person sends is bounded here. The
  // public sendMessageToSession refuses `origin` for a hosted target, so on
  // these conversations "scheduler" is a server-only signal.
  if (isHostedAgentType(conversation.agent_type) && fields.origin !== "scheduler" && fields.content.length > HOSTED_INPUT_MAX_CHARS) {
    throw new Error(`A message to the assistant can be at most ${HOSTED_INPUT_MAX_CHARS.toLocaleString("en-US")} characters`);
  }
  // The turn engine sends the model text only, so an image here would be
  // dropped without a word; refuse it so the composer can say so.
  if (isHostedAgentType(conversation.agent_type) && (fields.image_storage_id || fields.image_storage_ids?.length)) {
    throw new Error(HOSTED_IMAGE_REFUSAL);
  }
  // A Run on a `cast decide --run` card reaches the session only from the server, with the output (lib/commandRuns.ts).
  const runRefusal = await clientRunAnswerRefusal(ctx, fields.content, fields.client_id);
  if (runRefusal) throw new Error(runRefusal);
  if (fields.client_id) {
    const existing = await ctx.db.query("pending_messages")
      .withIndex("by_conversation_client_id", (q: any) => q.eq("conversation_id", conversation._id).eq("client_id", fields.client_id)).first();
    if (existing) return existing._id;
  }

  if (fields.human) await humanSendEndsQuietTurn(ctx, conversation, fields.pressed_at);

  // After Done, an owner's own words reopen the session. Another person's are
  // refused out loud, so they are never lost (a note that waits for the next
  // turn, and the server's own line on an approval, such as the Vault's, are not
  // their words). A delayed report, an
  // account recovery or a trigger is recorded as undelivered: it schedules no
  // turn and leaves the session where Done put it.
  const personal = fields.human === true && !isMachineWake(fields) && !fields.from_conversation_id;
  const staysDone = endedByDone(conversation) && (!personal || await refusedAsDone(ctx, fromUserId, conversation));
  if (staysDone && personal && !conversation.ended_at && fields.wake_cause !== "approval" && !fields.defer && !fields.hold) throw new Error(DONE_SEND_REFUSAL);
  if (conversation.ended_at || staysDone) {
    const messageId = await insertEnqueuedPendingMessage(ctx, {
      conversationId: conversation._id,
      fromUserId,
      ownerUserId: conversation.user_id,
      fromConversationId: fields.from_conversation_id,
      content: fields.content,
      clientId: fields.client_id,
      createdAt: Date.now(),
    });
    await bounceFromEndedSession(ctx, (await ctx.db.get(messageId))!);
    return messageId;
  }

  if (fields.origin === "scheduler" && !fields.client_id
    && !conversation.execution_protocol_state && !fields.image_storage_id && !fields.image_storage_ids?.length) {
    for (const status of ["pending", "injected", "failed", "undeliverable", "held"]) {
      const queued = await ctx.db.query("pending_messages")
        .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversation._id).eq("status", status))
        .collect();
      const existing = queued.find((row: any) => row.origin === "scheduler"
        && row.from_user_id === fromUserId && row.content === fields.content
        && !row.image_storage_id && !row.image_storage_ids?.length
        && !isFencedPendingMessage(row)
        // Nothing will deliver an unconfirmed row again, so a new firing is a new wake.
        && !isUnconfirmedRow(row)
        && (row.kill_generation ?? 0) === (conversation.pending_kill_generation ?? 0));
      if (existing) return existing._id;
    }
  }

  // Any message that will reach a session inside its parent's process takes
  // it over: delivering it resumes the child as its own process once the
  // parent's copy has stopped (lib/inProcessTakeover). A held note waits.
  if (!(fields.hold || (fields.defer && !conversation.standing_role_id))) {
    await takeOverInProcessChild(ctx, fromUserId, conversation, { person: fields.human === true, fromConversationId: fields.from_conversation_id, tokenId: fields.actor_token_id });
  }

  // A screen recording rides this send: from now on it is sent, and kept.
  await noteScreenRecordingSent(ctx, conversation._id, fromUserId, fields.content);

  // A closed orchestrator stays closed: only its owner writing in it brings it back. Whatever else is sent to it,
  // by any producer, waits as a held note that the owner's next message takes along.
  const byOwner = fields.human === true && String(fromUserId) === String(conversation.user_id);
  const toClosedOrchestrator = !byOwner && !!(await closedOrchestratorOf(ctx, conversation));

  if (fields.until_stopped && !conversation.register_only) {
    return await insertEnqueuedPendingMessage(ctx, {
      conversationId: conversation._id,
      fromUserId,
      ownerUserId: conversation.user_id,
      content: fields.content,
      clientId: fields.client_id,
      human: fields.human,
      channel: fields.channel,
      typedText: fields.typed_text,
      createdAt: Date.now(),
      queued: true,
    });
  }

  // A run's own log has no agent: a turn there would only start a fresh one
  // that asks what it is for (jx73gnf, 2026-10-23). Whatever is sent stays on
  // its record and wakes nothing. The run's gates are answered by their own
  // mutation (respondToGate), never through here.
  if (fields.hold || (fields.defer && !conversation.standing_role_id) || isWorkflowRunLog(conversation) || toClosedOrchestrator) {
    return await insertEnqueuedPendingMessage(ctx, {
      conversationId: conversation._id,
      fromUserId,
      ownerUserId: conversation.user_id,
      content: fields.content,
      clientId: fields.client_id,
      human: fields.human,
      channel: fields.channel,
      typedText: fields.typed_text,
      createdAt: Date.now(),
      held: true,
    });
  }

  // Sending into a thread you were HANDED is the acknowledgment — retire the
  // sender's unacked "assigned to you" ping so it can't outlive their reply.
  // Machine-initiated injections (the trigger scheduler) don't count: nobody
  // saw anything.
  if (fields.origin !== "scheduler") {
    await ackAssignmentOnEngage(ctx, conversation._id, fromUserId);
  }

  // The triggers its stop took come back with it, and it reads which ones before this message.
  const note = await rearmTriggersOnWake(ctx, conversation, { ...fields, from_user_id: fromUserId }, {
    allocate: (clientId) => allocateFencedDeliveryMetadata(ctx, conversation, clientId), at: Date.now(), held: true,
  });

  // This is the sole insertion choke point for every producer. Legacy rows are
  // unchanged. Fenced rows require a caller-stable client_id, receive their
  // server sequence/epoch here, and use that same id as delivery_id end-to-end.
  const fenced = await allocateFencedDeliveryMetadata(ctx, conversation, fields.client_id);

  const messageId = await insertEnqueuedPendingMessage(ctx, {
    conversationId: conversation._id,
    fromUserId,
    // The daemon polls by owner; for a self-send this is the sender, for a team send the teammate.
    ownerUserId: conversation.user_id,
    fromConversationId: fields.from_conversation_id,
    movedFromConversationId: fields.moved_from_conversation_id,
    content: fields.content,
    imageStorageId: fields.image_storage_id,
    imageStorageIds: fields.image_storage_ids,
    clientId: fields.client_id,
    origin: fields.origin,
    human: fields.human,
    channel: fields.channel,
    typedText: fields.typed_text,
    codecastResume: fields.codecast_resume,
    createdAt: Date.now(),
    quiet: fields.quiet,
    recovery: fields.recovery,
    delivery: fenced ?? undefined,
  });
  if (fields.human === true) await putAheadOfMachineRows(ctx, conversation._id, messageId, note);

  // Deferred notes ride this turn (see `defer`). Rows queued for the end of
  // the turn wait for it (releaseQueuedForUser), whoever sends meanwhile. A
  // continue parked on a records machine is answered by this message: the
  // session goes on with it.
  const deferred: any[] = await ctx.db.query("pending_messages")
    .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversation._id).eq("status", "held")).collect();
  for (const row of deferred) {
    if (row.queued) continue;
    if (isRecoveryContinue(row)) await endParked(ctx, row);
    else await ctx.db.patch(row._id, { status: "pending" });
  }

  // Work for a cloud host that is asleep: ask a local daemon to boot it.
  if (!isConversationSafetyBlocked(conversation)) await requestRemoteWake(ctx, conversation, isRecoveryContinue(fields));

  // A hosted conversation has no daemon to poll for this row: wake its turn
  // engine, which consumes the pending rows itself. A turn already running
  // picks the row up before it stops (assistant/entry.ts wake).
  await wakeHostedConversation(ctx, conversation,
    fields.wake_cause ?? (fields.origin === "scheduler" ? "routine" : "message"));

  // Wake-up rules (wakeHideFields, shared with the risk-resend twin in
  // executionBindings). A send someone made resurfaces the session: dismissed,
  // stashed and killed flags all clear ("I messaged it, show it to me"), and a
  // killed one is resurrected for delivery. A machine wake (isMachineWake: a
  // trigger firing, a quiet send, another session's message, an account
  // switch's continue) is the exception for two hides: a stash the user marked
  // HIDDEN (`cast stash --hide`) survives it, and a closed session becomes a
  // hidden stash that the agent's own pin brings back (performSetThreadState).
  // A plain stash and a dismissal that is no close still clear.
  // The pinned thread state (`cast state`) is the agent's declaration of who
  // acts next. A message from a person IS that person acting, so the
  // declaration has been answered and comes down with the send: a "Complete"
  // or "Needs you" pin standing over a thread the human just wrote into
  // would be the stale claim the whole feature exists to avoid. The agent
  // declares again when it ends the turn. A station's report stays: its run
  // may not have read it yet. A session's relay and a trigger's wake leave the
  // pin standing — nobody answered anything. The web store clears the same
  // four fields on its draft so the panel drops before this lands.
  const answersThreadState = fields.human === true && hasThreadState(conversation);
  const hideWake = isMachineWake(fields) || fields.human === false || !!fields.from_conversation_id;
  await ctx.db.patch(conversation._id, {
    updated_at: Date.now(),
    has_pending_messages: true,
    ...(conversation.status === "completed" ? { status: "active" } : {}),
    ...wakeHideFields(conversation, { machine: hideWake }),
    ...(fields.origin !== "scheduler" && !fields.quiet && conversation.inbox_snoozed_until ? { inbox_snoozed_until: undefined } : {}),
    ...(answersThreadState ? answeredThreadStateFields() : {}),
    // Only a new request from the parent renews automatic delivery. This
    // runs after client-id deduplication, so a retry cannot reopen work.
    ...(fields.parentRequest ? { worker_return: undefined, worker_request_id: messageId } : {}),
    ...(conversation.reported_to_parent_at ? { reported_to_parent_at: undefined } : {}),
  });
  // Only a newly inserted report can cover a settle. If the parent's next
  // request is still queued, this report belongs to the preceding assignment.
  const report = fields.parentReport;
  if (report) {
    const request = report.request && await ctx.db.get(report.request);
    if (!request || request.status === "injected" || request.status === "delivered") {
      await ctx.db.patch(report.worker, {
        reported_to_parent_at: Date.now(),
        ...(report.done ? { worker_return: "done" as const } : {}),
      });
    }
  }
  // "I messaged it, show it to me": a nested session through its parent, or
  // adopted on its own when that parent is never listed (a flow station).
  if (fields.human === true) await bringNestedThreadToInbox(ctx, conversation);
  // Each person's own Close of a team session follows the row's rule.
  if (hideWake) await hideViewerClosesOnWake(ctx, conversation);
  // A person writing in a team session (every send passes here): it comes back
  // for them the way the row's own stamps clear above, the rest of the team's
  // needs-input alerts clear, and the row says who answered.
  if (fields.human === true && await isTeamOwnedConversation(ctx, conversation._id, conversation)) {
    await clearViewerTriageOnSend(ctx, fromUserId, conversation._id);
    await recordTeamAnswer(ctx, conversation._id, fromUserId, await listSessionPartyIds(ctx, conversation._id), conversation.last_message_role === "assistant");
  }

  // A line into a standing session is one of the role's wakes today (the
  // number `cast brief` and org.health show against its cap).
  if (conversation.standing_role_id) {
    const role = await ctx.db.get(conversation.standing_role_id);
    if (role) {
      const counters = countersFor(role, Date.now());
      await ctx.db.patch(role._id, { counters: { ...counters, wakes: counters.wakes + 1 } });
    }
  }

  return messageId;
}

// A role and the standing session that hears for it, or null when the role
// cannot be reached: retired, no live session, a session on the machine of
// someone who left its team, or its workspace has the org feature off (nothing
// shows the role, so nothing runs under its name).
export async function reachableRole(ctx: any, roleId: Id<"org_roles">, runnerChecks?: Map<string, boolean>): Promise<{ role: any; standing: any } | null> {
  const role = await ctx.db.get(roleId);
  if (!role || role.status === "retired" || !role.anchor_id) return null;
  if (!(await workspaceHasFeature(ctx, { team_id: role.team_id, user_id: role.scope_user_id }, "org"))) return null;
  const anchor = await ctx.db.get(role.anchor_id);
  const standing = anchor?.conversation_id && anchor.status !== "decommissioned" ? await ctx.db.get(anchor.conversation_id) : null;
  if (!standing) return null;
  // Batch assignment never moves seats or changes membership. Reuse only the
  // membership decision, rereading the standing session after each enqueue.
  const key = `${role.team_id ?? ""}|${standing.user_id}`;
  const allowed = runnerChecks?.get(key) ?? await seatRunnerStands(ctx, role, standing.user_id);
  runnerChecks?.set(key, allowed);
  if (!allowed) return null;
  return { role, standing };
}

// A line into a role's standing session (docs/architecture/org-staffing.md
// S25): a role hears about its world the way any session does, as a plain
// message. Null when the role cannot be reached (reachableRole). The sender
// defaults to the session's host. A bare line always goes out in the envelope
// `cast send` uses, from the session that caused it or else from codecast:
// bare, the thread would paint it as the host's own typed words.
export async function tellRole(
  ctx: any,
  roleId: Id<"org_roles">,
  fields: { content: string; client_id?: string; from_user_id?: Id<"users">; from_conversation_id?: Id<"conversations">; human?: boolean },
  runnerChecks?: Map<string, boolean>,
): Promise<Id<"pending_messages"> | null> {
  const conversation = (await reachableRole(ctx, roleId, runnerChecks))?.standing;
  if (!conversation) return null;
  const { from_user_id, ...rest } = fields;
  if (!opensFrame(fields.content)) {
    const from = fields.from_conversation_id ? await ctx.db.get(fields.from_conversation_id) : null;
    rest.content = from
      ? formatSessionMessage(await distinctShortRef(ctx, from), fields.content)
      : formatSessionMessage("unknown", fields.content, { name: SYSTEM_SENDER });
  }
  return await enqueuePendingMessage(ctx, conversation, from_user_id ?? conversation.user_id, rest);
}

export const sendMessageToSession = mutation({
  args: {
    conversation_id: v.id("conversations"),
    content: v.string(),
    image_storage_id: v.optional(v.id("_storage")),
    image_storage_ids: v.optional(v.array(v.id("_storage"))),
    client_id: v.optional(v.string()),
    // See enqueuePendingMessage: only the daemon's task scheduler passes
    // "scheduler". Self-declared, but the only effect is LESS resurfacing
    // (a hidden stash survives), so a spoofed value can't grab attention.
    origin: v.optional(v.literal("scheduler")),
    trigger_claim: v.optional(v.object({ task_id: v.id("agent_tasks"), generation: v.number(), daemon_id: v.string() })),
    // A person wrote this (see enqueuePendingMessage.human). The daemon's own
    // calls (account-switch revives, scheduler injections) leave it unset.
    human: v.optional(v.boolean()),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<Id<"pending_messages"> | null> => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication failed: invalid token or session");
    }

    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      throw new Error("Conversation not found");
    }

    if (conversation.user_id.toString() !== authUserId.toString()) {
      throw new Error("Unauthorized: can only send messages to your own conversations");
    }
    // On a hosted conversation `origin` lifts the input cap and wakes a turn
    // as a routine, so only server code may set it there (routine firings and
    // run outcomes call enqueuePendingMessage directly).
    if (args.origin && isHostedAgentType(conversation.agent_type)) {
      throw new Error("Only the server sends machine input to a hosted conversation");
    }
    // A daemon's crash revive is an automatic continue like the server's own,
    // held to the recovery mode the person chose. Checked here so every daemon
    // version obeys it.
    if (isReviveClientId(args.client_id)) {
      const { primary } = await listOnlineDevices(ctx, authUserId, Date.now());
      if (!autoRecoveryEnabled(primary)) return null;
    }
    // A machine sends a switch's continues when it has room, up to hours later. One for a session killed meanwhile
    // would reopen it, so it goes nowhere; the machine then drops it. A message someone sends still reopens it.
    // The same for a session held to its brief (lib/recordsHold.ts keepsToBrief).
    if (args.human !== true && (refusesResume(conversation, args.client_id) || await refusesTakenSwitchContinue(ctx, conversation, args.client_id))) return null;
    if (await endedRunResume(ctx, args.client_id)) return null;

    const firing = await triggerSendAdmission(ctx, conversation._id, args);
    if (firing.answer !== undefined) return firing.answer;

    const messageId = await enqueuePendingMessage(ctx, conversation, authUserId, {
      content: args.content,
      image_storage_id: args.image_storage_id,
      image_storage_ids: args.image_storage_ids,
      client_id: firing.clientId ?? args.client_id,
      origin: args.origin,
      human: args.human === true && args.origin !== "scheduler",
      codecast_resume: await switchOfResumeSend(ctx, authUserId, conversation._id, args),
    });
    if (firing.taskId) await ctx.db.patch(firing.taskId, { firing_message_id: messageId });
    return messageId;
  },
});

/**
 * Durable product send intent. Unlike the legacy mutation this is session-auth
 * only, desired exactly once by command/client id, and returns a payload-free
 * receipt whose coverage is later proven by the conversation message view.
 */
export const sendMessageV2 = mutation({
  args: {
    command_id: v.string(),
    conversation_id: v.id("conversations"),
    content: v.string(),
    image_storage_ids: v.optional(v.array(v.id("_storage"))),
    client_id: v.string(),
    // The composer quotes this message carries (quoteDrafts.ts): stamped sent
    // here, in the transaction that queues it.
    quote_client_ids: v.optional(v.array(v.string())),
    // The words the person typed, sent by the composer's own submit
    // (composerChannel). Left out of the command fingerprint, so a redrive
    // that lacks it still matches its receipt.
    typed: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    const imageStorageIds = args.image_storage_ids?.length
      ? args.image_storage_ids
      : undefined;
    const quoteClientIds = args.quote_client_ids?.length ? args.quote_client_ids : undefined;
    return runLocalCommand(ctx, {
      principalId: userId,
      commandId: args.command_id,
      commandName: "messages.send/v2",
      arguments: {
        conversationId: args.conversation_id,
        content: args.content,
        imageStorageIds,
        clientId: args.client_id,
        // Only when present, so a send without quotes keeps the fingerprint
        // every earlier receipt was written with.
        ...(quoteClientIds ? { quoteClientIds } : {}),
      },
    }, async () => {
      if (args.command_id !== args.client_id) {
        return {
          status: "rejected" as const,
          code: "INVALID_ARGUMENT",
          message: "command_id and client_id must be the same canonical id",
        };
      }

      const conversation = await ctx.db.get(args.conversation_id);
      if (!conversation) {
        return {
          status: "rejected" as const,
          code: "MISSING",
          message: "Conversation not found",
        };
      }
      if (!(await canSendProductMessage(ctx, userId, conversation))) {
        return {
          status: "rejected" as const,
          code: "FORBIDDEN",
          message: "Conversation send access was revoked",
        };
      }

      const existingRows = await ctx.db
        .query("pending_messages")
        .withIndex("by_conversation_client_id", (q) =>
          q.eq("conversation_id", conversation._id).eq("client_id", args.client_id))
        .collect();
      if (existingRows.length > 1) {
        return {
          status: "rejected" as const,
          code: "CLIENT_ID_INVARIANT",
          message: "Conversation contains duplicate rows for this client id",
        };
      }
      const existing = existingRows[0];
      // What the row stores. A redrive matches the row its first attempt
      // wrote, whichever form that took (rows queued before frame tags were
      // neutralized hold the content as sent).
      const content = await personSendContent(ctx, conversation, userId, args.content);
      if (existing && !pendingMessageMatchesProductIntent(
        existing,
        conversation,
        userId,
        {
          content: existing.content === args.content || isBriefOf(existing.content, content) ? existing.content : content,
          imageStorageIds,
          clientId: args.client_id,
        },
      )) {
        return {
          status: "rejected" as const,
          code: "CLIENT_ID_REUSED",
          message: "This client id is already bound to different message intent",
        };
      }

      // Coverage is proven by this same id on the authoritative transcript.
      // An old transcript row without our exact pending intent must therefore
      // block admission; otherwise a fresh command could appear covered before
      // its newly enqueued message was ever delivered.
      const existingTranscriptMessage = await ctx.db
        .query("messages")
        .withIndex("by_conversation_client_id", (q) =>
          q.eq("conversation_id", conversation._id).eq("client_id", args.client_id))
        .first();
      if (!existing && existingTranscriptMessage) {
        return {
          status: "rejected" as const,
          code: "CLIENT_ID_REUSED",
          message: "This client id is already present in the conversation transcript",
        };
      }

      let parked: Awaited<ReturnType<typeof parkForAttendingOwner>> = null;
      try {
        if (!existing) parked = await parkForAttendingOwner(ctx, conversation, userId, { content: args.content, clientId: args.client_id, images: imageStorageIds });
      } catch (error) {
        return { status: "rejected" as const, code: "OWNER_ATTENDING", message: error instanceof Error ? error.message : String(error) };
      }

      const waiting = await quotesWaiting(ctx, conversation._id, quoteClientIds);
      if (!existing && !parked) {
        // Session login only (requireUser).
        await enqueuePendingMessage(ctx, conversation, userId, {
          content: await withStartBrief(ctx, conversation, content, args.client_id),
          image_storage_ids: imageStorageIds,
          client_id: args.client_id, human: true,
          ...composerChannel(args.typed),
        });
      }
      const quotes = quoteClientIds
        ? await stampQuotesSent(ctx, userId, conversation._id, args.client_id, quoteClientIds, waiting)
        : undefined;
      return {
        status: "acknowledged" as const,
        coverageViews: [],
        coverageCommandIds: [messagesCommandCoverageTarget(conversation._id)],
        ...(quotes || parked ? { result: { ...(quotes ? { quotes } : {}), ...parked } } : {}),
      };
    });
  },
});

// The wire format for a session→session message lives with its parsers in
// the shared contract (machineMessages.formatSessionMessage); re-exported
// here for the callers that write it.
export { formatSessionMessage };

// A session may always answer one that wrote to it, whatever the writer's
// sharing says: the writer opened the channel, and an answer grants nothing
// beyond it. Without this, a session moved onto a teammate's machine (now run
// by their account) could not reply to the private session that briefed it
// (jx74yqy to jx75sbx, 2026-10-24). The recent rows suffice: a reply follows
// the message it answers. The channel lasts while the replier still stands on
// a team with the writer's runner: a member removed since keeps no way into
// a former teammate's agent.
const REPLY_WINDOW = 200;
async function wroteTo(ctx: { db: any }, writer: any, recipient: any): Promise<boolean> {
  const recent = await ctx.db
    .query("pending_messages")
    .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", recipient._id))
    .order("desc")
    .take(REPLY_WINDOW);
  return recent.some((row: any) => String(row.from_conversation_id ?? "") === String(writer._id));
}

const ledBy = (c: any, leadId: string): boolean =>
  [c?.parent_conversation_id, c?.spawned_by_conversation_id].some((id) => id && String(id) === leadId);

const REFUSED_RANK = 10;
const KILLED_PENALTY = 4;
const isKilled = (conversation: any): boolean => wakeCost({ ...conversation, ...wakeFieldsOf(conversation) }, Date.now()).killed;

// The session a send (and `cast send --status`) addresses: a role handle's
// standing session, else the ref, among sessions the caller may message or
// that wrote to the sender. A short id collides often, so a shared one
// resolves to the sender's lead, then its worker, then the caller's own
// sessions, then a teammate's; among either, one that wrote to the sender
// first. A killed session with no such tie to the sender (not its lead, its
// worker or one that wrote to it) comes after every live one, unless the send
// says `wake`: then it may be the one meant. Taking the newest sent 117
// workers' reports to a newer twin of their lead (2026-11-17) and a notice for
// the caller's own session to a teammate's (jx7fw61, 2026-11-30). When the
// first two rank equal nothing says which one the sender means, so `shared`
// lists them and no target is chosen: the newest took a message for the
// Release Captain (jx73fq8, 2026-12-24). A reply needs no rank: a sender whose
// short id is shared signs its header with a longer prefix (distinctShortRef).
async function resolveSendTarget(ctx: { db: any }, authUserId: Id<"users">, to: string, sender: any | null, wake?: boolean): Promise<{ target: any | null; role: boolean; shared?: string }> {
  const roleTarget = await standingSessionForHandle(ctx, authUserId, to);
  if (roleTarget) return { target: (await canSendProductMessage(ctx, authUserId, roleTarget)) ? roleTarget : null, role: true };
  const maySend = (conversation: any) => canSendProductMessage(ctx, authUserId, conversation);
  const accept = async (conversation: any) =>
    await maySend(conversation)
      || (!!sender && await wroteTo(ctx, conversation, sender) && await standsWithRunner(ctx, authUserId, conversation.user_id));
  const target = await findConversationByAnyRefWhere(ctx, to, accept, rank);
  if (!target) return { target, role: false };
  const equals: any[] = [];
  const others = await otherShortIdMatches(ctx, to, target);
  const best = others.length ? await rank(target) : REFUSED_RANK;
  // Every match refused: the send says why the first one is.
  if (best < REFUSED_RANK) for (const other of others) if (await accept(other) && await rank(other) === best) equals.push(other);
  if (!equals.length) return { target, role: false };
  const named = await nameTwins(ctx, to, [target, ...equals], async (c) =>
    [(await maySend(c)) && c.title, isKilled(c) && "killed"].filter(Boolean).join(", "));
  return { target: null, role: false, shared: `${to.trim()} names ${named.length} sessions you can message: ${named.join(", ")}. Use the longer id of the one you mean.` };

  async function rank(conversation: any): Promise<number> {
    // A session the send below would refuse (ended, or inside its parent's
    // process) ranks after every one it would take: when it shares a short
    // id with a live session, the live one is who the sender means.
    const refused = !!conversation.ended_at || (!!sender && runsInParentProcess(conversation) && conversation.parent_released_at == null);
    return (refused ? REFUSED_RANK : 0) + await sendRank(conversation);
  }

  async function sendRank(conversation: any): Promise<number> {
    if (sender && ledBy(sender, String(conversation._id))) return 0;
    if (sender && ledBy(conversation, String(sender._id))) return 1;
    const wrote = !!sender && await wroteTo(ctx, conversation, sender);
    return 2 + 2 * callerFirst(authUserId)(conversation) + (wrote ? 0 : 1) + (!wake && !wrote && isKilled(conversation) ? KILLED_PENALTY : 0);
  }
}

// Send a message from one of the user's sessions to another — your own OR a teammate's. The
// target must be a session you can already see (own it, or it's shared to a team you're in); the
// access rule is exactly the feed-visibility rule (checkConversationAccess). The text is injected
// into the target session as a normal user turn (via the existing pending_messages rail), wrapped
// so both the agent and the UI can attribute it to the sender.
// The send itself, factored out of the mutation so it can be driven in tests without the auth
// wrapper. Resolves the target (own-or-team), attributes the sender, queues the message, and
// reports whether the target currently has a live daemon.
//
// `direct` = a person typed this into the session from the dashboard (the web
// CollabComposer). There is no sender session to attribute, and it must not
// read as one: the agent attributes an unknown-session wrapper to a relay it
// cannot verify. The text is wrapped as <user-message from="Name"> instead,
// so the agent knows a human wrote it and who, and every surface renders it
// as that person's own words.
export async function performSessionSend(
  ctx: { db: any },
  authUserId: Id<"users">,
  // `target`: a session the caller already resolved and checked (a role's
  // standing session behind `cast role wake`); it skips the `to` lookup.
  // `name`: what a send from no session reads as (the daemon's checkout sweep); a session or another person names itself.
  // `token_id`: the API token the sender came through, for the audit of a send that claims the session.
  // `exact`: to the session it names, even when that is an earlier seat of a role (successorSeatOf).
  args: { to: string; from?: string; name?: string; body: string; client_id?: string; raw?: boolean; direct?: boolean; exact?: boolean; wake?: boolean; quiet?: boolean; intent?: SessionMessageIntent; image_storage_ids?: Id<"_storage">[]; target?: any; token_id?: Id<"api_tokens">; typed?: string; automated?: boolean }
): Promise<{
  // null when the send waits as a suggestion for the owner (suggestion_id).
  message_id: Id<"pending_messages"> | null;
  suggestion_id?: Id<"guest_suggestions">;
  to_short_id: string;
  // The id it was sent to, when that is an earlier seat of a role and
  // to_short_id is the role's current one (successorSeatOf).
  sent_to_short_id?: string;
  from_short_id: string;
  cross_user: boolean;
  target_live: boolean;
  arrives: SendArrival;
  auto_owned: boolean;
}> {
  const body = args.body ?? "";
  if (!body.trim()) throw new Error("Message body is empty");
  // An intent rides the session-message wrapper; a raw or direct send has none.
  if (args.intent && args.intent !== "request" && (args.raw || args.direct)) {
    throw new Error("--done and --fyi mark a message from a session; they do not apply to --raw or direct sends");
  }

  // `--raw` exists so a live session can receive `/model opus` as its own
  // user's slash command. A report body sent `--raw` is injected without
  // <session-message> tags and the receiving thread paints it as something
  // the human typed. Refuse that; the sender should drop --raw (or pass
  // --wake) so the wrapper stays on.
  if (args.raw && !/^\/[a-zA-Z]/.test(body.trim())) {
    throw new Error("--raw is only for slash commands (/model, /effort). Drop --raw so the message is attributed to the sending session.");
  }

  // Own-or-team: you can message any session the feed would let you see. A merely share-linked
  // session is read-only by default — injecting a turn is a stronger right than reading — UNLESS
  // its owner has granted this user explicit send access for it (collab_grants), the one approved
  // path for a link recipient to run commands in someone else's session.
  // `cast send @handle` addresses a role's standing session (org-roles-standing.md
  // T3): the handle resolves in the caller's boundaries, then the row below
  // is the session; the same access rule applies to it.
  // The sender resolves among the caller's own sessions only, so a session
  // can speak only as one its caller runs.
  const fromRef = args.from?.trim();
  const ownSender = fromRef ? await findConversationByAnyRef(ctx, fromRef, authUserId) : null;
  // A role's standing session (named by handle, or resolved by `cast role wake`)
  // is never held as killed or idle below.
  const { target: named, role: namedRole, shared } = args.target ? { target: args.target, role: true, shared: undefined } : await resolveSendTarget(ctx, authUserId, args.to, ownSender, args.wake);
  if (shared) throw new Error(`Not sent. ${shared}`);
  // An agent's send to a role's earlier seat goes to its current one. Access
  // was decided on the session it named; the seat itself may still write to
  // its predecessor. A run watches the session it briefs, so its brief must
  // land there (`exact`), whether it speaks as its own log or as the ordinary
  // session that started it.
  const successor = named && ownSender && !args.target && !args.direct && !args.raw && !args.exact && !isWorkflowRunLog(ownSender)
    ? await successorSeatOf(ctx, named, ownSender) : null;
  // A send grant (collab.ts) is its owner's yes for the one session, never for whoever holds the role next.
  const grantOnly = !!successor && (await checkConversationAccess(ctx, authUserId, named)) === "shared" && await hasGrantedSendAccess(ctx, named._id, authUserId);
  const forwarded = !!successor && !grantOnly && String(successor._id) !== String(ownSender._id) && !(await briefedByRun(ctx, ownSender, named));
  const target = forwarded ? successor : named;
  const roleTarget = namedRole || forwarded;
  const sentTo = forwarded ? await distinctShortRef(ctx, named) : undefined;
  if (!target) {
    throw new Error(`No session found for "${args.to}" (you can only message your own sessions, sessions shared with your team, sessions whose owner granted you send access, or a session that messaged yours)`);
  }
  if (target.ended_at) {
    throw new Error(`Session ${await distinctShortRef(ctx, target)} has ended; the message was not sent`);
  }
  // A team role's standing session on the machine of someone who left the team hears nothing from it.
  if (target.standing_role_id && String(target.user_id) !== String(authUserId)) {
    const seat = await ctx.db.get(target.standing_role_id);
    if (seat && !(await seatRunnerStands(ctx, seat, target.user_id))) throw new Error(`Not sent. ${SEAT_RUNNER_LEFT}`);
  }
  // Only the parent's own tools reach a session inside its process; a line
  // from another session would land in the parent's pane, or start a second
  // copy of it. A person's message takes it over instead (lib/inProcessTakeover).
  // Once released, the daemon holds any line until that copy stops, so the
  // `cast send` the parent's notice names goes through.
  if (fromRef && !args.direct && runsInParentProcess(target) && target.parent_released_at == null) {
    const parent = target.parent_conversation_id ? await ctx.db.get(target.parent_conversation_id) : null;
    const parentShort = parent ? await distinctShortRef(ctx, parent) : "its parent";
    throw new Error(`${await distinctShortRef(ctx, target)} runs inside ${parentShort}'s process; message its parent instead.`);
  }

  const isCrossUser = target.user_id.toString() !== authUserId.toString();
  const senderUser = isCrossUser || args.direct ? await ctx.db.get(authUserId) : null;

  // A person typing into a teammate's session from the dashboard while one of
  // its owners is in it: the words wait as a suggestion that owner sends,
  // edits or dismisses (teamSuggestions.ts). Unattended sessions take them
  // straight in, below.
  if (args.direct && !args.target && !args.raw && !args.image_storage_ids?.length && senderUser && !senderUser.is_bot) {
    const steeringOwner = await steeringOwnerFor(ctx, target, authUserId, Date.now());
    if (steeringOwner) {
      const suggestionId = await suggestFromTeammate(ctx, target, senderUser, steeringOwner, body);
      return {
        message_id: null,
        suggestion_id: suggestionId,
        to_short_id: await distinctShortRef(ctx, target),
        from_short_id: "unknown",
        cross_user: isCrossUser,
        target_live: true,
        arrives: "with_owner" as SendArrival,
        auto_owned: false,
      };
    }
  }

  // A raw send is the text as typed — the rail the web's model/effort picker
  // rides for `/model <alias>` — so it reads to the agent as its own user's
  // input. Own sessions only: unwrapped text in a teammate's session would be
  // indistinguishable from something they typed.
  if (args.raw && isCrossUser) {
    throw new Error("--raw sends only into your own sessions (a teammate's session always gets the attributed wrapper)");
  }

  // A message never claims a session a person started. The runner (user_id),
  // or the original author if the session later moved machines, already owns
  // the outcome; putting the sender on the owner set would move the thread
  // into their inbox. Auto-claim remains only for bot-run threads with an
  // empty owner set — a shared-machine session no human has taken yet.
  // Reassignment of a person's session stays explicit (cast own / the owners
  // menu). Bot senders never own: nobody reads their inbox, and a bot
  // claiming a bot-run thread would block the first human engager.
  //
  // "Unowned" means the canonical owner SET is empty. The owner_user_id cache
  // is ALSO checked as a safety net: a legacy row written before the
  // session_owners backfill has a cached owner but no join row, and must never
  // be auto-claimed out from under them. Claiming writes through both.
  let autoOwned = false;
  // A role's own session is owned by whom the role reports to, and has no
  // owner when it reports to a role (sessionOwners.stampSeatOwners): writing to
  // it never claims it.
  if (isCrossUser && !senderUser?.is_bot && !target.standing_role_id) {
    const existingOwners = await listSessionOwnerIds(ctx, target._id);
    if (
      existingOwners.length === 0 &&
      // A team session belongs to the whole team: writing in it never claims it.
      !(await isTeamOwnedConversation(ctx, target._id, target)) &&
      !target.owner_user_id &&
      !(await conversationHasHumanStarter(ctx, target))
    ) {
      // The sender now owns it: an owners change, audited as one.
      const actor = { user_id: authUserId, ...(ownSender ? { conversation_id: ownSender._id } : {}), ...(args.token_id ? { token_id: args.token_id } : {}) };
      await withOwnersAudit(ctx, target, actor, "send", async () => {
        await addSessionOwnerRow(ctx, target._id, authUserId, authUserId);
        await syncPrimaryOwnerCache(ctx, target._id);
      });
      autoOwned = true;
    }
  }

  // Resolve the sender to its short_id for attribution. The CLI passes whatever
  // detectCurrentSessionId found (a Claude session_id) or an explicit --from ref;
  // an unresolvable/missing sender still delivers, just without a clickable pill.
  let fromShortId = "unknown";
  let fromConversationId: Id<"conversations"> | undefined;
  let senderConversation: any = null;
  if (fromRef) {
    const sender = ownSender;
    senderConversation = sender;
    if (sender) {
      fromShortId = await distinctShortRef(ctx, sender);
      fromConversationId = sender._id;
    } else {
      // A sender that names itself but resolves to nothing is an agent whose
      // identity is wrong (a Codex thread id, a session that never synced) or
      // a session the caller does not run. Never deliver that as "unknown",
      // and never under the id it claims: the frame would name a session the
      // caller cannot speak for, and replies would go there. Every id the CLI
      // detects is a harness uuid, and a short id exists only once its
      // session synced, so nothing honest lands here. Only a send with NO
      // sender at all (browser, system relays, `direct`) is unattributed.
      throw new Error(`Sender session "${fromRef}" not found — pass --from <your session short id>`);
    }
  }

  // Only an owner's own words reopen a session that is done: not another
  // session's, a slash command, or a program's (an API token and no session).
  if (endedByDone(target) && (fromRef || args.automated || args.raw || args.token_id || await refusedAsDone(ctx, authUserId, target))) {
    throw new Error(DONE_SEND_REFUSAL);
  }

  // A killed session is not restarted by another session's send unless the
  // sender started it: someone retired it, and the send says so and stops
  // unless the sender passes --wake. A merely idle session always takes the
  // message: refusing sends to sessions idle past their prompt cache parked
  // 33 messages in files on one machine and left their work waiting
  // (jx7eahf, 2026-11-12). Only callers that ask for the check get it
  // (wake: false); older CLIs and relays send as before.
  if (args.wake === false && senderConversation && !args.raw && !args.direct && !roleTarget) {
    const cost = wakeCost({ ...target, ...wakeFieldsOf(target) }, Date.now());
    const spawnedIt = target.spawned_by_conversation_id != null && String(target.spawned_by_conversation_id) === String(senderConversation._id);
    if (cost.killed && !spawnedIt && !(await leads(ctx, senderConversation, target))) {
      throw new Error(killedSendMessage(await distinctShortRef(ctx, target), cost));
    }
  }

  // A closed priority orchestrator is its owner's to bring back, --wake or not (enqueuePendingMessage would only hold this).
  if (!args.raw && (senderConversation || isCrossUser)) {
    const closedFor = await closedOrchestratorOf(ctx, target);
    if (closedFor) throw new Error(`Not sent. ${await distinctShortRef(ctx, target)} ran ${closedFor.short_id} and is closed; only its owner writing in it brings it back. To leave word for it: cast priorities tell ${closedFor.short_id} "<text>"`);
  }

  // Display name for the sender: the direct wrapper always carries it, and a
  // session wrapper carries it when `from` has no clickable session (the common
  // case for a link collaborator). A self-send from a session is already
  // attributed by its own session pill. A send from no session into the caller's
  // own (the daemon's checkout sweep) may name its source; across users the
  // person's own name stands, so a caller cannot speak as someone else.
  const senderName = publicPersonName(senderUser) ?? undefined;
  const fromName = args.automated && !fromRef
    ? (isCrossUser && senderName ? `Automation via ${senderName}` : "Automation")
    : isCrossUser ? senderName : !fromRef ? args.name?.trim() || undefined : undefined;
  // Scripts can run outside a session too. Raw sends carry picker commands.
  const human = !fromRef && !args.raw && !args.automated;

  const messageId = await enqueuePendingMessage(ctx, target, authUserId, {
    parentReport: senderConversation && !args.raw && !args.direct && await leads(ctx, target, senderConversation, true)
      ? { worker: senderConversation._id, request: senderConversation.worker_request_id, done: args.intent === "done" }
      : undefined,
    parentRequest: !!senderConversation && !args.raw && !args.direct && (args.intent ?? "request") === "request" &&
      target.is_subagent === true && await leads(ctx, senderConversation, target),
    content: args.raw
      ? body
      : args.direct
      ? ((await jointTurnBody(ctx, target._id, senderUser, body)) ?? formatUserMessage(senderName ?? "a teammate", body))
      : formatSessionMessage(fromShortId, sentTo ? `${body}\n\n${sentToEarlierSeat(sentTo)}` : body, { name: fromName, intent: args.intent }),
    image_storage_ids: args.image_storage_ids?.length ? args.image_storage_ids : undefined,
    client_id: args.client_id,
    // The failure-feedback channel: the stuck-message cron tells this session when the send sits
    // undelivered (planStuckSendNotify decides which waits are worth saying).
    from_conversation_id: fromConversationId,
    moved_from_conversation_id: forwarded ? named._id : undefined,
    actor_token_id: args.token_id,
    human,
    ...(args.direct && human && !args.token_id ? composerChannel(args.typed) : {}),
    // Only a session hands work over out of sight; a person's send always shows the session.
    quiet: !!args.quiet && !!senderConversation && !args.raw && !args.direct,
  });
  // Immediate liveness signal so the CLI can warn "the session looks offline" right away,
  // rather than the sender only finding out via the cron's delayed notice. The
  // daemon that owns the session delivers it, and an idle session's own
  // heartbeat goes quiet while that daemon is still online and resumes it.
  // `arrives` says when it lands; `target_live` stays for CLIs that predate it.
  const now = Date.now();
  const { arrives, live: targetLive } = await arrivalFor(ctx, target, now);

  return {
    message_id: messageId,
    to_short_id: await distinctShortRef(ctx, target),
    ...(sentTo ? { sent_to_short_id: sentTo } : {}),
    from_short_id: fromShortId,
    cross_user: isCrossUser,
    target_live: targetLive,
    arrives,
    auto_owned: autoOwned,
  };
}

export function killedSendMessage(shortId: string, cost: ReturnType<typeof wakeCost>): string {
  // The share says how heavy that context is without the reader having to know
  // which model the session runs: 480k means one thing on a 200k model and
  // another on a million.
  const share = formatShare(cost.contextShare);
  const size = cost.contextTokens
    ? ` (about ${formatTokens(cost.contextTokens)} tokens${share ? `, ${share} of its context window` : ""})`
    : "";
  return `Not sent. ${shortId} was killed. Sending would restart it and load its whole context${size} before it reads your message. If it owns work this message changes, send again with --wake. To ask what it did, read it instead: cast read ${shortId}, cast diff ${shortId}.`;
}

// "@handle" → the standing session of the live role with that handle in the
// caller's personal space or any of their teams; null for any other ref.
async function standingSessionForHandle(ctx: { db: any }, userId: Id<"users">, ref: string): Promise<any | null> {
  if (!ref.startsWith("@")) return null;
  const handle = ref.slice(1).trim().toLowerCase();
  if (!handle) return null;
  const candidates: any[] = await liveRolesByHandle(ctx, { scope_user_id: userId }, handle);
  const memberships = await ctx.db.query("team_memberships").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  for (const m of memberships) candidates.push(...await liveRolesByHandle(ctx, { team_id: m.team_id }, handle));
  const role = candidates.find((r) => r.anchor_id);
  if (!role) return null;
  const anchor = await ctx.db.get(role.anchor_id);
  return anchor?.conversation_id ? await ctx.db.get(anchor.conversation_id) : null;
}

export const sendSessionMessage = mutation({
  args: {
    to: v.string(),
    from: v.optional(v.string()),
    // What a send from no session reads as (performSessionSend).
    name: v.optional(v.string()),
    body: v.string(),
    client_id: v.optional(v.string()),
    api_token: v.optional(v.string()),
    raw: v.optional(v.boolean()),
    direct: v.optional(v.boolean()), typed: v.optional(v.string()), // typed: a direct send's own words, from a signed-in composer (composerChannel)
    // false = hold the send when the target is killed or idle past the prompt
    // cache lifetime (the CLI's default); true or absent = deliver regardless.
    wake: v.optional(v.boolean()),
    // Accepted and ignored: composers opened before every send went in at
    // once still pass it. Delete with dispatch.queueMessage (ct-121696).
    queue: v.optional(v.boolean()),
    // A session's send that leaves a hidden stash hidden, as a trigger's wake
    // does (enqueuePendingMessage.quiet). Ignored without a sender session.
    quiet: v.optional(v.boolean()),
    // A flow run's send, for the very session it names (performSessionSend).
    exact: v.optional(v.boolean()),
    // What the sender wants back (formatSessionMessage): request is the default.
    intent: v.optional(v.union(v.literal("request"), v.literal("inform"), v.literal("done"))),
  },
  handler: async (ctx, args) => {
    const actor = await getAuthenticatedActor(ctx, args.api_token);
    if (!actor) {
      throw new Error("Authentication failed: invalid token or session");
    }
    return await performSessionSend(ctx, actor.userId, { ...args, token_id: actor.tokenId });
  },
});

// `cast send --status <session>`: this session's recent sends into that one,
// newest first. Both stamps are the server's: `typed_in_at` when the daemon saw
// its paste accepted in the composer, `delivered_at` when the row was
// confirmed delivered (the transcript echo, or the daemon's own delivery ack).
// The target resolves under the same rule a send does, so a sender that could
// no longer message it cannot read its delivery state either.
export const SEND_STATUS_LIMIT = 10;
async function sendPair(ctx: { db: any }, authUserId: Id<"users">, args: { to: string; from: string }) {
  const sender = await findConversationByAnyRef(ctx, args.from, authUserId);
  if (!sender) throw new Error(`Sender session "${args.from}" not found; pass --from <your session short id>`);
  const { target, shared } = await resolveSendTarget(ctx, authUserId, args.to, sender);
  if (shared) throw new Error(shared);
  if (!target) throw new Error(`No session found for "${args.to}" that you can message`);
  return { sender, target };
}

export async function sendStatusFor(
  ctx: { db: any },
  authUserId: Id<"users">,
  args: { to: string; from: string },
): Promise<{ to_short_id: string; sends: SendStatusRow[] }> {
  const { sender, target } = await sendPair(ctx, authUserId, args);
  const rows = (await sendRowsInto(ctx, sender._id, target, SEND_STATUS_LIMIT)).slice(0, SEND_STATUS_LIMIT);
  return { to_short_id: await distinctShortRef(ctx, target), sends: rows.map(sendStatusRow) };
}

// `cast send <session> --cancel [ref]`, this session's own sends only. One
// transaction with the daemon's claim; the row stays, as cancelled.
export async function cancelSendsFor(
  ctx: { db: any },
  authUserId: Id<"users">,
  args: { to: string; from: string; ref?: string },
): Promise<{ to_short_id: string; sends: Array<{ ref: string; preview: string; outcome: SendCancelOutcome }> }> {
  const { sender, target } = await sendPair(ctx, authUserId, args);
  const rows = await sendRowsInto(ctx, sender._id, target, SEND_HISTORY_READ_LIMIT);
  const picked = rows.filter((row) => (args.ref ? sendRef(row) === args.ref : !isTerminalPendingStatus(row.status)));
  if (args.ref && picked.length > 1) throw new Error(`${picked.length} sends from this session to "${args.to}" have ref ${args.ref}, so none was cancelled; cast send ${args.to} --cancel without a ref cancels every one still waiting`);
  if (args.ref && !picked.length) throw new Error(`No send from this session to "${args.to}" has ref ${args.ref}; cast send ${args.to} --status lists them`);
  return { to_short_id: await distinctShortRef(ctx, target), sends: await cancelRows(picked, (row) => cancelPendingMessageForUser(ctx, authUserId, row.conversation_id, { messageId: row._id })) };
}

export const cancelSends = mutation({
  args: { to: v.string(), from: v.string(), ref: v.optional(v.string()), api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) throw new Error("Authentication failed: invalid token or session");
    return await cancelSendsFor(ctx, authUserId, args);
  },
});

export const sendStatus = query({
  args: { to: v.string(), from: v.string(), api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) throw new Error("Authentication failed: invalid token or session");
    return await sendStatusFor(ctx, authUserId, args);
  },
});

export const updateMessageStatus = mutation({
  args: {
    message_id: v.id("pending_messages"),
    status: v.union(
      v.literal("pending"),
      v.literal("injected"),
      v.literal("delivered"),
      v.literal("failed"),
      v.literal("undeliverable")
    ),
    delivered_at: v.optional(v.number()),
    // The daemon saw its paste in the composer and the Enter accepted. Marks
    // that delivery happened (so the healer fails it as unconfirmed rather than
    // silently re-pasting, and a later echoed send can flag it bypassed); real
    // delivery is settled only by the transcript echo.
    paste_verified: v.optional(v.boolean()),
    api_token: v.optional(v.string()),
    device_id: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    noteWriteCause(ctx, "daemon:updateMessageStatus");
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication failed: invalid token or session");
    }

    const message = await ctx.db.get(args.message_id);
    if (!message) {
      throw new Error("Message not found");
    }

    if (!(await senderOrOwnerCanAct(ctx, message, authUserId))) {
      throw new Error("Unauthorized: can only update messages you sent or own");
    }
    // A hosted conversation's queue is settled by its turn engine
    // (markPendingDelivered) and the owner's retry and cancel paths. A local
    // agent holding the owner's token must not mark queued input delivered or
    // failed before the engine reads it.
    const conversation = await ctx.db.get(message.conversation_id);
    if (conversation && isHostedAgentType(conversation.agent_type)) {
      throw new Error("A hosted conversation's queued input is settled by its turn engine");
    }

    const patch = {
      status: args.status,
      delivered_at: args.delivered_at,
      ...(args.status === "injected" && args.paste_verified ? { paste_verified_at: Date.now() } : {}),
    };
    if (args.device_id) {
      const result = await updatePendingMessageStatusForDaemon(ctx, args.message_id, authUserId, args.device_id, patch);
      return { success: true, skipped: result.skipped };
    }

    const updated = await patchPendingMessageStatus(ctx, message, patch);

    return { success: true, skipped: !updated };
  },
});

export async function retryPendingMessageForUser(
  ctx: { db: any; scheduler?: WakeScheduler },
  userId: Id<"users">,
  conversationId: Id<"conversations">,
  // force: the person read the held screen and chose "Send anyway".
  ref: { messageId?: string; clientId?: string; force?: boolean },
): Promise<string> {
  if (!ref.messageId && !ref.clientId) throw new Error("Message identity required");
  const message = ref.messageId
    ? await ctx.db.get(ref.messageId)
    : await ctx.db.query("pending_messages")
      .withIndex("by_conversation_client_id", (q: any) => q.eq("conversation_id", conversationId).eq("client_id", ref.clientId))
      .first();
  if (!message) return "not_found";
  if (message.conversation_id !== conversationId) throw new Error("Message belongs to another conversation");
  if (!(await senderOrOwnerCanAct(ctx, message, userId))) throw new Error("Unauthorized: can only retry messages you sent or own");
  if (isTerminalPendingStatus(message.status) || message.status === "injected") return message.status;
  const conversation = await ctx.db.get(conversationId);
  if (!conversation) throw new Error("conversation_deleted");
  if (isConversationSafetyBlocked(conversation)) throw new Error("Delivery is blocked by the session's safety stop");
  if (isFencedPendingMessage(message) || !legacyConversationAcceptsDaemonWork(conversation)) {
    throw new Error("Delivery is managed by the session transfer; retry is not available yet");
  }
  if ((message.kill_generation ?? 0) < (conversation.pending_kill_generation ?? 0)) {
    throw new Error("This message was stopped when the session was killed");
  }
  const wasUnconfirmed = isUnconfirmedRow(message);
  if (await rependPendingMessage(ctx, message, 0, undefined, ref.force)) {
    // Only stamp user_retried_at when the row was failed as unconfirmed:
    // retrying a still-pending row (whose "injected" write may merely have been
    // lost while it sits in the agent's type-ahead) must keep the daemon's
    // local dedup and receipt guard intact.
    if (wasUnconfirmed) await ctx.db.patch(message._id, { user_retried_at: Date.now() });
    await wakeHostedConversation(ctx, conversation, "message");
  }
  await ctx.db.patch(conversationId, { has_pending_messages: true });
  return "pending";
}

/**
 * Move a waiting message in its session's queue: directly before `beforeId`,
 * or to the end when it is null. Anyone who may send into the session may
 * reorder its queue; only waiting rows move, and nothing jumps ahead of a
 * message the session is already taking.
 */
export async function reorderQueuedForUser(
  ctx: { db: any },
  userId: Id<"users">,
  conversationId: Id<"conversations">,
  ref: { messageId: string; beforeId: string | null },
): Promise<string> {
  const conversation = await ctx.db.get(conversationId);
  if (!conversation) return "not_found";
  if (!(await canSendProductMessage(ctx, userId, conversation))) throw new Error("Only people who can send into this session can reorder its queue");
  const rows = (await rowsInStatus(ctx, conversationId, UNDELIVERED_STATUSES))
    .filter((m: any) => SHOWN_PENDING_STATUSES.has(m.status) || (m.status === "held" && m.queued))
    .sort(byQueueOrder);
  const moving = rows.find((m: any) => String(m._id) === ref.messageId);
  if (!moving || !isWaitingInQueue(moving)) return "not_waiting";
  const at = queueAtBefore(rows.filter((m: any) => m !== moving), ref.beforeId);
  if (at === null) return "not_waiting";
  await ctx.db.patch(moving._id, { queue_at: at });
  return "moved";
}

/**
 * Fold two waiting messages into one turn whose parts name each author
 * (shared/contracts/jointMessage). The earlier row keeps its place and takes
 * the joint text and both rows' images; the later one is cancelled with
 * merged_into pointing at it.
 */
export async function mergeQueuedForUser(
  ctx: { db: any },
  userId: Id<"users">,
  conversationId: Id<"conversations">,
  ref: { messageId: string; intoId: string },
): Promise<string> {
  const conversation = await ctx.db.get(conversationId);
  if (!conversation) return "not_found";
  if (!(await canSendProductMessage(ctx, userId, conversation))) throw new Error("Only people who can send into this session can merge its queue");
  const pair = [await ctx.db.get(ref.messageId as Id<"pending_messages">), await ctx.db.get(ref.intoId as Id<"pending_messages">)];
  if (pair.some((m: any) => !m || String(m.conversation_id) !== String(conversationId) || !isWaitingInQueue(m)) || ref.messageId === ref.intoId) return "not_waiting";
  const [keep, absorb] = [...pair].sort(byQueueOrder) as any[];
  const nameOf = async (m: any) => {
    const u: any = await ctx.db.get(m.from_user_id);
    return publicPersonName(u) ?? "Someone";
  };
  const parts = [
    ...jointPartsOf(keep.content, await nameOf(keep)),
    ...jointPartsOf(absorb.content, await nameOf(absorb)),
  ];
  const images = [keep, absorb].flatMap((m: any) => m.image_storage_ids ?? (m.image_storage_id ? [m.image_storage_id] : []));
  await ctx.db.patch(keep._id, {
    content: formatJointMessage(parts),
    ...(images.length ? { image_storage_ids: images, image_storage_id: undefined } : {}),
    // The joint message carries both rows' words, so neither person's typed mark stands (lib/messageProvenance).
    channel: undefined,
    typed_text: undefined,
    codecast_resume: undefined,
  });
  await ctx.db.patch(absorb._id, { status: "cancelled" as const, merged_into: keep._id });
  return "merged";
}

/** Release the session's queue now, for anyone who may send into it (releaseQueuedRows). */
export async function releaseQueuedForUser(ctx: { db: any; scheduler?: any }, userId: Id<"users">, conversationId: Id<"conversations">): Promise<number> {
  const conversation = await ctx.db.get(conversationId);
  if (!conversation || !(await canSendProductMessage(ctx, userId, conversation))) return 0;
  const released = await releaseQueuedRows(ctx, conversationId);
  if (released) {
    if (!isConversationSafetyBlocked(conversation)) await requestRemoteWake(ctx, conversation);
    await wakeHostedConversation(ctx, conversation, "message");
  }
  return released;
}

// The daemon's release: a "stop and send" whose Escape found no turn to stop
// has no settle coming, so the daemon lets the queued row go itself.
export const releaseQueued = mutation({
  args: { conversation_id: v.id("conversations"), api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");
    return await releaseQueuedForUser(ctx, userId, args.conversation_id);
  },
});

export const reorderQueued = mutation({
  args: { conversation_id: v.id("conversations"), message_id: v.string(), before_id: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    return await reorderQueuedForUser(ctx, userId, args.conversation_id, { messageId: args.message_id, beforeId: args.before_id });
  },
});

export const mergeQueued = mutation({
  args: { conversation_id: v.id("conversations"), message_id: v.string(), into_id: v.string() },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    return await mergeQueuedForUser(ctx, userId, args.conversation_id, { messageId: args.message_id, intoId: args.into_id });
  },
});

export const retryMessage = mutation({
  args: {
    message_id: v.id("pending_messages"),
    // A hold, not a failure: the daemon could not paste because the terminal
    // was waiting for a human (a menu, a confirmation). The row goes back to
    // "pending" so the next scan retries it, but retry_count stays where it is
    // and the reason is stamped for the sender's card. Counting holds as
    // attempts spent the whole budget in seven minutes and stranded a message
    // for 49 minutes on 2026-09-08.
    hold_reason: v.optional(v.string()),
    // The terminal rows the hold was decided on, shown to the person behind
    // the held message (delivery_hold_screen).
    hold_screen: v.optional(v.string()),
    api_token: v.optional(v.string()),
    device_id: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication failed: invalid token or session");
    }

    const message = await ctx.db.get(args.message_id);
    if (!message) {
      throw new Error("Message not found");
    }

    if (!(await senderOrOwnerCanAct(ctx, message, authUserId))) {
      throw new Error("Unauthorized: can only retry messages you sent or own");
    }

    if (isTerminalPendingStatus(message.status)) {
      return { success: true };
    }

    if (!(await daemonCanMutatePendingMessage(ctx, message, authUserId, args.device_id))) {
      return { success: true, skipped: true };
    }
    // A daemon's own retry timer may fire after the row failed as unconfirmed;
    // only a person's retry moves that row (retryPendingMessageForUser).
    if (args.device_id && isUnconfirmedRow(message)) return { success: true, skipped: true };

    const updated = args.hold_reason
      ? await rependPendingMessage(ctx, message, message.retry_count, { reason: args.hold_reason, screen: args.hold_screen?.slice(-HOLD_SCREEN_MAX_CHARS) })
      : await rependPendingMessage(ctx, message, message.retry_count + 1);

    return { success: true, skipped: !updated };
  },
});

// User-initiated stop. The retry loop is otherwise indefinite (the healer always revives a
// stranded message), so this is the escape hatch for a message that genuinely can't land —
// e.g. a conversation whose session is gone for good. Terminal: never revived.
export const cancelPendingMessage = mutation({
  args: {
    message_id: v.id("pending_messages"),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    noteWriteCause(ctx, "cancelPendingMessage");
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication failed: invalid token or session");
    }

    const message = await ctx.db.get(args.message_id);
    if (!message) {
      throw new Error("Message not found");
    }
    // Either party can stop it: the sender retracts their outgoing message, or the target owner
    // clears an unwanted incoming one from a teammate.
    if (!(await senderOrOwnerCanAct(ctx, message, authUserId))) {
      throw new Error("Unauthorized: can only cancel messages you sent or own");
    }

    const updated = await patchPendingMessageStatus(ctx, message, { status: "cancelled" as const });
    if (updated) await releaseUnreachableWorkerPark(ctx, message.conversation_id);
    // `status` is the row's as it was read: why a cancel was skipped (delivered, or already cancelled).
    return { success: true, skipped: !updated, status: message.status };
  },
});

export async function resetConversationPendingMessages(
  ctx: { db: any },
  conversationId: Id<"conversations">
) {
  const messages = await rowsInStatus(ctx, conversationId, ["injected", "failed", "undeliverable"]);

  let resetCount = 0;
  for (const msg of messages) {
    // An unconfirmed row may already have reached the agent: a resume must not type it again.
    if (!isUnconfirmedRow(msg)) {
      if (await rependPendingMessage(ctx, msg, 0)) resetCount++;
    }
  }

  if (resetCount > 0) {
    await ctx.db.patch(conversationId, { has_pending_messages: true });
  }

  return resetCount;
}

// Kill is TERMINAL for messages already queued. The retry loop is otherwise indefinite, so a
// message queued before a kill kept retrying afterwards and could still land — reviving a
// conversation that carries kill metadata (observed live: a killed session woke up and ran 193
// more messages while still stamped inbox_killed_at), or, once its retries were exhausted,
// stranding the row as status "completed" + has_pending_messages true forever.
//
// This does NOT violate the cardinal rule (the system never drops a user message on its own):
// killing a session is the user's own explicit stop gesture, and `cancelled` is exactly the
// terminal state the per-message cancel button writes. Only messages queued BEFORE the kill are
// touched — a LATER send re-enqueues and revives the session normally, because enqueue clears the
// dismissed/stashed/killed flags (see the wake-up rules above).
//
// Fenced (delivery-protocol v2) rows can't be patched to "cancelled" from here — that would
// strand their delivery_attempts row and the execution head's active slot — so they go through
// the epoch machinery's sanctioned cancel (cancelFencedDeliveriesOnKill), which terminalizes
// everything that hasn't started and leaves a delivery-started/ambiguous effect for the delivery
// machinery to resolve. Those few stay counted in has_pending_messages, which is the honest
// answer; classifyWorkState keeps the killed row out of the Working bucket regardless.
//
// BUDGETED, because kill must never be the gesture that fails on exactly the sessions it exists
// for. A runaway session can hold thousands of rows; an unbounded sweep would blow the mutation's
// write limit and throw. So one transaction cancels at most KILL_CANCEL_BUDGET rows and hands any
// remainder to a scheduled continuation — the kill itself always lands fast, and the queue still
// drains to empty. Callers without a scheduler (tests, non-mutation ctx) simply stop at the budget.
const KILL_CANCEL_BUDGET = 300;
const KILL_CANCEL_PAGE = 100;

export async function cancelQueuedMessagesOnKill(
  ctx: { db: any; scheduler?: any },
  conversationId: Id<"conversations">,
  options: { continuation?: boolean; cutoffGeneration?: number } = {},
): Promise<number> {
  if (options.continuation && options.cutoffGeneration === undefined) return 0;
  const conversation = await ctx.db.get(conversationId);
  const cutoff = options.continuation
    ? options.cutoffGeneration!
    : conversation?.pending_kill_generation ?? 0;
  if (!options.continuation && conversation) {
    await ctx.db.patch(conversationId, { pending_kill_generation: cutoff + 1 });
  }
  let budget = KILL_CANCEL_BUDGET;
  let cancelled = 0;
  // Only a FENCED conversation can hold fenced rows, and that sweep is the
  // expensive one — gate it on the conversation's own marker rather than paying
  // a scan on every ordinary kill.
  if (conversation?.execution_protocol_state) {
    const fenced = await cancelFencedDeliveriesOnKill(ctx, conversationId, Date.now(), budget, cutoff);
    cancelled += fenced.cancelled;
    budget -= fenced.cancelled;
  }
  for (const status of NON_TERMINAL_PENDING_STATUSES) {
    // DRAIN, don't sample: a queue deeper than one page must not survive a kill.
    // Each pass re-queries the same status because a cancel moves the row out of
    // it; stop as soon as a page cancels nothing, so a row this path may not
    // touch (an in-flight fenced delivery) can't spin the loop forever.
    while (budget > 0) {
      const rows = await ctx.db
        .query("pending_messages")
        .withIndex("by_conversation_status_kill_generation", (q: any) =>
          q.eq("conversation_id", conversationId).eq("status", status).lte("kill_generation", cutoff)
        )
        .take(Math.min(KILL_CANCEL_PAGE, budget));
      if (rows.length === 0) break;
      let progressed = 0;
      for (const row of rows) {
        if (await patchPendingMessageStatus(ctx, row, { status: "cancelled" as const })) progressed++;
      }
      if (progressed === 0) break;
      cancelled += progressed;
      budget -= progressed;
    }
  }
  // Also the repair for an ALREADY-stranded row: a kill whose queue has since gone terminal
  // (undeliverable → cancelled here, or nothing left at all) still clears the stale flag.
  await clearHasPendingIfQuiet(ctx, conversationId);
  // Spent the whole budget → there may be more. Finish it in its own transaction;
  // a continuation that finds nothing left simply stops.
  if (budget <= 0 && ctx.scheduler) {
    await ctx.scheduler.runAfter(0, internal.pendingMessages.continueKillCancellation, {
      conversation_id: conversationId,
      cutoff_generation: cutoff,
    });
  }
  return cancelled;
}

// Overflow continuation for cancelQueuedMessagesOnKill — one budgeted pass per run,
// re-scheduling itself (from inside the same helper) while rows remain.
export const continueKillCancellation = internalMutation({
  args: { conversation_id: v.id("conversations"), cutoff_generation: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const cancelled = await cancelQueuedMessagesOnKill(ctx as any, args.conversation_id, {
      continuation: true,
      cutoffGeneration: args.cutoff_generation,
    });
    return { cancelled };
  },
});

// Mark a single pending message delivered (terminal) and clear the conversation's
// has_pending_messages flag when nothing else is in flight. Shared by the echo
// ack inside addMessages (the reliable path — fires whenever the agent echoes the message,
// on any sync path) and available to other callers.
export async function markPendingDelivered(
  ctx: { db: any },
  message: { _id: Id<"pending_messages">; conversation_id: Id<"conversations">; status: string }
): Promise<boolean> {
  return await patchPendingMessageStatus(ctx, message, { status: "delivered" as const, delivered_at: Date.now() });
}

export const getPendingMessages = query({
  args: {
    user_id: v.optional(v.id("users")),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication failed: invalid token or session");
    }

    const targetUserId = args.user_id || authUserId;

    if (targetUserId.toString() !== authUserId.toString()) {
      throw new Error("Unauthorized: can only get your own pending messages");
    }

    const messages = await ctx.db
      .query("pending_messages")
      .withIndex("by_user_status", (q) =>
        q.eq("from_user_id", targetUserId).eq("status", "pending")
      )
      .collect();

    return messages.filter((message) => !isFencedPendingMessage(message));
  },
});

export const pendingForDevice = query({
  args: {
    api_token: v.optional(v.string()),
    device_id: v.string(),
    spread_after: v.optional(v.id("conversations")),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication failed: invalid token or session");
    }
    return await collectDeliverableForRelay(ctx, authUserId, args.device_id, args.spread_after);
  },
});

export const getPendingMessagesForDaemon = query({
  args: {
    api_token: v.optional(v.string()),
    device_id: v.string(),
    spread_after: v.optional(v.id("conversations")),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication failed: invalid token or session");
    }
    return await collectDeliverableForOwner(ctx, authUserId, args.device_id, args.spread_after);
  },
});

export const claimPendingMessageForDelivery = mutation({
  args: {
    message_id: v.id("pending_messages"),
    conversation_id: v.optional(v.id("conversations")),
    api_token: v.optional(v.string()),
    device_id: v.string(),
    use: v.optional(v.union(v.literal("scan"), v.literal("paste"))),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication failed: invalid token or session");
    }
    return await claimPendingMessageForDaemon(ctx, args.message_id, authUserId, args.device_id, args.conversation_id, args.use);
  },
});

const SHOWN_PENDING_STATUSES = new Set<string>(["pending", "injected", "failed", "undeliverable"]);
// The delivered rows getConversationPendingMessage reports: those that went in
// within an hour of the newest delivery, at most this many. Measured from the
// data, not the clock, so the answer changes only when a row does.
const RECENT_DELIVERY_MS = 60 * 60_000;
const RECENT_DELIVERY_ROWS = 10;

// How many messages a kill (or a person) cancelled `cast read --queued` still shows, newest first.
const QUEUE_CANCELLED_SHOWN = 20;

// A session's rows by status, never all of them: a long-lived session keeps every message ever sent to it (9,030 rows
// and 30 MB on 2027-01-02, read on every change to its queue). `newest` bounds a settled status, which only grows.
const rowsInStatus = async (ctx: { db: any }, conversationId: Id<"conversations">, statuses: readonly PendingStatus[], newest?: number): Promise<Doc<"pending_messages">[]> =>
  (await Promise.all(statuses.map((status) => {
    const rows = ctx.db.query("pending_messages").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversationId).eq("status", status));
    return newest === undefined ? rows.collect() : rows.order("desc").take(newest);
  }))).flat();

/**
 * The settled rows getConversationPendingMessage answers from: the viewer's newest of each status, and the last
 * deliveries, whoever sent them. Those are read by when they went in, since a held or retried message goes in after
 * later ones, and by when they were sent, which stands in for a row that carries no delivery time. A viewer who may not
 * read the session is answered from their own sends alone, so those are read whole.
 */
async function settledRowsFor(ctx: { db: any }, conversationId: Id<"conversations">, viewerId: Id<"users">, sees: { all: boolean; queue: boolean }): Promise<Doc<"pending_messages">[]> {
  const own = (status: PendingStatus, newest?: number): Promise<Doc<"pending_messages">[]> => {
    const rows = ctx.db.query("pending_messages").withIndex("by_conversation_sender_status", (q: any) => q.eq("conversation_id", conversationId).eq("from_user_id", viewerId).eq("status", status));
    return newest === undefined ? rows.collect() : rows.order("desc").take(newest);
  };
  const settled = [...TERMINAL_STATUSES];
  const rows: Doc<"pending_messages">[] = (await Promise.all(!sees.queue ? settled.map((status) => own(status)) : [
    rowsInStatus(ctx, conversationId, sees.all ? settled : ["delivered"], RECENT_DELIVERY_ROWS),
    ctx.db.query("pending_messages")
      .withIndex("by_conversation_status_delivered", (q: any) => q.eq("conversation_id", conversationId).eq("status", "delivered"))
      .order("desc").take(RECENT_DELIVERY_ROWS),
    ...(sees.all ? [] : settled.map((status) => own(status, RECENT_DELIVERY_ROWS))),
  ])).flat();
  return [...new Map(rows.map((m) => [String(m._id), m])).values()];
}

// `cast read <session> --queued`: every message waiting to go into a session,
// in the order the session will take them, with its whole text, plus the most
// recent cancelled ones. A kill cancels the queue, and the daemon log keeps
// only a message's first line, so this is where their text is read back
// (GitHub #88). Anyone who can read the session sees its queue, as on the web.
export const cliQueue = query({
  args: { session: v.string(), api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");
    const conv = await findConversationByAnyRefWhere(ctx, args.session, async (c) =>
      (await checkConversationAccess(ctx, userId, c as any)) !== "denied", callerFirst(userId));
    if (!conv) throw new Error(`No session found for "${args.session}" (you can only read sessions you can see)`);
    const rows = (await Promise.all([rowsInStatus(ctx, conv._id, UNDELIVERED_STATUSES), rowsInStatus(ctx, conv._id, ["cancelled"], QUEUE_CANCELLED_SHOWN)])).flat();
    const level = await checkConversationAccess(ctx, userId, conv as any);
    const names = await pendingAuthors(ctx, rows, level, userId);
    const readAs = await publicTranscriptOf(ctx, conv, level, rows.map((m) => m.content), rows.map((m) => m.from_user_id));
    const shown = (m: (typeof rows)[number]) => ({
      message_id: m._id, created_at: m.created_at, status: m.status as string, content: readAs(m.content),
      hold_reason: m.delivery_disposition_reason ?? null, retry_count: m.retry_count ?? 0,
      from_name: names.get(m.from_user_id.toString())?.name ?? null,
    });
    return {
      short_id: conv.short_id ?? conv._id.toString().slice(0, 7),
      title: conv.title ?? null,
      queued: rows.filter((m) => SHOWN_PENDING_STATUSES.has(m.status) || m.status === "held").sort(byQueueOrder).map(shown),
      cancelled: rows.filter((m) => m.status === "cancelled").sort((a, b) => b.created_at - a.created_at).slice(0, QUEUE_CANCELLED_SHOWN).map(shown),
    };
  },
});

export const getConversationPendingMessage = query({
  args: {
    conversation_id: v.id("conversations"),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    if (!authUserId) return null;

    // The owner of this conversation sees the "delivering…" indicator for ANY in-flight message
    // on it (including one a teammate sent them); the sender also sees their own outgoing one.
    const conversation = await ctx.db.get(args.conversation_id);
    const isOwner = conversation?.user_id?.toString() === authUserId.toString();
    // The queue is everyone's: anyone who can read the session sees every
    // message waiting to go into it, whoever sent it, with their face. Each
    // is about to land in the transcript they already read, and a shared
    // session's people steer it together (reorder, merge).
    const level = conversation ? await checkConversationAccess(ctx, authUserId, conversation) : "denied";
    const sharedQueue = isOwner || level !== "denied";
    const msgs = (await Promise.all([
      rowsInStatus(ctx, args.conversation_id, UNDELIVERED_STATUSES),
      settledRowsFor(ctx, args.conversation_id, authUserId, { all: isOwner, queue: sharedQueue }),
    ])).flat();
    const visible = msgs.filter(
      (m) => isOwner || m.from_user_id.toString() === authUserId.toString()
    );
    // The oldest undelivered message, whatever its current status. Every
    // delivery attempt flips a row to "injected" and a hold flips it back, so
    // preferring "pending" hopped the card between queued messages on each
    // retry (2026-09-14). Queue order is the order the session will take them.
    // With nothing in flight, report the newest settled row instead of null. A
    // viewer whose transcript tail lags the server (minutes under load) keeps
    // a delivered message on screen until its echo arrives, instead of
    // watching it vanish; a cancelled row tells the viewer to drop it.
    // `inflight` lists EVERY undelivered row in queue order: each one is a
    // message the transcript does not hold yet, and each must render. A
    // session that stays down queues several; showing only the oldest hid
    // the rest for 33 hours on 2026-09-30.
    const authors = await pendingAuthors(ctx, msgs, level, authUserId);
    const readAs = conversation ? await publicTranscriptOf(ctx, conversation, level, msgs.map((m) => m.content), msgs.map((m) => m.from_user_id)) : (t: any) => t;
    const shown = (m: (typeof msgs)[number]) => ({
      message_id: m._id, client_id: m.client_id, created_at: m.created_at, delivered_at: m.delivered_at, deliverable_at: m.deliverable_at, queue_at: m.queue_at, retry_count: m.retry_count,
      status: m.status as string, content: readAs(m.content), hold_reason: m.delivery_disposition_reason, hold_screen: m.delivery_hold_screen,
      delivery_status: m.delivery_status, queued: m.queued,
      from_user_id: m.from_user_id, from_name: authors.get(m.from_user_id.toString())?.name, from_image: authors.get(m.from_user_id.toString())?.image,
    });
    const inflight = (sharedQueue ? msgs : visible)
      .filter((m) => SHOWN_PENDING_STATUSES.has(m.status) || (m.status === "held" && m.queued))
      .sort(byQueueOrder);
    // The primary is what the viewer's delivery tracker watches: never a row
    // held on purpose (queued for the end of the turn), which is not late, and
    // never one failed as unconfirmed, which waits for a person, not a resume.
    const msg = inflight.find((m) => visible.includes(m) && m.status !== "held" && !isUnconfirmedRow(m))
      ?? visible
        .filter((m) => TERMINAL_STATUSES.has(m.status as PendingStatus))
        .sort((a, b) => b.created_at - a.created_at)[0]
      ?? null;
    // `delivered` lists the rows that went in lately, newest first, whatever
    // else is in flight. A viewer's tail can lag the server by minutes, and
    // until a row's echo reaches it the row is the only copy of that message
    // on screen; two sends delivered together each need theirs.
    const delivered = (sharedQueue ? msgs : visible)
      .filter((m) => m.status === "delivered")
      .sort((a, b) => (b.delivered_at ?? b.created_at) - (a.delivered_at ?? a.created_at));
    const newestDelivery = delivered[0] ? (delivered[0].delivered_at ?? delivered[0].created_at) : 0;
    const recent = delivered
      .filter((m) => (m.delivered_at ?? m.created_at) >= newestDelivery - RECENT_DELIVERY_MS)
      .slice(0, RECENT_DELIVERY_ROWS)
      .map(shown);
    // Others' queued messages with none of the viewer's own: the queue alone,
    // with no primary row for the viewer's delivery tracker to act on.
    if (!msg) return inflight.length || recent.length ? { inflight: inflight.map(shown), delivered: recent } : null;
    return { ...shown(msg), inflight: inflight.map(shown), delivered: recent };
  },
});

export const getMessageStatus = query({
  args: {
    message_id: v.id("pending_messages"),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication failed: invalid token or session");
    }

    const message = await ctx.db.get(args.message_id);
    if (!message) {
      throw new Error("Message not found");
    }

    if (!(await senderOrOwnerCanAct(ctx, message, authUserId))) {
      throw new Error("Unauthorized: can only check status of messages you sent or own");
    }

    return {
      status: message.status,
      created_at: message.created_at,
      delivered_at: message.delivered_at,
      retry_count: message.retry_count,
    };
  },
});

// A user message is never dropped, and there is no age ceiling: a stranded message stays alive
// until it is delivered. What the cron gates on is not age but session READINESS (see
// retryStuckMessages / readyConversationIds) — it only re-pends a stray when the session is live
// and idle, so a busy/blocked/offline session just waits instead of thrashing. planStuckMessageHeal
// is the pure per-message decision once the session is known ready.
// Give the JSONL-echo ack a chance to land before re-pending an "injected" message as failed.
const INJECT_ACK_GRACE_MS = 120_000;

export type HealAction =
  | { kind: "skip" }
  | { kind: "deliver_control" }
  | { kind: "repend" }
  | { kind: "fail_unconfirmed" }
  | { kind: "expire_unconfirmed" }
  | { kind: "expire_continue" };

// A row the agent took an Enter for (paste_verified_at) whose echo never came
// (UNCONFIRMED_DELIVERY_REASON) fails visibly instead of being typed again,
// which takes the session out of Working and puts a retry on the sender's
// bubble; only a person's retry (or a late echo) moves it again.
export { UNCONFIRMED_DELIVERY_REASON, isUnconfirmedRow };

// How long an unconfirmed row stays open for a retry or a late echo. Past it
// the row is cancelled, so the healer's scan of open rows stays bounded.
export const UNCONFIRMED_ROW_TTL_MS = 24 * 60 * 60_000;
// How long an automatic "continue" (isAutomaticContinue) stays queued. It asks
// for the turn a limit or a restart cut off; a day on, that session has moved on or
// ended, and the row only keeps it reading as waiting (two held 7 and 10 days, 2026-12-27).
export const RECOVERY_CONTINUE_TTL_MS = 24 * 60 * 60_000;
// How many of those one pass withdraws. The next pass, a minute on, takes the rest.
export const EXPIRE_CONTINUES_PER_PASS = 20;
// The first pass only counts them (countOldContinues) and leaves this marker; withdrawing starts an hour on.
export const OLD_CONTINUES_COUNTED = "old-continues-counted";
export const EXPIRE_CONTINUES_AFTER_COUNT_MS = 60 * 60_000;
const oldContinuesMarker = (db: any): Promise<{ scheduled_at: number } | null> =>
  db.query("drain_markers").withIndex("by_key", (q: any) => q.eq("key", OLD_CONTINUES_COUNTED)).first();
// How long a submitted row waits for its echo when no daemon serves its session.
export const UNSERVED_UNCONFIRMED_WAIT_MS = 30 * 60_000;

type ContinueFacts = { content: string; client_id?: string; conversation_id?: string; human?: boolean; channel?: string; typed_text?: string; from_conversation_id?: string };

/** A "continue" codecast queued by itself. The caller picks a row's client id, so the id alone proves nothing: it must
 *  name this conversation, the text must be one recovery sends, and nothing may say a person or a session sent it. */
export function isAutomaticContinue(msg: ContinueFacts): boolean {
  if (msg.human || msg.channel || msg.typed_text !== undefined || msg.from_conversation_id) return false;
  if (!msg.conversation_id || !isRecoveryContinueClientId(msg.client_id) || !msg.client_id!.includes(String(msg.conversation_id))) return false;
  return msg.content.trim() === "continue" || isMidWorkReviveNotice(msg.content) || isMoveInterruptNotice(msg.content);
}

// Pure decision for the cron healer. The invariant: `retry_count` counts REAL failed delivery
// attempts only — never elapsed wait time. So the healer never bumps it (and resets it to 0 on
// revival, handing the daemon a fresh budget). This is the fix for messages dying on daemon
// reconnect: the old cron bumped retry_count every 30s as a liveness poke, exhausting the
// undeliverable budget while nothing was actually being delivered.
export function planStuckMessageHeal(
  msg: ContinueFacts & { status: string; created_at: number; paste_verified_at?: number; delivery_disposition_reason?: string },
  now: number
): HealAction {
  const age = now - msg.created_at;
  if (age > RECOVERY_CONTINUE_TTL_MS && isAutomaticContinue(msg)) return { kind: "expire_continue" };

  if (msg.status === "injected") {
    if (age < INJECT_ACK_GRACE_MS) return { kind: "skip" };
    // Control messages have no JSONL echo to ack against; a stale "injected" one was already
    // successfully injected, so promote it to terminal "delivered" rather than re-injecting.
    if (isControlMessage(msg.content)) return { kind: "deliver_control" };
    if (msg.paste_verified_at !== undefined) {
      // The clock is the paste's, not the row's: a send that waited in the
      // queue for an hour was handed over moments ago.
      return now - msg.paste_verified_at < INJECT_ACK_GRACE_MS ? { kind: "skip" } : { kind: "fail_unconfirmed" };
    }
    return { kind: "repend" };
  }
  if (isUnconfirmedRow(msg)) {
    return now - (msg.paste_verified_at ?? msg.created_at) > UNCONFIRMED_ROW_TTL_MS ? { kind: "expire_unconfirmed" } : { kind: "skip" };
  }
  // "undeliverable" is NOT a dead-end: the daemon raises it after its gentle-retry budget is
  // spent (a useful "escalate" signal), but it is revived (once the session is idle — see the
  // cron's readiness gate) so delivery keeps moving forward with no client present. "failed" is
  // the transient sync-failure sibling.
  if (msg.status === "failed" || msg.status === "undeliverable") return { kind: "repend" };

  // "pending" is normally the daemon's live subscription to drive — but only WHILE delivery is
  // actually in flight (the first ~seconds). The retry-forever design had a single point of
  // failure here: the daemon's pending->injected write (markInjectedBestEffort) races an 8s
  // timeout and swallows failure, and this deployment drops writes under OCC load. When that
  // write is lost the row is stuck "pending" forever — the cron skipped pending entirely, and
  // getPendingMessages only re-fires the reactive subscription when the pending SET changes,
  // which a dropped write never does. So a message whose Enter was lost AND whose status write
  // dropped had no backstop at all. Revive it once it is older than any legitimate in-flight
  // delivery (and, via the cron's readiness gate, only when the session is idle and ready). This
  // never duplicates a delivered message: a row still "pending" was never handed to the agent
  // (a handed-over row is "injected", and a submitted one fails as unconfirmed rather than
  // re-pending), so a row still "pending" at this age never landed. We don't bump retry_count (repend resets it), so this
  // never conflates elapsed wait time with the real-attempt budget — the original "don't touch
  // pending" bug is structurally avoided.
  if (msg.status === "pending") {
    if (age < INJECT_ACK_GRACE_MS) return { kind: "skip" };
    // Leave poll-keystroke control messages to the normal flow: re-pending a keystroke risks
    // double-selecting a poll option, and they aren't the stranded-text case this backstop targets.
    if (isControlMessage(msg.content)) return { kind: "skip" };
    return { kind: "repend" };
  }
  return { kind: "skip" };
}

async function failUnconfirmed(ctx: { db: any }, msg: any): Promise<void> {
  await ctx.db.patch(msg._id, { status: "failed" as const, delivery_disposition_reason: UNCONFIRMED_DELIVERY_REASON });
  await clearHasPendingIfQuiet(ctx, msg.conversation_id);
  // A session that sent it is told, so it can check before sending again.
  if (msg.from_conversation_id) await notifyStuckSend(ctx, msg, "unconfirmed");
}

// When a newer send echoes into the transcript while an earlier paste-verified
// "injected" row for the same conversation still has no echo, that earlier row
// was bypassed (e.g. dropped on an interrupt). Fail it visibly as unconfirmed
// right away instead of leaving it looking queued while the new turn runs.
// Non-terminal: if a late echo does arrive later, settleEchoedPending still
// promotes it cleanly to "delivered".
export async function failBypassedInjectedMessages(
  ctx: { db: any },
  conversationId: Id<"conversations">,
  maxEchoedCreatedAt: number,
): Promise<number> {
  const injected = await ctx.db
    .query("pending_messages")
    .withIndex("by_conversation_status", (q: any) =>
      q.eq("conversation_id", conversationId).eq("status", "injected")
    )
    .collect();
  let failed = 0;
  for (const row of injected) {
    if (isFencedPendingMessage(row) || isControlMessage(row.content) || row.echo_message_id) continue;
    if (typeof row.paste_verified_at !== "number") continue;
    if (row.paste_verified_at >= maxEchoedCreatedAt) continue;
    await failUnconfirmed(ctx, row);
    failed++;
  }
  return failed;
}

// A session with no live process never becomes ready on its own. The daemon resumes a dead
// session only for a `pending` row, so a row left `injected` when its session died before the
// text was submitted waited for a readiness that could not come (jx71gjy, 2026-10-05: a card
// sent to a reaped session sat for a day until the human sent it again). Re-pending it lets the
// daemon resume the session exactly as it would for a new send. Three bounds keep the backlog of
// weeks-old rows from becoming a resume storm: only recent rows, each row once, and a few
// sessions per pass. `undeliverable` is left alone: the daemon already spent its budget on it.
export const DEAD_SESSION_REVIVE_WINDOW_MS = 6 * 60 * 60_000;
export const DEAD_SESSION_REVIVES_PER_PASS = 3;

export function planDeadSessionRevive(
  msg: { status: string; content: string; created_at: number; dead_session_revived_at?: number },
  now: number
): boolean {
  if (msg.dead_session_revived_at !== undefined) return false;
  if (msg.status !== "injected" && msg.status !== "failed") return false;
  if (now - msg.created_at >= DEAD_SESSION_REVIVE_WINDOW_MS) return false;
  return planStuckMessageHeal(msg, now).kind === "repend";
}

// The cron only revives a stranded message when its session is live AND settled — i.e. ready to
// receive it right now. A user message is NEVER dropped: if the session is busy, blocked, stopped,
// resuming, or gone, the message is left untouched and revived on a later tick once the session
// recovers (becomes idle). This readiness gate is what keeps a backlog from stampeding the daemon
// into mass resumes (storm) or re-injecting into a busy agent (thrash) — when blocked we simply
// wait; the second the session is idle, every queued message for it goes.
// Returns two sets keyed by conversation id: `live` (a daemon for it beat its heartbeat recently,
// regardless of what the agent is doing) and `ready` (live AND the agent is idle, so it can take a
// message right now). The cross-user notifier needs `live` to tell "busy" (alive but not idle)
// apart from "offline" (no live daemon); both keep the message queued.
async function liveAndReadyConversationIds(
  ctx: { db: any },
  now: number,
  conversationIds?: Id<"conversations">[],
): Promise<{ ready: Set<string>; live: Set<string> }> {
  // Named conversations read only their own sessions: the range over every
  // live heartbeat changes each second, and a mutation holding it never commits.
  const sessions = conversationIds
    ? (await Promise.all([...new Set(conversationIds.map(String))].map((id) => ctx.db
      .query("managed_sessions")
      .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", id))
      .collect()))).flat().filter((s: any) => (s.last_heartbeat ?? 0) > now - HEARTBEAT_ALIVE_MS)
    : await ctx.db
      .query("managed_sessions")
      .withIndex("by_heartbeat", (q: any) => q.gt("last_heartbeat", now - HEARTBEAT_ALIVE_MS))
      .collect();
  const ready = new Set<string>();
  const live = new Set<string>();
  for (const s of sessions) {
    if (!s.conversation_id) continue;
    live.add(s.conversation_id.toString());
    if (managedSessionReady(s, now)) ready.add(s.conversation_id.toString());
  }
  return { ready, live };
}

// A live managed session that would take a message now: settled, or stuck in
// a start-up state long enough that waiting on it is pointless.
function managedSessionReady(s: any, now: number): boolean {
  const transitionAt = s.agent_status_updated_at ?? s.agent_started_at ?? s._creationTime;
  const stalledTransition = ["starting", "resuming", "connected"].includes(s.agent_status)
    && typeof transitionAt === "number" && now - transitionAt >= 5 * 60_000;
  return s.agent_status === "idle" || SETTLE_VERDICT_STATUSES.has(s.agent_status) || stalledTransition;
}

// Claude Code takes a message mid-turn with its next tool result, both typed
// into its pane and queued into an SDK host (seen on 2.1.322-323 as a
// queued_command attachment). A Claude process with neither has no way in.
function readsTypeAhead(target: any, s: any): boolean {
  return target.agent_type === "claude_code" && (!!s.tmux_session || s.backend === "sdk");
}

// When a send to `target` will arrive, from its live managed sessions (status
// after the same trust decay the inbox applies, so a stale "working" left by a
// lost hook reads as settled) and its owner's daemon (sendArrival).
async function arrivalFor(ctx: { db: any }, target: any, now: number): Promise<{ arrives: SendArrival; live: boolean }> {
  const live = (await ctx.db
    .query("managed_sessions")
    .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", target._id))
    .collect()).filter((s: any) => now - (s.last_heartbeat ?? 0) < HEARTBEAT_ALIVE_MS);
  const ownerOnline = live.length > 0 || (await resolveOwnerDeviceView(ctx, target, now)).owner_online;
  const arrives = sendArrival({
    safetyBlocked: isConversationSafetyBlocked(target),
    runLog: isWorkflowRunLog(target),
    hosted: isHostedAgentType(target.agent_type),
    sessions: live.map((s: any) => {
      const status = trustedAgentStatus(s.agent_status, s.agent_status_updated_at, now);
      return { status, ready: managedSessionReady({ ...s, agent_status: status }, now), typeAhead: readsTypeAhead(target, s) };
    }),
    ownerOnline,
  });
  return { arrives, live: ownerOnline };
}

// How long a session's message may sit undelivered before we tell the sending session.
// Comfortably past the heartbeat window (90s) so a brief daemon reconnect doesn't read as "offline".
export const STUCK_SEND_NOTIFY_DEADLINE_MS = 3 * 60_000;

// busy: live and mid-turn. stuck: live and idle, yet the message is still not in.
// terminal: the daemon holds it because the session runs in a terminal it can't type into.
// refused: its terminal never showed the message after every write, so it was dropped.
export type TargetReach = "busy" | "stuck" | "offline" | "gone" | "unconfirmed" | "terminal" | "refused";
export type StuckSendNotify = { kind: "skip" } | { kind: "notify"; reach: TargetReach };

// Pure decision: should the sending session be told about a send that has not arrived? Fires at
// most once (gated on sender_notified_at), and only when the sender has something to do: the
// target no longer exists (the message is dropped) or runs in a terminal codecast cannot type
// into. Rows with no sender session are never notified.
export function planStuckSendNotify(
  msg: {
    status: string;
    delivery_disposition_reason?: string;
    created_at: number;
    sender_notified_at?: number;
    from_conversation_id?: Id<"conversations">;
    from_user_id: Id<"users">;
    owner_user_id?: Id<"users">;
  },
  reach: TargetReach,
  now: number
): StuckSendNotify {
  if (msg.status === "delivered" || msg.status === "cancelled") return { kind: "skip" };
  // Not stuck, and not retrying: it shows as not confirmed on the sender's card.
  if (isUnconfirmedRow(msg)) return { kind: "skip" };
  // Already typed in and waiting on its transcript echo: the healer either confirms it, fails
  // it as unconfirmed (which tells the sender itself), or re-pends it, after which this applies
  // again. Saying "not delivered" here contradicted the card and doubled the notice whenever
  // transcript sync lagged (jx77htq, 2026-11-11).
  if (msg.status === "injected") return { kind: "skip" };
  if (!msg.from_conversation_id) return { kind: "skip" }; // no sender session to notify
  if (msg.sender_notified_at) return { kind: "skip" }; // already told them once
  if (!msg.owner_user_id) return { kind: "skip" }; // legacy/unknown owner
  if (now - msg.created_at < STUCK_SEND_NOTIFY_DEADLINE_MS) return { kind: "skip" };
  // A message still on its way (target busy, offline, or idle and retried) needs nothing from the
  // sender: it is kept and delivered. Only an outcome the sender must act on is said.
  if (isWaitReach(reach) && now - msg.created_at < STUCK_SEND_WAIT_NOTIFY_MS) return { kind: "skip" };
  return { kind: "notify", reach };
}

// Why a message is stuck, for the sender's receipt. A hold the daemon wrote because the session
// runs in a terminal it can't type into outranks the liveness guess: a session someone started by
// hand in Ghostty has no managed row, so it read as "offline" while its machine was up and holding
// the message (jx7a66w, 2026-11-08).
export function stuckSendReach(
  msg: { delivery_disposition_reason?: string },
  target: { gone: boolean; live: boolean; ready: boolean },
): TargetReach {
  if (target.gone) return "gone";
  if (unreachableTerminalOf(msg.delivery_disposition_reason)) return "terminal";
  if (target.live) return target.ready ? "stuck" : "busy";
  return "offline";
}

// Deliver a delay receipt back into the sender's own session and mark the original so we don't
// notify again. Only a target that no longer exists cancels the original.
export async function notifyStuckSend(
  ctx: { db: any },
  msg: any,
  reach: TargetReach,
  now: number = Date.now()
): Promise<void> {
  const giveUp = reach === "gone";
  const senderConv = await ctx.db.get(msg.from_conversation_id);
  // A sender the user killed has nobody to read the receipt, and queuing it would revive the
  // killed agent just to tell it about an old send (enqueue clears the kill).
  if (!senderConv || senderConv.inbox_killed_at || isClosedSession(senderConv) || senderConv.ended_at || senderConv.status === "completed") {
    // Sender's session is gone or stopped — nowhere to report; just stop re-evaluating this row.
    await ctx.db.patch(msg._id, { sender_notified_at: Date.now() });
    if (giveUp) await patchPendingMessageStatus(ctx, msg, { status: "cancelled" as const });
    return;
  }
  const targetConv = await ctx.db.get(msg.conversation_id);
  const targetLabel = targetConv?.short_id ?? msg.conversation_id.toString().slice(0, 7);
  // One line: a quote ends at its first newline, so a multi-line preview spilled its later
  // lines out of the quote as loose text.
  const flat = (msg.content ?? "").replace(SESSION_MESSAGE_OPEN_TAG, "").replace(/<\/session-message>\s*$/, "").replace(/\s+/g, " ").trim();
  const preview = flat.length > 140 ? `${flat.slice(0, 139).trimEnd()}…` : flat;
  const body = reach === "gone"
    ? `Your message to session ${targetLabel} could not be delivered — that session no longer exists, so the message was dropped.\n\n> ${preview}`
    : reach === "terminal"
    ? `Your message to session ${targetLabel} is held: that session ${msg.delivery_disposition_reason}. Its machine is up and keeps the message. It goes in once that terminal can be scripted, or once the agent there exits and codecast resumes the session in its own tmux.\n\n> ${preview}`
    : isWaitReach(reach) ? sendWaitNoticeBody(targetLabel, reach, now - msg.created_at, preview)
    : reach === "refused"
    ? `Your message to session ${targetLabel} never reached it: its terminal did not take the message after repeated tries, so it was dropped. That session needs a restart or a move to a healthier machine; send the message again after.\n\n> ${preview}`
    : `Your message to session ${targetLabel} was typed into it, but its arrival was never confirmed. It may have landed: read that session before sending it again.\n\n> ${preview}`;

  // The receipt goes into the sender's OWN conversation, so from_user == owner == the sender:
  // it's a normal self-scoped message (never itself a cross-user send), and enqueue wakes the
  // sender's session so the agent notices the outcome.
  const content = formatSessionMessage("codecast", body);
  // A receipt the sender has not taken yet says the old state: rewrite it rather than queue a
  // second one beside it.
  const earlier = msg.sender_notice_id ? await ctx.db.get(msg.sender_notice_id) : null;
  if (earlier?.status === "pending") {
    await ctx.db.patch(earlier._id, { content });
    await ctx.db.patch(msg._id, { sender_notified_at: Date.now() });
  } else {
    const noticeId = await enqueuePendingMessage(ctx, senderConv, msg.from_user_id, { content });
    await ctx.db.patch(msg._id, { sender_notified_at: Date.now(), sender_notice_id: noticeId });
  }
  if (giveUp) await patchPendingMessageStatus(ctx, msg, { status: "cancelled" as const });
}

// The cron's pass, in two halves. A query reads the whole backlog (every
// non-terminal row and every live session) and names the rows a pass would
// act on; short mutations then re-decide and act on just those. One
// mutation doing both read ranges that heartbeats and status writes change
// every second, so it failed OCC on every retry and never committed: the
// backstop was off and the cron re-ran back to back (2026-11-07).
// Each conversation applies in its own mutation, and one that fails waits for
// the next pass without stopping the rest. Batches of 50 rows across many
// conversations held the rows daemons were retrying and every one of their
// sessions' heartbeats, so the first batch failed every pass and the action
// threw before reaching the others (61 of 61 passes, 2026-11-07 16:00 UTC).
export const retryStuckMessages = internalAction({
  args: {},
  handler: async (ctx): Promise<void> => {
    const old: { continues: number; held: number } | null = await ctx.runQuery(internal.pendingMessages.countOldContinues, { now: Date.now() });
    if (old) {
      console.log(`retryStuckMessages: ${old.continues} automatic continue(s) older than a day will be withdrawn from an hour on, ${old.held} message(s) are held with a reason`);
      await ctx.runMutation(internal.pendingMessages.markOldContinuesCounted, {});
    }
    const groups: Id<"pending_messages">[][] = await ctx.runQuery(internal.pendingMessages.planStuckMessages, { now: Date.now() });
    let failed = 0;
    let firstError: unknown;
    for (const ids of groups) {
      try {
        await ctx.runMutation(internal.pendingMessages.applyStuckMessages, { ids });
      } catch (error) {
        failed++;
        firstError ??= error;
      }
    }
    if (failed) {
      console.warn(`retryStuckMessages: ${failed} of ${groups.length} conversation(s) left for the next pass: ${String(firstError).slice(0, 300)}`);
    }
  },
});

/** How many rows the first withdrawals will take and how many a machine holds with a reason, or null once counted. */
export const countOldContinues = internalQuery({
  args: { now: v.number() },
  handler: async (ctx, args): Promise<{ continues: number; held: number } | null> => {
    if (await oldContinuesMarker(ctx.db)) return null;
    let continues = 0;
    let held = 0;
    for (const status of NON_TERMINAL_STATUSES) {
      for (const row of await ctx.db.query("pending_messages").withIndex("by_status", (q) => q.eq("status", status)).collect()) {
        if (!isFencedPendingMessage(row) && planStuckMessageHeal(row, args.now).kind === "expire_continue") continues++;
        if ((status === "pending" || status === "injected") && row.delivery_disposition_reason && row.paste_verified_at === undefined) held++;
      }
    }
    return { continues, held };
  },
});

export const markOldContinuesCounted = internalMutation({
  args: {},
  handler: async (ctx): Promise<void> => {
    if (!(await oldContinuesMarker(ctx.db))) await ctx.db.insert("drain_markers", { key: OLD_CONTINUES_COUNTED, scheduled: false, scheduled_at: Date.now() });
  },
});

/** One page of rows in a status (pending by default), counted by owner user, the device owning each row's conversation
 *  and status, with the oldest created_at per group and no text: whether a device holds the 500+ stuck rows that hid
 *  every other device's messages on Dec 1. A staff read (run.sh): pass continueCursor back until isDone; add pages. */
export const pendingBacklogPage = internalQuery({
  args: { status: v.optional(v.string()), cursor: v.optional(v.union(v.string(), v.null())), numItems: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const status = args.status ?? "pending";
    const page = await ctx.db.query("pending_messages").withIndex("by_status", (q) => q.eq("status", status as any))
      .paginate({ cursor: args.cursor ?? null, numItems: Math.max(1, Math.min(Math.floor(args.numItems ?? 200), 500)) });
    const devices = new Map<string, string>(), groups = new Map<string, { owner_user_id: string; owner_device_id: string; status: string; count: number; oldest_created_at: number }>();
    for (const row of page.page) {
      const conv = String(row.conversation_id);
      if (!devices.has(conv)) devices.set(conv, ((await ctx.db.get(row.conversation_id)) as any)?.owner_device_id || "none");
      const owner = String(row.owner_user_id ?? row.from_user_id), group = groups.get(`${owner} ${devices.get(conv)}`) ?? { owner_user_id: owner, owner_device_id: devices.get(conv)!, status, count: 0, oldest_created_at: Infinity };
      group.count++; group.oldest_created_at = Math.min(group.oldest_created_at, row.created_at ?? row._creationTime);
      groups.set(`${owner} ${group.owner_device_id}`, group);
    }
    return { groups: [...groups.values()], isDone: page.isDone, continueCursor: page.continueCursor };
  },
});

export const planStuckMessages = internalQuery({
  args: { now: v.number() },
  handler: async (ctx, args): Promise<Id<"pending_messages">[][]> => planStuckMessageIds(ctx, args.now),
});

/** The rows a full pass would act on, one group per conversation, from a run against a db that drops every write. */
export async function planStuckMessageIds(ctx: { db: any }, now: number): Promise<Id<"pending_messages">[][]> {
    const dryDb = {
      get: (...a: any[]) => ctx.db.get(...a),
      query: (...a: any[]) => ctx.db.query(...a),
      normalizeId: (...a: any[]) => ctx.db.normalizeId?.(...a),
      system: ctx.db.system,
      insert: async () => "dry" as any,
      patch: async () => {},
      replace: async () => {},
      delete: async () => {},
    };
    const dryScheduler = { runAfter: async () => "dry" as any, runAt: async () => "dry" as any };
    const result = await healAndNotifyStuckMessages({ db: dryDb, scheduler: dryScheduler as any }, now);
    const byConversation = new Map<string, Id<"pending_messages">[]>();
    for (const id of result.acted) {
      const key = String((await ctx.db.get(id))?.conversation_id);
      byConversation.set(key, [...(byConversation.get(key) ?? []), id]);
    }
    return [...byConversation.values()];
}

export const applyStuckMessages: RegisteredMutation<"internal", { ids: Id<"pending_messages">[] }, Promise<void>> = internalMutation({
  args: { ids: v.array(v.id("pending_messages")) },
  handler: async (ctx, args) => {
    noteWriteCause(ctx, "cron:retryStuckMessages");
    await healAndNotifyStuckMessages(ctx, Date.now(), args.ids);
  },
});

// The cron's work, extracted so it can be driven deterministically in tests with a fixed `now`.
// Two jobs: (1) revive stranded messages once their session is idle (the never-drop backstop),
// and (2) tell the sending session when a cross-user message is stuck past the deadline.
export async function healAndNotifyStuckMessages(ctx: { db: any; scheduler?: WakeScheduler }, now: number, only?: Id<"pending_messages">[]): Promise<{
  revived: number;
  controlsAcked: number;
  failedUnconfirmed: number;
  expiredUnconfirmed: number;
  notified: number;
  waiting: number;
  rewoken: number;
  /** The rows this pass wrote something for (planStuckMessages). */
  acted: Id<"pending_messages">[];
}> {
  {
    // Scan every non-terminal state. `delivered`/`cancelled` are terminal so they're skipped.
    // `pending` is included because a dropped daemon status-write (markInjectedBestEffort) can
    // strand a never-delivered message there with no other backstop; planStuckMessageHeal only
    // revives a pending row once it's older than any legitimate in-flight delivery, so fresh
    // pending (the daemon's live work) is left untouched.
    // Read ONLY non-terminal rows via the by_status index. The previous
    // `.filter().collect()` scanned the entire pending_messages table (every
    // delivered/cancelled row in history) on every 30s run, holding a read
    // dependency on the whole table that OCC-conflicted with every addMessages
    // pending-write — a self-amplifying stampede that timed out syncs and let the
    // backlog (and thus the scan cost) grow without bound.
    // `only` narrows the pass to named rows (applyStuckMessages), read by id.
    const candidates: any[] = [];
    if (only) {
      for (const id of only) {
        const row = await ctx.db.get(id);
        if (row && (NON_TERMINAL_STATUSES as readonly string[]).includes(row.status)) candidates.push(row);
      }
    } else {
      for (const status of NON_TERMINAL_STATUSES) {
        const rows = await ctx.db
          .query("pending_messages")
          .withIndex("by_status", (q: any) => q.eq("status", status))
          .collect();
        candidates.push(...rows);
      }
    }

    const { ready, live } = await liveAndReadyConversationIds(ctx, now, only ? candidates.map((m) => m.conversation_id) : undefined);
    const acted = new Set<Id<"pending_messages">>();

    let revived = 0;
    let controlsAcked = 0;
    let failedUnconfirmed = 0;
    let expiredUnconfirmed = 0;
    let expiredContinues = 0;
    let mayExpireContinues: boolean | undefined;
    let waiting = 0;
    let notified = 0;
    const reflag = new Set<Id<"conversations">>();
    const safetyBlocked = new Map<string, boolean>();
    const gone = new Set<string>();
    const deadRevived = new Set<string>();
    // Hosted conversations are served by their turn engine, not a daemon: a
    // stale row there means a wake was lost, so the backstop wakes the
    // conversation again (once per pass) instead of re-pending for a daemon.
    const hosted = new Map<string, any>();
    const rewoken = new Set<string>();
    const hostedChecked = new Set<string>();
    const registerOnly = new Set<string>();
    const pendingFlag = new Map<string, boolean>();
    for (const msg of candidates) {
      // Fenced rows use delivery attempts and permits; legacy elapsed-time
      // healing must never reinterpret their state or synthesize a retry.
      if (isFencedPendingMessage(msg)) continue;
      const conversationId = String(msg.conversation_id);
      if (!safetyBlocked.has(conversationId)) {
        const conversation = await ctx.db.get(msg.conversation_id);
        safetyBlocked.set(conversationId, !!conversation && isConversationSafetyBlocked(conversation));
        if (conversation && isHostedAgentType(conversation.agent_type)) hosted.set(conversationId, conversation);
        if (conversation?.register_only) registerOnly.add(conversationId);
        pendingFlag.set(conversationId, !!conversation?.has_pending_messages);
        if (!conversation) {
          gone.add(conversationId);
          ready.delete(conversationId);
          live.delete(conversationId);
        }
      }
      if (registerOnly.has(conversationId)) continue;
      if (safetyBlocked.get(conversationId)) {
        waiting++;
        continue;
      }
      const expiry = planStuckMessageHeal(msg, now).kind;
      if (expiry === "expire_continue") {
        mayExpireContinues ??= now - ((await oldContinuesMarker(ctx.db))?.scheduled_at ?? now) >= EXPIRE_CONTINUES_AFTER_COUNT_MS;
        if (!mayExpireContinues || expiredContinues >= EXPIRE_CONTINUES_PER_PASS) {
          waiting++;
          continue;
        }
        expiredContinues++;
        acted.add(msg._id);
        await patchPendingMessageStatus(ctx, msg, { status: "cancelled" as const, expired_from: msg.status });
        continue;
      }
      if (expiry === "expire_unconfirmed") {
        acted.add(msg._id);
        await patchPendingMessageStatus(ctx, msg, { status: "cancelled" as const });
        expiredUnconfirmed++;
        continue;
      }
      const hostedConversation = hosted.get(conversationId);
      if (hostedConversation) {
        if (planStuckMessageHeal(msg, now).kind !== "skip" && !hostedChecked.has(conversationId)) {
          hostedChecked.add(conversationId);
          // Input waiting on an open approval card stays pending on purpose,
          // for as long as the card is open: the answer, a dismissal or the
          // person's next message wakes it, so the sweep does not.
          if (await hostedInputWaits(ctx, msg.conversation_id)) {
            waiting++;
          } else {
            rewoken.add(conversationId);
            acted.add(msg._id);
            await wakeHostedConversation(ctx, hostedConversation, "continue");
          }
        }
        continue;
      }
      // Sender feedback runs regardless of the target's readiness: a send past the deadline that
      // the sender must act on (target gone, or held in a terminal) tells its sending session.
      const reach = stuckSendReach(msg, { gone: gone.has(conversationId), live: live.has(conversationId), ready: ready.has(conversationId) });
      const senderNotify = planStuckSendNotify(msg, reach, now);
      if (senderNotify.kind === "notify") {
        acted.add(msg._id);
        await notifyStuckSend(ctx, msg, senderNotify.reach, now);
        notified++;
        if (senderNotify.reach === "gone") continue; // cancelled — nothing more to do with this row
      }
      // A dialog hold describes a pane: the screen the daemon read on it. Once no daemon is
      // serving the session there is no pane, and the card would go on saying "waiting for a
      // human answer" about a terminal that is gone (jx78gaw, three days, 2026-10-13). Drop
      // the hold so the row reads as what it is: queued for a session that is offline.
      if (msg.delivery_hold_screen && !live.has(conversationId)) {
        acted.add(msg._id);
        await ctx.db.patch(msg._id, { delivery_disposition_reason: undefined, delivery_hold_screen: undefined });
      }
      // Session not ready to receive (busy / blocked / stopped / gone): leave the message
      // exactly as-is — preserved, never dropped — and revive it once the session is idle.
      // A session with no live process is the exception: see planDeadSessionRevive.
      // No daemon serves the session any more: a submitted row it never confirmed
      // will not confirm now, so it fails visibly rather than holding Working.
      // A daemon that only paused (a laptop asleep, a restart) comes back and
      // syncs the echo, so this waits far longer than the idle case.
      if (!ready.has(conversationId) && !live.has(conversationId) && !gone.has(conversationId)
        && (msg.paste_verified_at ?? now) <= now - UNSERVED_UNCONFIRMED_WAIT_MS
        && planStuckMessageHeal(msg, now).kind === "fail_unconfirmed") {
        acted.add(msg._id);
        await failUnconfirmed(ctx, msg);
        failedUnconfirmed++;
        continue;
      }
      if (!ready.has(conversationId)) {
        const revivable = !live.has(conversationId) && !gone.has(conversationId)
          && planDeadSessionRevive(msg, now)
          && (deadRevived.has(conversationId) || deadRevived.size < DEAD_SESSION_REVIVES_PER_PASS);
        if (!revivable) {
          waiting++;
          continue;
        }
        deadRevived.add(conversationId);
        acted.add(msg._id);
        if (await rependPendingMessage(ctx, msg, 0)) {
          await ctx.db.patch(msg._id, { dead_session_revived_at: now });
          reflag.add(msg.conversation_id);
          revived++;
        }
        continue;
      }
      const action = planStuckMessageHeal(msg, now);
      if (action.kind === "skip") continue;
      // Rewriting an already-repended row only fans out a sync row (~240/min on prod, 2026-12-09); fix its flag.
      if (action.kind === "repend" && isAlreadyRepended(msg, 0, heldAs(msg))) {
        if (!pendingFlag.get(conversationId)) { acted.add(msg._id); reflag.add(msg.conversation_id); }
        continue;
      }
      acted.add(msg._id);
      if (action.kind === "deliver_control") {
        await markPendingDelivered(ctx, msg);
        controlsAcked++;
        continue;
      }
      if (action.kind === "fail_unconfirmed") {
        await failUnconfirmed(ctx, msg);
        failedUnconfirmed++;
        continue;
      }
      if (await rependPendingMessage(ctx, msg, 0, heldAs(msg))) {
        reflag.add(msg.conversation_id);
        revived++;
      }
    }
    for (const convId of reflag) {
      await ctx.db.patch(convId, { has_pending_messages: true });
    }

    if (revived > 0 || controlsAcked > 0 || failedUnconfirmed > 0 || expiredUnconfirmed > 0 || expiredContinues > 0 || notified > 0 || rewoken.size > 0) {
      console.log(`retryStuckMessages: revived ${revived} for idle sessions, acked ${controlsAcked} control msg(s), failed ${failedUnconfirmed} unconfirmed, expired ${expiredUnconfirmed}, withdrew ${expiredContinues} old automatic continue(s), notified ${notified} stuck cross-user send(s), rewoke ${rewoken.size} hosted conversation(s), ${waiting} waiting on a busy/offline session`);
    }
    return { revived, controlsAcked, failedUnconfirmed, expiredUnconfirmed, notified, waiting, rewoken: rewoken.size, acted: [...acted] };
  }
}

// Non-terminal states: a message in any of these is still "in flight" and keeps the
// conversation's has_pending_messages flag true (and the inbox card in "Working").
const NON_TERMINAL_STATUSES = ["pending", "injected", "failed", "undeliverable"] as const;


export const NON_TERMINAL_PENDING_STATUSES = [
  "pending",
  "injected",
  "failed",
  "undeliverable",
  "held",
] as const;

/**
 * Read only the indexed non-terminal queue before applying the operator's age
 * cutoff. The pending_messages table is dominated by terminal delivered rows;
 * a table-level filter scans that entire history and makes even a small manual
 * cleanup time out before it can report a dry run.
 */
export async function collectOldLegacyPendingMessages(
  ctx: { db: any },
  cutoff: number,
  perStatusLimit = 500,
): Promise<any[]> {
  const matches: any[] = [];
  for (const status of NON_TERMINAL_PENDING_STATUSES) {
    const rows = await ctx.db
      .query("pending_messages")
      .withIndex("by_status", (q: any) => q.eq("status", status))
      .order("asc")
      .take(perStatusLimit);
    for (const row of rows) {
      if (row.created_at < cutoff && !isFencedPendingMessage(row)) {
        matches.push(row);
      }
    }
  }
  return matches;
}

// EXPLICIT, USER-INITIATED bulk cancel. The cardinal rule forbids the system from EVER dropping a
// user message on its own — but the user can choose to stop messages, and this is the bulk form of
// that (cancel = the same terminal state as the per-message cancelPendingMessage button). It is
// only ever invoked by hand on explicit request (e.g. "kill the really old pending messages"),
// never wired into a cron. Cancels non-terminal messages older than `older_than_ms` and clears the
// conversation flag. dry_run reports the count without mutating.
export const cancelOldPendingMessages = internalMutation({
  args: {
    older_than_ms: v.number(),
    dry_run: v.optional(v.boolean()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const cutoff = Date.now() - args.older_than_ms;
    const limit = Math.max(1, Math.min(Math.floor(args.limit ?? 200), 500));
    const matches = await collectOldLegacyPendingMessages(ctx, cutoff, limit);
    matches.sort((a, b) => a.created_at - b.created_at);
    const selected = matches.slice(0, limit);
    const affectedConvs = new Set<Id<"conversations">>();
    for (const row of selected) {
      affectedConvs.add(row.conversation_id);
      if (!args.dry_run) {
        await ctx.db.patch(row._id, { status: "cancelled" as const });
      }
    }
    if (!args.dry_run) {
      for (const convId of affectedConvs) {
        await clearHasPendingIfQuiet(ctx, convId);
      }
    }
    return {
      cancelled: selected.length,
      matched: matches.length,
      conversations: affectedConvs.size,
      has_more: matches.length > selected.length,
      dry_run: !!args.dry_run,
    };
  },
});

// Ack injected messages for a conversation as "delivered". Called by daemons
// older than delivery ids when a user message appears in the synced JSONL; a
// daemon that stamps echoes (addMessages echo_ids) settles each row in the
// write that stores its echo and never calls this. When the daemon supplies
// `pastedMessageIds` (the rows IT pasted into a live pane this process), only
// those rows are acked; rows it cannot vouch for stay `injected` for the heal
// cron to re-pend and re-deliver. Without the list (old daemon) the legacy
// blanket behavior applies.
export async function ackInjectedForDaemon(
  ctx: { db: any },
  conversationId: Id<"conversations">,
  pastedMessageIds?: Id<"pending_messages">[],
  deliveryAcks?: Array<{
    pendingMessageId: Id<"pending_messages">;
    transcriptMessageId: Id<"messages">;
  }>,
): Promise<number> {
  const injected = await ctx.db
    .query("pending_messages")
    .withIndex("by_conversation_status", (q: any) =>
      q.eq("conversation_id", conversationId).eq("status", "injected")
    )
    .collect();

  const pasted = pastedMessageIds ? new Set(pastedMessageIds.map(String)) : null;
  const transcriptByPending = new Map(
    (deliveryAcks ?? []).map((ack) => [
      String(ack.pendingMessageId),
      ack.transcriptMessageId,
    ]),
  );
  let acked = 0;
  for (const msg of injected) {
    if (pasted && !pasted.has(String(msg._id))) continue;
    const transcriptMessageId = transcriptByPending.get(String(msg._id));
    if (transcriptMessageId && msg.client_id) {
      const transcript = await ctx.db.get(transcriptMessageId);
      // DWB-03: the daemon-vouched ack is the only proof path for truncated or
      // duplicate-suppressed echoes. Stamp the exact client id on its best-
      // effort transcript relation before terminalizing the pending row.
      if (
        transcript &&
        String(transcript.conversation_id) === String(conversationId) &&
        transcript.role === "user" &&
        (!transcript.client_id || transcript.client_id === msg.client_id)
      ) {
        await ctx.db.patch(transcriptMessageId, { client_id: msg.client_id });
        // The row now HAS its transcript relation — record it, or the
        // delivered-tier match in findEchoedPendingMessage stays open and a
        // later echo adopts the same client_id onto a SECOND
        // message (two rows sharing a client id garbles the web timeline).
        if (!msg.echo_message_id) {
          await ctx.db.patch(msg._id, { echo_message_id: transcriptMessageId });
        }
      }
    }
    if (await markPendingDelivered(ctx, msg)) acked++;
  }
  return acked;
}

export const ackInjectedMessages = mutation({
  args: {
    conversation_id: v.id("conversations"),
    api_token: v.optional(v.string()),
    device_id: v.optional(v.string()),
    // Rows the daemon itself pasted into a live pane (delivery resolved
    // successfully in this process). Optional for old-daemon back-compat.
    message_ids: v.optional(v.array(v.id("pending_messages"))),
    delivery_acks: v.optional(v.array(v.object({
      pending_message_id: v.id("pending_messages"),
      transcript_message_id: v.id("messages"),
    }))),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication failed");
    }

    if (!(await daemonCanMutateConversation(ctx, args.conversation_id, authUserId, args.device_id))) {
      return { acked: 0, skipped: true };
    }

    const acked = await ackInjectedForDaemon(
      ctx,
      args.conversation_id,
      args.message_ids,
      args.delivery_acks?.map((ack) => ({
        pendingMessageId: ack.pending_message_id,
        transcriptMessageId: ack.transcript_message_id,
      })),
    );
    return { acked };
  },
});

// Reset: move "injected" messages back to "pending" (e.g. after session kill)
export const resetInjectedMessages = mutation({
  args: {
    conversation_id: v.id("conversations"),
    api_token: v.optional(v.string()),
    device_id: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication failed");
    }

    if (!(await daemonCanMutateConversation(ctx, args.conversation_id, authUserId, args.device_id))) {
      return { reset: 0, skipped: true };
    }

    const injected = await ctx.db
      .query("pending_messages")
      .withIndex("by_conversation_status", (q) =>
        q.eq("conversation_id", args.conversation_id).eq("status", "injected")
      )
      .collect();

    let reset = 0;
    for (const msg of injected) {
      if (await rependPendingMessage(ctx, msg, msg.retry_count + 1)) reset++;
    }

    if (reset > 0) {
      await ctx.db.patch(args.conversation_id, { has_pending_messages: true });
    }

    return { reset };
  },
});
