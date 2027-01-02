import { internalMutation, mutation, syncAckPositions, syncAckReceipts } from "./functions";
import { requestDeployCore } from "./deploys";
import { requestTargetDeployCore } from "./deployTargetRequest";
import { liftFor, pauseFor } from "./deployPause";
import { rollbackFor } from "./deployRollback";
import { noteWriteCause } from "./lifecycleEvents";
import { heldKeysFor } from "./lib/accessKeys";
import { addWaitCore, removeWaitCore, type AddWaitInput } from "./taskWaits";
import { relateCore } from "./taskLinks";
import { normalizeCharacterFields } from "@codecast/shared/contracts/sessionCharacter";
import { PATCH_ONLY_ACTIONS } from "@codecast/shared/contracts/dispatchActions";
import type { CodeAnchorText } from "@codecast/shared/comments";
import { answerRefusal, guardClientResolution, personMayResolve, reopenCore, settleClientResolution, userMayRead } from "./sessionDecisions";
import { snoozeCore, type ParkWire } from "./decisionSnooze"; import { agentTabOf } from "./lib/answerRoute"; import { appFormAnswer, type Verdict } from "./lib/decisionVerdict";
import { writeWaitingOn } from "./lib/waitingOn";
import { escalateCore, passCore, type PassTarget, unassignCore } from "./decisionHandoff";
import { applyAreasCore } from "./decisionAreas";
import { shareOutCore } from "./decisionShareOut";
import type { AreaAssignment } from "@codecast/shared/contracts/decisionAreas";
import { createStackWithCore, removeFromStackCore, reorderStackCore } from "./decisionStacks";
import { performGoalControl, performSetGoal } from "./sessionGoals";
import { DECISION_THREAD_SIDE_EFFECTS } from "./decisionThread";
import { sendLineChatCore } from "./lineChat";
import { askCore as askSideQuestionCore } from "./sideAnswers";
import { turnOffMessageLinksFor } from "./messageLinks";
import { REEXPLAIN_SIDE_EFFECTS } from "./decisionReexplain";
import { SESSION_TAG_SIDE_EFFECTS } from "./sessionTags";
import { clearHoldCore, libraryFlowId, moveLiveFlowCore, setOnCore, startLiveFlowCore, type LibraryFlowRef } from "./liveFlows";
import { THREAD_KIND_NAMES, type ThreadKind } from "./threadReads";
import { ConvexError, v } from "convex/values";
import { createFireAndForget, resolveSpawnDefinition } from "./spawn";
import { getAuthUserId } from "@convex-dev/auth/server";
import { performSetDeviceDirectLinks } from "./peerLinks";
import { performSetAgentProfileLook, performSetClaudeProfileLook } from "./claudeProfileLooks";
import { performSetDeviceAppearance, type DeviceAppearanceChange } from "./deviceAppearance";
import { performSetDeviceReservation } from "./deviceReservation";
import { performAnswerLeavingLogin } from "./loginReports";
import { performRemoveDevices, performSetDeviceShares, performSetDeviceSnippet, performRequestDeviceUpdate, performSetProviderKey } from "./devices";
import { enqueueStartSession } from "./lib/startQueue";
import { killUnlessQueued, START_UNQUEUED } from "./workQueue";
import { performJoinTeamHost, performRemoveTeamHostMember, performRenameTeamHost, performUnregisterTeamHost } from "./teamHosts";
import { performSetAccountDevices, performSetAccountShares } from "./accountPool";
import { cancelBot, requestBot } from "./meetingBots";
import { disconnectCore } from "./mcpAuth";
import { setJoinAllFor, setMeetingChoiceFor } from "./lib/meetingCalendarCore";
import type { DeviceSnippetChange, ProviderKeyCommand } from "@codecast/shared/contracts";
import { upsertBinding } from "./capabilityBindings";
import { Id } from "./_generated/dataModel";
import { checkRateLimit } from "./rateLimit";
import { resolveTeamForPath, buildShareUpdate, buildCreationShare, isTeamMember, matchDirectoryMapping, PRIVATE_LOCK } from "./privacy";
import { applyMembershipVisibilityChange } from "./teams";
import { isTeamVisibilityLevel } from "./teamVisibility";
import { resumeConversationSession } from "./daemonCommandUtils";
import { addDepCore, notePickupOnIssue, removeDepCore, resolveAssigneeToUserId, recalcPlanProgress, subscribeUser } from "./tasks";
import { resolveWorkerParentConversation, resolveTaskGitContext } from "./lib/taskLaunch";
import { withStartBrief } from "./lib/startBrief";
import { makeOrchestrator, orchestratorOpts, orchestratorStart } from "./prioritySessions";
import { api, internal } from "./_generated/api";
import { SETTINGS_SIDE_EFFECTS } from "./dispatchSettings";
import { VAULT_SIDE_EFFECTS } from "./dispatchVault"; import { CODE_CHANGE_SIDE_EFFECTS } from "./lib/codeChangeDispatch";
import { REPO_LINK_SIDE_EFFECTS, placeByLinkOnCreate } from "./dispatchRepoLinks";
import { ROLE_FAILOVER_SIDE_EFFECTS } from "./dispatchRoleFailover";
import { sentryStatusFor } from "./sources/sentry";
import { fromConvexAgentType, type ConvexAgentType,
  isHostedAgentType,
  checkoutInUseMessage,
  normalizeCloudWorkspace,
  posixRepoBasename,
  recordingPressStale,
  recordingPressStaleWords,
} from "@codecast/shared/contracts";
import { applyHideTransition, closeAdoptionHolds, GROUP_SCAN_COST, hideBudgetLeft, noteGestureRows, spendHideBudget } from "./cleanup";
import { closeSetsAsideOnServer } from "./lib/closeAside";
import { isClosePatch } from "@codecast/shared/contracts";
import { redeemShareTokenFor, stampBrowserPaneOfferHandled, writeShareLink } from "./conversations";
import { performCancelPeerTransfer, performDismissPeerTransfer } from "./peerTransfers";
import { writeObjectShareLink } from "./publicShare";
import { setWeeklyCardEnabledFor, setWeeklyCardOptionsFor } from "./weeklyCards";
import { deleteSessionAsOwner } from "./sessionDelete";
import { patchBringsTriggersBack, rearmStoppedTriggers } from "./lib/agentTaskRows";
import { canAccessDoc } from "./docs";
import { requireArtifactEditor } from "./lib/liveArtifactAccess";
import { applyAsWebUser } from "./liveArtifacts";
import { docTypeChangeAllowed } from "@codecast/shared/docs";
import { startHostedConversationFor } from "./assistant/start";
import { castMachinesEnabledFor, startOnCastMachine } from "./castMachines";
import { parseQuoteDrafts, quotesWaiting, removeQuotes, saveQuotes, stampQuotesSent } from "./quoteDrafts";
import { canSendProductMessage, enqueuePendingMessage, retryPendingMessageForUser, reorderQueuedForUser, mergeQueuedForUser, releaseQueuedForUser } from "./pendingMessages";
import { cancelPendingMessageForUser } from "./lib/cancelMessages";
import { composerChannel } from "./pendingMessageWrites";
import { performSetLocalMirror } from "./cloud";
import { performCloudHostAction, performSetCloudAutoscale, performSetRoutingPool, poolSessionTeam } from "./lib/machineSettings";
import type { CloudHostAction, LocalMirrorMode, LoginAnswerSays, MirrorResolve } from "@codecast/shared/contracts";
import { effectiveStartFrom, enqueueCloudSpawn, findSharedCheckoutOccupant, parkOnCloudHost, resolveCloudDevice } from "./cloudPlacement";
import { findConversationBySessionReference } from "./conversationSessionLookup";
import { codexProfileCreate } from "./codexProfileLaunch";
import { opencodeProfileCreate } from "./opencodeProfileLaunch";
import { claudeProfileCreate, findAgentBoxSessionCreatedBy, refuseHostedClaudeProfile, retainSessionCreator, sessionLaunchRunner, stampLaunchModel } from "./sessionLaunch";
import {
  BUCKETS_VIEW_CONTRACT_ID,
  BUCKETS_VIEW_KEY,
  createBucketForUser,
  createBucketWithAssignmentsV2ForUser,
  assignConversationToBucketForUser,
  canFileConversation,
} from "./buckets";
import { advanceLocalViewRevision, runLocalCommand } from "./localFirstCommands";
import { teammateRename, withNameMarked, withoutCommandWrites } from "./lib/reconfigureWrites";
import { RECEIPT_OWNS_SERVER_WRITE, hasReceiptCommandId, receiptCommandId, receiptLocalResult, receiptOrLegacyCommandId, runReceiptBackedCreate, validatedCreateContinuation } from "./dispatchReceipts";
import { deleteRecordingRun } from "./callRecordings";
import { addSessionTeamOwnerRow, isSessionOwner, setSessionOwnerRows } from "./sessionOwners";
import { canUseTeamSessions } from "./lib/teamFeatureGuard";
import { VIEWER_TRIAGE_FIELDS, isTeamOwnedConversation, recordViewerTriage, refuseHidingTeamSession } from "./lib/viewerTriage";
import { hideConversationForViewer, unhideConversationForViewer } from "./inboxHides";
import { patchCommentWithRevision } from "./commentViewWrites";
import { getComment } from "./commentStore";
import type { CommentId } from "./lib/conversationCommentRows";
import { canAccessConversation, canAccessPlan, canAccessProject, canAccessTask, requireTeamMembership } from "./lib/access";
import { moveConversationToWorkspace, patchConversationVisibility } from "./lib/conversationVisibility";
import { enqueueConfigCommand } from "./users";
import { patchConversationThroughFavoriteView } from "./favoriteViewWrites";
import { startShipCore } from "./ship";
import { personEditCore, resolveProposalCore } from "./expectations";
import { fileLineCauseCore, startLineCauseCore } from "./lineCause";
import { askCheckoutCore } from "./checkoutAsk";
import { makeProblemOfFindingCore, markAskDoneCore, mergeProblemCore, moveFindingOutCore } from "./signals";
import { askLineAgentCore, editLineGraphCore, reaskDecisionCore, reaskOnRunMachineCore, tryLineStepCore } from "./lineActions";
import { cancelRunByPerson, landAgainCore, resumeRunCore } from "./workflow_runs";
import { pinCapExceeded, PIN_CAP_ERROR } from "./inboxProjection";
import { dismissGuestSuggestionFor, sendGuestSuggestionFor, writeGuestSuggestions } from "./guestSuggestions";
import { parkForAttendingOwner, personSendContent, proposeAnswerFor, proposePermissionFor, sendMineNowFor, withdrawTeamSuggestionFor } from "./teamSuggestions";
import { acknowledgeIfReadable, markUnreadIfReadable } from "./sessionReads";
import { CHAT_THREAD_SIDE_EFFECTS, MILESTONE_VERBS, answerChosen, answerPresence, charterWire, deepMergeField, isServerId, linkConversationToObject, linkStartedSession, liveSecretWrite, opsRowId, refuseOnError, startWorkspace, threadKeyForwardable, type HandlerCtx } from "./dispatchHelpers";
import { assertMayBind, handIsPrivate, handThreadToSession, handableThread } from "./chatHandoff";
import { DISPATCHABLE_CONVERSATION_FIELDS, CLOUD_SESSION_SOURCES, type CloudSessionSource } from "@codecast/shared/contracts";
import { claimProjectDefaultSession, readableProject } from "./sessionProjects";
import { insertProject } from "./projects";
import { provisionalTitle } from "./lib/provisionalTitle";
import { noMemoryFor } from "./lib/sessionStarts";

type TableConfig =
  | {
      kind: "collection";
      ownerField: string;
      editable: Set<string>;
      beforePatch?: (doc: any, safe: Record<string, any>, userId: Id<"users">) => Record<string, any>;
    }
  | {
      kind: "singleton";
      ownerField: string;
      lookupIndex: string;
      editable: Set<string>;
    };

const TABLE_CONFIG: Record<string, TableConfig> = {
  conversations: {
    kind: "collection",
    ownerField: "user_id",
    editable: new Set([
      ...DISPATCHABLE_CONVERSATION_FIELDS,
      "title_is_custom", "project_path", "git_root", "draft_message", "inbox_killed_at",
      "model", "effort", "agent_definition",
      "thread_state", "thread_state_at", "thread_state_msg_count", "thread_state_status",
    ]),
    beforePatch: (_doc: any, safe: Record<string, any>) => normalizeCharacterFields(safe),
  },
  client_state: {
    kind: "singleton",
    ownerField: "user_id",
    lookupIndex: "by_user_id",
    editable: new Set([
      "current_conversation_id", "show_dismissed", "dismissed_ids", "ui", "layouts",
      "dismissed", "tips", "drafts", "tabs", "activeTabId", "sidebar_collapsed",
      "zen_mode", "layout", "updated_at",
    ]),
  },
  // Bucket field edits (rename / color / sort_order / archived_at) ride the
  // generic patch path. Creation and assignment need inserts/upserts, so they
  // live in SIDE_EFFECTS (createBucket / assignSessionToBucket).
  inbox_buckets: {
    kind: "collection",
    ownerField: "user_id",
    editable: new Set(["name", "color", "sort_order", "archived_at", "updated_at"]),
  },
  // Decision-queue resolutions (answer / dismiss) ride the generic patch
  // path. Creation comes only from the CLI (/cli/decide → sessionDecisions.ask),
  // so everything but the resolution fields is immutable here.
  session_decisions: {
    kind: "collection",
    ownerField: "user_id",
    editable: new Set(["status", "answer_index", "answer_text", "answer_json", "resolved_at"]),
    // First writer wins on this rail too: a resolution patch on a row a role
    // or a stack policy already resolved is dropped whole.
    beforePatch: (doc: any, safe: Record<string, any>, userId: Id<"users">) => guardClientResolution(doc, safe, userId),
  },
  // Kept for backward compatibility with already-persisted generic edit
  // outbox rows. Current comment writes use named receipt-backed side effects;
  // everything structural remains immutable here.
  comments: {
    kind: "collection",
    ownerField: "user_id",
    editable: new Set(["content", "resolved_at"]),
  },
};

export function isDispatchAction(action: string): boolean {
  return Object.prototype.hasOwnProperty.call(SIDE_EFFECTS, action) || PATCH_ONLY_ACTIONS.has(action);
}

/**
 * A doc id as a client sent it: the doc's own id, or the placeholder a new board, sheet or dashboard was
 * opened under before the create answered (docs.client_key). The outbox sends a window's writes in order, so
 * by the time a write made under the placeholder runs, the create has made the doc.
 */
async function docFor(ctx: any, docId: string): Promise<any | null> {
  const id = ctx.db.normalizeId("docs", docId);
  if (id) return await ctx.db.get(id);
  return await ctx.db.query("docs").withIndex("by_client_key", (q: any) => q.eq("client_key", docId)).first();
}

export const dispatch = mutation({
  args: {
    action: v.string(),
    args: v.any(),
    patches: v.optional(v.any()),
    result: v.optional(v.any()),
    // Opt-in write acknowledgement (docs/architecture/sync-log-migration.md D8):
    // when set, the return value is wrapped as { __syncAckV1, result } carrying
    // the sync-log positions this transaction appended. Only new clients send
    // it, so the unwrapped shape old bundles rely on never changes.
    ack_positions: v.optional(v.boolean()),
  },
  handler: async (ctx, { action, args: actionArgs, patches, result, ack_positions }) => {
    noteWriteCause(ctx, `web:${action}`);
    const userId = await getAuthUserId(ctx);
    // Signed out is a state, not a verdict on the write: retryable keeps it in
    // the client outbox to land once auth returns, instead of dropping it and
    // toasting about an action the person may never have taken.
    if (!userId) throw new ConvexError({ code: "UNAUTHENTICATED", message: "Not authenticated", retryable: true });
    const sideEffect = Object.prototype.hasOwnProperty.call(SIDE_EFFECTS, action) ? SIDE_EFFECTS[action] : undefined;
    if (!isDispatchAction(action)) throw new Error("Unknown dispatch action");

    // In final mode the receipt envelope is the one durable-write rail. Do not
    // also apply its compatibility patches as an independent server writer;
    // rollback builds omit the envelope and resume the legacy patch path.
    if (
      patches &&
      typeof patches === "object" &&
      !(hasReceiptCommandId(result) && RECEIPT_OWNS_SERVER_WRITE.has(action))
    ) {
      const close = EXPLICIT_CLOSE_ACTIONS.has(action);
      await applyPatches(ctx, userId, withNameMarked(action, actionArgs, withoutCommandWrites(action, actionArgs, patches)), { forceKill: EXPLICIT_KILL_ACTIONS.has(action), close, cause: `web:${action}`, presence: answerPresence(action, actionArgs), chosen: answerChosen(action, actionArgs) });
    }

    const out = sideEffect ? await sideEffect(ctx, userId, actionArgs, result) : undefined;
    if (ack_positions) {
      const held = new Set(await heldKeysFor(ctx, userId));
      return { __syncAckV1: syncAckPositions(ctx),
        __syncAckV2: syncAckReceipts(ctx).filter((r: any) => held.has(r.scope_key)), result: out };
    }
    return out;
  },
});

// A role or session the web puts in a chat room (web chatTypes ChatChannelAgentRef).
type ChatAgentArg = { kind: "role"; role_id: string } | { kind: "session"; conversation_id: string };
const chatAgentArgId = (a: ChatAgentArg) => (a.kind === "role" ? a.role_id : a.conversation_id);
type HandlerFn = (ctx: HandlerCtx, userId: Id<"users">, args: any, result?: any) => Promise<any>;

// The hide-transition decision + side effects live in cleanup.ts
// (classifyHideTransition / applyHideTransition), shared with the CLI
// visibility mutation. Re-exported here for the existing tests.
export { classifyHideTransition } from "./cleanup";

// The hide gestures carry whatever id the web row has, and a draft session
// that never reached the server has a local stub id. The store already deleted
// that row, so there is nothing to record here.
async function hideForViewerByClientId(ctx: any, userId: Id<"users">, convId: string, kind: "stash" | "dismiss") {
  const id = ctx.db.normalizeId("conversations", convId);
  if (!id) return;
  await hideConversationForViewer(ctx, userId, await ctx.db.get(id), kind);
}

// The web's explicit kill gestures (inboxStore killSession / killSessions). A
// kill patch is indistinguishable at the FIELD level from a quiet re-assert of
// the same flag — a stub-rekey flushResolvedSessionFields, an applyUndoPatches
// replay — so the dispatched ACTION NAME is the only signal of intent the
// server gets, and a kill must tear down again even when the flag is already
// set (see applyHideTransition's forceKill). Every other action patching
// inbox_dismissed_at stays transition-gated.
const EXPLICIT_KILL_ACTIONS = new Set(["killSession", "killSessions"]);
// The web's Close (inboxStore closeSession / closeSessions): forced teardown
// like a kill, without the retirement (applyHideTransition's `close`). The
// patch a close sends is shaped exactly like a kill's, so only this name tells
// the server to leave the session's triggers and queue alone.
const EXPLICIT_CLOSE_ACTIONS = new Set(["closeSession", "closeSessions"]);

// A close's adoptions, after every other row of the batch. Each is decided by
// the cascade's own tests (cleanup.ts closeAdoptionHolds) and lands as the
// cascade's would: accepted, the client's stamp is written; refused, the row is
// written with its own value, whose echo settles the client's field lock. One
// whose lead's row waits in a later batch, or past this transaction's read
// budget, waits with it, so the client's painted card never blinks out before
// the server has decided.
async function decideCloseAdoptions(
  ctx: HandlerCtx,
  userId: Id<"users">,
  rows: Array<[string, Record<string, any>]>,
  deferred: Record<string, Record<string, Record<string, any>>> | null,
  canDefer: boolean,
): Promise<Record<string, Record<string, Record<string, any>>> | null> {
  const waitingLeads = new Set(Object.keys(deferred?.conversations ?? {}));
  const windows = new Map<string, Set<string>>();
  for (const [docKey, fields] of rows) {
    // Spent: wait for the next batch before reading anything for this one.
    if (canDefer && hideBudgetLeft(ctx) < 1) {
      ((deferred ??= {}).conversations ??= {})[docKey] = fields;
      continue;
    }
    const id = ctx.db.normalizeId("conversations", docKey);
    const child: any = id ? await ctx.db.get(id) : null;
    if (!child) continue;
    const mine = String(child.user_id) === String(userId) || child.owner_user_id?.toString() === String(userId)
      || await isSessionOwner(ctx, child._id, userId);
    if (!mine) continue;
    const lead = child.parent_conversation_id ? String(child.parent_conversation_id) : null;
    // Every decision costs a unit of the read budget, and a lead's first one
    // its group scan too, so a bulk close of big groups waits in batches.
    const cost = 1 + (lead && !windows.has(lead) ? GROUP_SCAN_COST : 0);
    if (canDefer && ((lead && waitingLeads.has(lead)) || hideBudgetLeft(ctx) < cost)) {
      ((deferred ??= {}).conversations ??= {})[docKey] = fields;
      continue;
    }
    spendHideBudget(ctx, 1);
    const stamp = fields.inbox_adopted_at;
    const accepted = await closeAdoptionHolds(ctx, child, stamp, windows);
    await ctx.db.patch(child._id, { inbox_adopted_at: accepted ? stamp : child.inbox_adopted_at });
  }
  return deferred;
}

// A conversation patch that carries nothing but an adoption stamp.
function isAdoptionOnly(fields: Record<string, unknown>): boolean {
  const keys = Object.keys(fields ?? {});
  return keys.length > 0 && keys.every((k) => k === "inbox_adopted_at");
}

// Rows one applyPatches transaction applies before it schedules the rest.
const PATCH_ROWS_INLINE = 25;

// The rows applyPatches deferred, with the caller's user and intent.
export const applyDeferredPatches = internalMutation({
  args: {
    user_id: v.id("users"),
    patches: v.any(),
    force_kill: v.optional(v.boolean()),
    close: v.optional(v.boolean()),
    cause: v.optional(v.string()),
  },
  handler: async (ctx, { user_id, patches, force_kill, close, cause }) => {
    if (cause) noteWriteCause(ctx, cause);
    await applyPatches(ctx, user_id, patches, { forceKill: force_kill, close, cause });
  },
});

// Exported for tests (the dispatch mutation is the only runtime caller).
// The client patch retains its raw pick even when a list supplies other choices.
// Check each distinct reading once, including a single card's presence grant.
export async function clientAnswerRefusal(
  ctx: Parameters<typeof answerRefusal>[0], row: Parameters<typeof answerRefusal>[1],
  by: Parameters<typeof answerRefusal>[2], patch: Verdict,
): Promise<string | null> {
  const list = (row.kind === "multi" || row.kind === "rank") && Array.isArray(patch.answer_json) ? patch.answer_json : [];
  const indexes = new Set([patch.answer_index, ...list]);
  for (const index of indexes) {
    if (row.kind !== "form" && index != null && (!Number.isInteger(index) || index < 0 || index >= row.options.length)) return "answer_index out of range";
  }
  for (const index of indexes) {
    const refusal = await answerRefusal(ctx, row, by, { status: patch.status, answer_index: index ?? undefined, answer_text: patch.answer_text });
    if (refusal) return refusal;
  }
  return null;
}

export async function applyPatches(
  ctx: HandlerCtx,
  userId: Id<"users">,
  patches: Record<string, Record<string, Record<string, any>>>,
  opts?: { forceKill?: boolean; close?: boolean; cause?: string; presence?: string; chosen?: boolean }
) {
  let bucketViewChanged = false;
  // Every row this gesture names decides for itself: a lead's cascade never
  // writes over one, whatever order the rows come in (cleanup.ts).
  const isCloseAdoption = (table: string, fields: Record<string, any>) =>
    table === "conversations" && !!opts?.close && isAdoptionOnly(fields) && !!fields.inbox_adopted_at;
  if (patches.conversations) {
    const rows = Object.entries(patches.conversations);
    noteGestureRows(ctx, rows.filter(([, f]) => !isCloseAdoption("conversations", f)).map(([id]) => id), rows.filter(([, f]) => isCloseAdoption("conversations", f)).map(([id]) => id));
  }
  // A close's adoptions (rows carrying nothing but an adoption stamp) wait for
  // every other row of the batch, their lead's close among them, and are then
  // decided by the cascade's own tests (decideCloseAdoptions).
  const adoptions: Array<[string, Record<string, any>]> = [];
  // A gesture on a lead patches every row of its group, and each conversation
  // row runs its hide or un-kill teardown here. A lead with 175 subagents did
  // all of that in one transaction and passed Convex's 4096-read cap, so it
  // could be neither stashed, killed nor restored (2026-10-08). The first rows
  // land in the caller's transaction; the rest continue through this same
  // function in scheduled batches.
  const scheduler = (ctx as any).scheduler;
  let inline = PATCH_ROWS_INLINE;
  let deferred: Record<string, Record<string, Record<string, any>>> | null = null;
  for (const [table, docs] of Object.entries(patches)) {
    const config = Object.prototype.hasOwnProperty.call(TABLE_CONFIG, table) ? TABLE_CONFIG[table] : undefined;
    if (!config) continue;
    for (const [docKey, fields] of Object.entries(docs)) {
      if (isCloseAdoption(table, fields)) {
        adoptions.push([docKey, fields]);
        continue;
      }
      // Hide teardowns share the transaction's budget with the cascade they
      // start (cleanup.ts hideBudgetLeft), so a conversation row waits once it is spent.
      if ((inline-- <= 0 || (table === "conversations" && ("inbox_dismissed_at" in fields || "inbox_stashed_at" in fields) && hideBudgetLeft(ctx) === 0)) && scheduler) {
        ((deferred ??= {})[table] ??= {})[docKey] = fields;
        continue;
      }
      const safe: Record<string, any> = {};
      for (const [k, val] of Object.entries(fields)) {
        if (config.editable.has(k)) safe[k] = val === null ? undefined : val;
      }
      if (Object.keys(safe).length === 0) continue;

      // A conversation comment lives in review_comments and goes by an id of
      // either kind (commentStore); only its author edits it here.
      if (table === "comments") {
        const comment = await getComment(ctx, docKey);
        if (!comment || String(comment.user_id) !== String(userId)) continue;
        const conversation = await ctx.db.get(comment.conversation_id);
        if (!conversation || !(await canAccessConversation(ctx, userId, conversation))) continue;
        if ("resolved_at" in safe) safe.resolved_by = safe.resolved_at ? userId : undefined;
        await patchCommentWithRevision(ctx as any, comment, safe as any, conversation as any);
        continue;
      }
      if (config.kind === "collection") {
        const documentId = ctx.db.normalizeId(table, docKey);
        if (!documentId) continue;
        const doc = await ctx.db.get(documentId);
        // Conversations: the second-party owner triages (dismiss/pin/stash)
        // an assigned session from their inbox exactly like the runner would.
        // owner_user_id itself is immutable here — assignment goes through the
        // validated setSessionOwner mutation only.
        let permitted = !!doc && (
          (doc as any)[config.ownerField] === userId ||
          (table === "conversations" && (doc as any).owner_user_id?.toString() === userId.toString()) ||
          // A decision is answerable by every person it was asked of
          // (docs/architecture/decisions-as-documents.md D6), and by anyone
          // else who may read it (the people then hear who answered).
          (table === "session_decisions" && (personMayResolve(doc as any, userId) || await userMayRead(ctx as any, userId, doc as any)))
        );
        // owner_user_id caches only the PRIMARY (first-added) owner; a SECONDARY
        // owner's triage patch must resolve through the canonical owner set or
        // it silently drops and the reconcile resurrects their dismiss forever.
        if (!permitted && doc && table === "conversations") {
          permitted = await isSessionOwner(ctx, doc._id as Id<"conversations">, userId);
        }
        if (!permitted && doc && table === "conversations") permitted = await teammateRename(ctx, userId, doc, safe);
        if (!permitted) continue;
        if (table === "session_decisions" && safe.status !== "answered" && safe.status !== "dismissed") continue;
        // A hosted assistant's question is answered by its owner only, a Vault Ask first one by the asking session's owner,
        // whose Approve takes a passkey grant, and a form by every field of it. The refusal throws, so the outbox treats it as permanent and the client takes
        // its painted answer back. A late answer (the row settled first, guardClientResolution) is dropped below, never refused.
        if (table === "session_decisions" && Object.keys(guardClientResolution(doc as any, safe, userId)).length > 0) {
          const refusal = await clientAnswerRefusal(ctx as any, doc as any, { kind: "user", id: String(userId), user_id: userId, signed_in: true, presence: opts?.presence, agent_tab: agentTabOf(fields) }, safe as Verdict);
          const form = refusal ? { error: refusal } : appFormAnswer(doc as any, safe, !!opts?.chosen);
          if ("error" in form) throw new Error(form.error); else Object.assign(safe, form);
        }
        const finalSafe = config.beforePatch ? config.beforePatch(doc, { ...safe }, userId) : safe;
        // Favorite membership belongs to the conversation's runner principal,
        // not to second-party inbox owners. Those owners may triage the row but
        // cannot mutate somebody else's favorites relation.
        if (
          table === "conversations"
          && "is_favorite" in finalSafe
          && String(doc.user_id) !== String(userId)
        ) {
          delete finalSafe.is_favorite;
        }
        // inbox_killed_at is the retired marker: the daemon's reap/resurrection
        // gate and classifyWorkState both read it, and a killed persistent
        // anchor stays daemon-proof only while it's set. This generic rail
        // carries whatever fields an action's draft happened to touch, so a
        // gesture with nothing to do with revival can wipe it — the web's pin
        // nulls it in its draft (see ct-41083), which deleted the marker on the
        // very rows it matters most for (a killed row is only visible while
        // pinned, per shouldShowInInbox). Guard by FIELD, not by action name, so
        // an old client shipping the same patch is caught too: a CLEAR is
        // honored only when the patch is itself an un-kill (it clears
        // inbox_dismissed_at as well). The other sanctioned revivals — a human
        // send (pendingMessages.enqueue), delivery, Restart — are mutations and
        // never ride this rail. SETTING it is untouched.
        if (
          table === "conversations"
          && "inbox_killed_at" in finalSafe
          && !(finalSafe as any).inbox_killed_at
          && !("inbox_dismissed_at" in finalSafe && !(finalSafe as any).inbox_dismissed_at)
        ) {
          delete (finalSafe as any).inbox_killed_at;
        }
        // The pinned window is capped (conversations.INBOX_PINNED_CAP). This rail
        // carries whole drafts, and a thrown error would fail the outbox entry
        // (and every sibling patch in it) rather than one gesture — so the pin
        // is dropped here and the server echo reverts the optimistic pin; the
        // explicit patchConversation mutation refuses with the clear error.
        if (table === "conversations" && await pinCapExceeded(ctx, userId, doc as any, finalSafe)) {
          console.warn(`[dispatch] ${PIN_CAP_ERROR} (dropped pin on ${docKey})`);
          delete (finalSafe as any).inbox_pinned_at;
        }
        // A close is a close by its fields (inbox_closed_at written equal to
        // the dismissed stamp) on any rail: a stub re-key flush or a deferred
        // batch carries no close action name. The action name still marks a
        // close whose client sent only the stamp.
        const close = table === "conversations" && (!!opts?.close || isClosePatch(finalSafe as any));
        // The server decides a close. A row the client closed that is in flight
        // by the server's own read (lib/closeAside: itself or a member of its
        // nested group, by the shared closeInFlightReason) is set aside
        // instead: a stash, so nothing is stopped. The client's paint was the
        // guess; this write's echo corrects it.
        if (close && (finalSafe as any).inbox_dismissed_at && await closeSetsAsideOnServer(ctx, doc, Date.now())) {
          (finalSafe as any).inbox_stashed_at = (finalSafe as any).inbox_dismissed_at;
          delete (finalSafe as any).inbox_dismissed_at;
          // A set-aside close is a hidden stash, so its machine wakes leave it
          // out until its pin brings it back (isClosedHidden).
          (finalSafe as any).inbox_stash_hidden = true;
          // A close unpins, a stash does not: the session comes back pinned.
          if ((finalSafe as any).inbox_pinned_at == null) delete (finalSafe as any).inbox_pinned_at;
          // inbox_closed_at stays: with no dismissed stamp it is inert (not a close),
          // and it is the cell the close's undo finds to clear this stash with.
          if ((finalSafe as any).inbox_closed_at == null) (finalSafe as any).inbox_closed_at = (finalSafe as any).inbox_stashed_at;
        }
        // A close's adoption of a child (the client paints the children its
        // close leaves standing) is the client's guess. The server decides it:
        // the lead's cascade adopts within its own window, only while the lead
        // is still in that close (shared leadStillInClose), from the child's
        // own facts. So the client's value never lands; the row is written with
        // the server's own value instead, whose echo settles the client's
        // field lock (it retires on this write's acknowledgement at the value
        // it saw). Any rail: a close action, its deferred batch, or a stamp
        // equal to the lead's close stamp (a stub re-key or a replay).
        if (table === "conversations" && (finalSafe as any).inbox_adopted_at && (doc as any).parent_conversation_id) {
          const lead = close ? null : await ctx.db.get((doc as any).parent_conversation_id);
          if (close || (lead && (finalSafe as any).inbox_adopted_at === lead.inbox_closed_at)) {
            (finalSafe as any).inbox_adopted_at = (doc as any).inbox_adopted_at;
          }
        }
        // A team session's dismiss, close, stash, snooze and pin are each
        // person's own (lib/viewerTriage.ts): written for this person, never on
        // the row the whole team reads. A kill stays on the row and ends it for
        // everyone; the client marks a kill only by its action name
        // (EXPLICIT_KILL_ACTIONS: forceKill without close).
        const explicitKill = !!opts?.forceKill && !opts?.close;
        if (
          table === "conversations"
          && VIEWER_TRIAGE_FIELDS.some((k) => k in finalSafe)
          && await isTeamOwnedConversation(ctx as any, doc._id as Id<"conversations">, doc)
        ) {
          const f = finalSafe as any;
          if (explicitKill && f.inbox_dismissed_at) {
            // Killed for everyone: one field says so (inbox_killed_at), and it
            // takes the session out of every member's window.
            if (!f.inbox_killed_at && !(doc as any).inbox_killed_at) f.inbox_killed_at = f.inbox_dismissed_at;
          } else if ((doc as any).inbox_killed_at && "inbox_dismissed_at" in f && !f.inbox_dismissed_at) {
            // A restore of a killed team session brings it back for everyone,
            // and this person's own hides come off with it.
            f.inbox_killed_at = undefined;
            await recordViewerTriage(ctx as any, userId, doc._id as Id<"conversations">, { inbox_dismissed_at: null, inbox_closed_at: null, inbox_stashed_at: null, inbox_stash_hidden: null, inbox_snoozed_until: null });
          } else if (!f.inbox_killed_at) {
            const triage: Record<string, any> = {};
            for (const k of VIEWER_TRIAGE_FIELDS) if (k in f) { triage[k] = f[k]; delete f[k]; }
            if (Object.keys(triage).length) await recordViewerTriage(ctx as any, userId, doc._id as Id<"conversations">, triage);
          }
        }
        if (Object.keys(finalSafe).length === 0) continue;
        // Capture the PRE-patch hide state. The un-kill mirror below decides on
        // what the row looked like BEFORE this write, and reading it afterwards
        // would depend on ctx.db.get having handed back a snapshot rather than
        // the row the patch mutates.
        const bringsBack = table === "conversations" && patchBringsTriggersBack(doc as any, finalSafe as any);
        const wasKilled = table === "conversations" && !!(doc as any).inbox_killed_at;
        if (table === "conversations" && "is_favorite" in finalSafe) {
          await patchConversationThroughFavoriteView(ctx as any, doc as any, finalSafe as any, "advance");
        } else {
          await ctx.db.patch(documentId, finalSafe);
        }
        // A pin cleared from the web takes the wait it declared with it (its PR
        // triggers, a person's card): the same writer `cast state clear` uses.
        if (table === "conversations" && "thread_state" in finalSafe && !(finalSafe as any).thread_state && (doc as any).waiting_on) {
          await writeWaitingOn(ctx as any, doc as any, null);
        }
        if (table === "inbox_buckets") bucketViewChanged = true;
        // A decision resolved from the web: the same side effects a server
        // answer carries (inbox rows done, stack close, override scoring).
        if (table === "session_decisions" && "status" in finalSafe) {
          await settleClientResolution(ctx, doc as any, finalSafe as any, userId, Date.now(), { presence: opts?.presence, agentTab: agentTabOf(fields) });
        }
        // Lifecycle hooks on the DATA transition (a conversation patch setting
        // inbox_dismissed_at / inbox_stashed_at), not any one action, so every
        // dismiss/stash path funnels through here — the inbox shortcuts, the
        // palette, the /sessions toggle (patchConversation), and any future one.
        if (table === "conversations" && ((finalSafe as any).inbox_dismissed_at || (finalSafe as any).inbox_stashed_at)) {
          // A close is a forced close on every rail (the gesture, a stub's re-key flush,
          // an undo replay): its cascade stops the members the aside check scanned.
          await applyHideTransition(ctx, doc, finalSafe as any, { forceKill: opts?.forceKill || close, close, cause: opts?.cause, by: { user_id: userId } });
        }
        // The un-kill mirror: a restore re-arms the schedules the kill canceled
        // (patchBringsTriggersBack says which patch is one), or the user gets
        // their session back with its standing loop silently dead. This does not
        // widen WHO may un-kill: the guard above already stripped inbox_killed_at
        // from the patch unless it is un-kill-shaped, so a clear reaching here
        // passed it.
        //
        // A command-killed row restored by a second-party OWNER re-arms the
        // RUNNER's schedules (rearmStoppedTriggers scans doc.user_id, not the
        // caller). That is deliberate and symmetric: the schedules a kill
        // canceled are the runner's by construction, so restoring without them
        // would hand back a session whose standing loop is silently dead.
        if (bringsBack) {
          // Un-kill the row server-side. The web's restore gesture only nulls
          // the two hide stamps, but shouldShowInInbox hides a row on
          // inbox_killed_at alone — so without this the restored session stays
          // invisible unless it happens to be pinned. Doing it here (rather than
          // trusting a client to send the field) also keeps old clients working
          // and matches `cast undismiss`. `status` is left alone: restore brings
          // the CARD back, Restart brings the agent back.
          if (wasKilled) {
            await ctx.db.patch(doc._id as Id<"conversations">, { inbox_killed_at: undefined });
          }
          await rearmStoppedTriggers(ctx, doc as any, { by: userId });
        }
      } else {
        const existing = await ctx.db
          .query(table as any)
          .withIndex(config.lookupIndex, (q: any) =>
            q.eq(config.ownerField, userId)
          )
          .first();
        if (existing) {
          const merged: Record<string, any> = {};
          for (const [k, v] of Object.entries(safe)) {
            merged[k] = deepMergeField((existing as any)[k], v);
          }
          await ctx.db.patch(existing._id, { ...merged, updated_at: Date.now() });
        } else {
          await ctx.db.insert(table as any, {
            [config.ownerField]: userId,
            ...safe,
            updated_at: Date.now(),
          });
        }
      }
    }
  }
  if (adoptions.length) deferred = await decideCloseAdoptions(ctx, userId, adoptions, deferred, !!scheduler);
  if (deferred) {
    await scheduler.runAfter(0, internal.dispatch.applyDeferredPatches, {
      user_id: userId, patches: deferred, force_kill: opts?.forceKill, close: opts?.close, cause: opts?.cause,
    });
  }
  if (bucketViewChanged) {
    await advanceLocalViewRevision(
      ctx as any,
      userId,
      BUCKETS_VIEW_CONTRACT_ID,
      BUCKETS_VIEW_KEY,
    );
  }
}

/** The fields of one owners change as the web store dispatches it
 *  (store/sessionOwnersSlice), and of a restored owner row in it. Anything
 *  else is refused, and every value is then checked by applyOwnersChange's own
 *  argument validator. */
const OWNERS_CHANGE_KEYS = new Set(["add", "remove", "restore", "role", "release_parent", "restore_parent", "take_over", "adopt_parent", "detach_parent"]);
const RESTORE_ROW_KEYS = ["user_id", "added_by", "added_at", "seen_at", "note"] as const;

function ownersChangeArgs(conversationId: string, change: unknown): Record<string, unknown> {
  if (!change || typeof change !== "object" || Array.isArray(change)) throw new Error("An owners change must be an object");
  const c = change as Record<string, unknown>;
  const extra = Object.keys(c).filter((k) => !OWNERS_CHANGE_KEYS.has(k));
  if (extra.length) throw new Error(`An owners change takes no ${extra.join(", ")}`);
  // A restored row carries only its own typed fields: never a conversation of its own.
  const restore = Array.isArray(c.restore)
    ? c.restore.map((r) => (r && typeof r === "object" ? Object.fromEntries(RESTORE_ROW_KEYS.filter((k) => k in r).map((k) => [k, (r as Record<string, unknown>)[k]])) : r))
    : c.restore;
  return { ...c, ...(restore !== undefined ? { restore } : {}), session_id: conversationId };
}

// A core that returns its refusal, thrown: the mutation rolls back and the
// client's permanent-refusal path undoes the paint and toasts the reason.
function refuseLoudly<T extends object>(r: T | { error: string }): T {
  if ("error" in r) throw new Error(r.error);
  return r;
}

const SIDE_EFFECTS: Record<string, HandlerFn> = {
  // Decisions (docs/architecture/decisions-as-documents.md D2 / D5). The web
  // patches sessionDecisions and decisionStacks on the draft first; these are
  // the server writes the optimistic rows reconcile against.
  reopenDecision: async (ctx, userId, [decisionId]: [string]) => reopenCore(ctx, userId, decisionId as Id<"session_decisions">),
  // A person hands an open question to a teammate or a role, with a note.
  // The three hand-offs throw a refusal: a returned one acks as a success, so
  // the card painted as handed off while the server kept it in the person's queue.
  passDecision: async (ctx, userId, [decisionId, to, note]: [string, PassTarget, string | undefined]) => refuseLoudly(await passCore(ctx, userId, decisionId, to, note)),
  // A person sends it up to the owner's manager, else the admins, with a required note.
  escalateDecision: async (ctx, userId, [decisionId, note]: [string, string]) => refuseLoudly(await escalateCore(ctx, userId, decisionId, note)),
  snoozeDecision: async (ctx, userId, [decisionId, until, park]: [string, number | null, ParkWire | undefined]) => refuseLoudly(await snoozeCore(ctx, userId, decisionId, until, park)), // until null and no thing brings it back
  // A person takes a pass or an escalation back: the decision is routed as its session would route it now.
  unassignDecision: async (ctx, userId, [decisionId]: [string]) => refuseLoudly(await unassignCore(ctx, userId, decisionId)),
  // Who decides for which areas, from the map "Change areas" previewed; and Share out's previewed moves (decisionAreas.ts, decisionShareOut.ts).
  applyDecisionAreas: async (ctx, userId, [teamId, map]: [string, AreaAssignment[]]) => applyAreasCore(ctx, userId, teamId as Id<"teams">, map),
  shareOutDecisions: async (ctx, userId, [teamId, moves]: [string, Array<{ decision_id: string; to: string }>]) => shareOutCore(ctx, userId, teamId as Id<"teams">, moves),
  // A decision's team thread (decisionThread.ts) and each reader's re-explain (decisionReexplain.ts).
  ...DECISION_THREAD_SIDE_EFFECTS,
  ...REEXPLAIN_SIDE_EFFECTS,
  ...SESSION_TAG_SIDE_EFFECTS,
  // `/btw` in a conversation's composer (sideAnswers.ts): a pending row the cheap model answers, never sent to the agent.
  askSideQuestion: async (ctx, userId, [conversationId, question, clientId]: [string, string, string]) =>
    askSideQuestionCore(ctx as any, userId, { conversation_id: conversationId, question, client_id: clientId }),
  // A person's words to the session that answers a project's line (lineChat.ts),
  // refused the same way: returned, never thrown.
  sendLineChat: async (ctx, userId, [projectId, text, clientId, graph, focus]: [string, string, string, string | null, string | null]) =>
    sendLineChatCore(ctx, userId, { project_id: projectId, text, client_id: clientId, graph, focus }),
  // A session's goal (sessionGoals.ts): /goal and the pill's controls. The
  // store paints first; a refusal throws, so the write rolls back whole and
  // the client's permanent-refusal path takes the paint back and says why.
  setSessionGoal: async (ctx, userId, [conversationId, objective, clientKey]: [string, string, string]) =>
    performSetGoal(ctx as any, userId, conversationId, objective, clientKey),
  pauseSessionGoal: async (ctx, userId, [conversationId]: [string]) => performGoalControl(ctx as any, userId, conversationId, "pause"),
  resumeSessionGoal: async (ctx, userId, [conversationId]: [string]) => performGoalControl(ctx as any, userId, conversationId, "resume"),
  clearSessionGoal: async (ctx, userId, [conversationId]: [string]) => performGoalControl(ctx as any, userId, conversationId, "clear"),
  reorderStack: async (ctx, userId, [stackId, decisionIds]: [string, string[]]) =>
    reorderStackCore(ctx, userId, stackId, decisionIds as Id<"session_decisions">[]),
  removeFromStack: async (ctx, userId, [stackId, decisionId]: [string, string]) => removeFromStackCore(ctx, userId, stackId, decisionId),
  setStackPolicy: async (ctx, _userId, [stackId, args]: [string, Record<string, any>]) => ctx.runMutation!((api as any).decisionStacks.setStackPolicy, { stack: stackId, ...args }),
  // A session's flow saved to the library (flowLibrary.save, the /flows "Used in sessions" shelf).
  saveSessionFlow: async (ctx, _userId, [id, opts]: [string, { slug?: string; label?: string; variant_of?: string }]) => ctx.runMutation!((api as any).flowLibrary.save, { id, ...opts }),
  createStackWith: async (ctx, userId, [input]: [{ title: string; decision_ids: string[]; team_id?: string; client_key?: string }]) =>
    createStackWithCore(ctx, userId, {
      title: input.title,
      decision_ids: input.decision_ids,
      team_id: input.team_id as Id<"teams"> | undefined,
      client_key: input.client_key,
    }),
  // Org roles (docs/architecture/org-roles.md S5/S6). The web patches the
  // `orgTree` store singleton optimistically; that snapshot is not a dispatch
  // table, so these named effects are the only server write. The functions
  // live in orgRoles.ts; `api` is widened so this file compiles before that
  // module exists in a given checkout.
  // One reparent path (org-staffing.md S11): the chart drag AND the ownership
  // menu (take ownership, add or remove an owner, move to a role) both reach
  // the core through here. `target` carries the owner-set arithmetic
  // ({ owners, mode }) or a role; `note` rides the reparent into the line the
  // session and role are told.
  // The owners menu's Save, take it over and Add me (the session_owners
  // model): through the public applyOwnersChange, so its argument validator
  // checks every field and its notifications fire, in this transaction.
  // Acking a handoff: stamps the viewer's owner row seen. A no-op for a
  // non-owner, or an id the server cannot resolve (an optimistic stub).
  clearAssignedPing: async (ctx, _userId, [conversationId]: [string]) =>
    ctx.runMutation!((api as any).sessionOwnership.ackSessionAssignment, { session_id: conversationId }),
  applySessionOwners: async (ctx, _userId, [conversationId, change]: [string, unknown]) =>
    ctx.runMutation!((api as any).sessionOwnership.applyOwnersChange, ownersChangeArgs(conversationId, change)),
  reparentOrgSession: async (ctx, _userId, [conversationId, target, opts]: [string, any, { note?: string; from_session?: string } | undefined]) => {
    return await ctx.runMutation!((api as any).orgRoles.reparentSession, {
      conversation_id: conversationId,
      target,
      ...(opts?.note ? { note: opts.note } : {}),
      ...(opts?.from_session ? { from_session: opts.from_session } : {}),
    });
  },
  reparentOrgRole: async (ctx, _userId, [roleId, reportsTo, note]: [string, any, string | undefined]) => {
    return await ctx.runMutation!((api as any).orgRoles.reparent, { role_id: roleId, reports_to: reportsTo, ...(note ? { note } : {}) });
  },
  // A person reports to a person (orgPeople.ts); null lets them report to nobody.
  // `to` is the whole list of managers (org-people.md P3); a bare id or null is the one-person shape queued before it.
  // Who reports to a team role (org-people.md P3): written into each person's managers by orgRoles.performSetReports.
  setRolePeople: async (ctx, _userId, [_teamId, roleId, userIds]: [string, string, string[]]) => ctx.runMutation!((api as any).orgRoles.setReports, { role_id: roleId, set: userIds }),
  reparentOrgPerson: async (ctx, _userId, [teamId, userId, to]: [string, string, Array<{ kind: "user"; user_id: string } | { kind: "role"; role_id: string }> | string | null]) =>
    ctx.runMutation!((api as any).orgPeople.reparentPerson, { team_id: teamId, user_id: userId, ...(Array.isArray(to) ? { managers: to } : { reports_to_user_id: to }) }),
  // Everyone a role reports to, the drawn line first (orgRoles.setManagers, org-people.md P3).
  setOrgRoleManagers: async (ctx, _userId, [roleId, managers]: [string, Array<{ kind: "user"; user_id: string } | { kind: "role"; role_id: string }>]) =>
    ctx.runMutation!((api as any).orgRoles.setManagers, { role_id: roleId, managers }),
  // A person's profile (orgPeople.setProfile, org-people.md P4); the store paints it first.
  setOrgPersonProfile: async (ctx, _userId, [teamId, userId, patch]: [string, string, { title?: string; focus?: string; labels?: string[]; about?: string }]) =>
    ctx.runMutation!((api as any).orgPeople.setProfile, { team_id: teamId, user_id: userId, ...patch }),
  createOrgRole: async (ctx, _userId, [input]: [any]) => {
    // The hire form (org-init.md O3) creates and provisions in one gesture and
    // may set caps; the plain add-a-role path passes neither. Caps have their
    // own human-only mutation, so they ride a second call.
    const role = await ctx.runMutation!((api as any).orgRoles.create, {
      name: input.name,
      handle: input.handle,
      ...(input.team_id ? { team_id: input.team_id } : {}),
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.reports_to ? { reports_to: input.reports_to } : {}),
      ...(input.charter ? { charter: input.charter } : {}),
      // Standing or program (S10) and the face (S13) ride the create.
      ...(input.tenure ? { tenure: input.tenure } : {}),
      ...(input.avatar ? { avatar: input.avatar } : {}),
      ...(input.provision ? { provision: true, project_path: input.project_path } : {}),
      ...(input.adopt_conversation_id ? { adopt_conversation_id: input.adopt_conversation_id } : {}),
      // The person's one edit on a hire with projects (R1).
      ...(input.leave_sessions ? { leave_sessions: true } : {}),
    });
    if (input.caps && role?._id) {
      await ctx.runMutation!((api as any).orgRoles.setCaps, { role_id: String(role._id), hands: input.caps.hands_per_day, wakes: input.caps.wakes_per_day, tokens: input.caps.tokens_per_day });
    }
    return role;
  },
  // `opts.leave_sessions` is the person's one edit on a scope that gains refs
  // (R1): the scope lands and the sessions in it stay with their owner.
  updateOrgRole: async (ctx, _userId, [roleId, fields, opts]: [string, any, { leave_sessions?: boolean } | undefined]) => {
    // A pause or resume is the standing agent's (org-roles-standing.md T4):
    // hands get their interrupt and held wakes flush, which a bare status
    // patch would skip. The switch and the limits have their own human-only mutations.
    if (fields.status === "paused") await ctx.runMutation!((api as any).orgRoles.pause, { role_id: roleId });
    else if (fields.status === "active") await ctx.runMutation!((api as any).orgRoles.resume, { role_id: roleId });
    if (fields.starts_on_its_own !== undefined) await ctx.runMutation!((api as any).orgRoles.setTrust, { role_id: roleId, on: !!fields.starts_on_its_own });
    else if (fields.trust !== undefined) await ctx.runMutation!((api as any).orgRoles.setTrust, { role_id: roleId, trust: fields.trust });
    if (fields.caps !== undefined) {
      await ctx.runMutation!((api as any).orgRoles.setCaps, { role_id: roleId, hands: fields.caps.hands_per_day, wakes: fields.caps.wakes_per_day, tokens: fields.caps.tokens_per_day, cards: fields.caps.cards, line_on: fields.caps.line_on });
    }
    // Who reports to the role (org-roles-run-work.md R6): the tab wrote the
    // whole list, and the mutation takes the difference against its own row.
    if (fields.reports_user_ids !== undefined) await ctx.runMutation!((api as any).orgRoles.setReports, { role_id: roleId, set: fields.reports_user_ids });
    // Leeway to hire: human only, through its own mutation.
    if (fields.hires_freely !== undefined) await ctx.runMutation!((api as any).orgRoles.setHiresFreely, { role_id: roleId, on: !!fields.hires_freely });
    // Containment: off by default, human only, through its own mutation.
    if (fields.keeps_reports_inside !== undefined) await ctx.runMutation!((api as any).orgRoles.setKeepsReportsInside, { role_id: roleId, on: !!fields.keeps_reports_inside });
    if (fields.stays_put !== undefined) await ctx.runMutation!((api as any).roleFailover.setStaysPut, { role_id: roleId, on: !!fields.stays_put });
    const rest: Record<string, any> = { ...fields };
    delete rest.stays_put; delete rest.trust; delete rest.starts_on_its_own; delete rest.caps; delete rest.reports_user_ids; delete rest.hires_freely; delete rest.keeps_reports_inside;
    if (rest.status === "paused" || rest.status === "active") delete rest.status;
    // tenure (S10) and avatar (S13) go through the plain update.
    if (!["name", "handle", "scope", "charter", "status", "tenure", "avatar"].some((k) => rest[k] !== undefined)) return null;
    fields = rest;
    return await ctx.runMutation!((api as any).orgRoles.update, {
      role_id: roleId,
      ...(fields.name !== undefined ? { name: fields.name } : {}),
      ...(fields.handle !== undefined ? { handle: fields.handle } : {}),
      ...(fields.scope !== undefined ? { scope: fields.scope, ...(opts?.leave_sessions ? { leave_sessions: true } : {}) } : {}),
      ...(fields.charter !== undefined ? { charter: fields.charter } : {}),
      ...(fields.status !== undefined ? { status: fields.status } : {}),
      ...(fields.tenure !== undefined ? { tenure: fields.tenure } : {}),
      ...(fields.avatar !== undefined ? { avatar: fields.avatar } : {}),
    });
  },
  // The scope's line (the-line.md L2): human only, logged, wakes the role.
  // A standing agent's clean chat (anchors.setCleanChat): its thread and its opening.
  setAnchorCleanChat: async (ctx, _userId, [anchorId, on]: [string, boolean]) => {
    return await ctx.runMutation!((api as any).anchors.setCleanChat, { anchor_id: anchorId, on });
  },
  setRoleLine: async (ctx, _userId, [roleId, slug]: [string, string]) => {
    return await ctx.runMutation!((api as any).orgRoles.setLine, { role_id: roleId, slug });
  },
  // A project's customized line (plan pl-838): the whole workflow by slug.
  // `create` (the fork) refuses a slug that already has a row, so a page that
  // has not seen the fork yet can never write the shipped stations over it.
  saveLineWorkflow: async (ctx, _userId, [wf, opts]: [{ slug: string; name: string; goal?: string; source?: string; nodes: any[]; edges: any[] }, { create?: boolean } | undefined]) => {
    const { slug, name, goal, source, nodes, edges } = wf;
    return await ctx.runMutation!((api as any).workflows.webUpsert, { slug, name, goal, source, nodes, edges, ...(opts?.create ? { create_only: true } : {}) });
  },
  // Stop customizing: the fork goes, roles on it having moved back first.
  removeLineWorkflow: async (ctx, _userId, [slug]: [string]) => {
    return await ctx.runMutation!((api as any).workflows.webRemove, { slug });
  },
  // A trial card answered on /trial (lineTrial.ts): the paused run reads it.
  // A cast-driven tab's answer (result.agent) is recorded as a stand-in.
  trialAnswer: async (ctx, _userId, [cardId, key, note]: [string, string, string | null | undefined], result?: { agent?: boolean }) => {
    if (!(ctx.db as any).normalizeId("trial_cards", cardId)) return null;
    return await ctx.runMutation!((api as any).lineTrial.answer, { card: cardId, key, ...(note ? { note } : {}), ...(result?.agent ? { agent: true } : {}) });
  },
  // A failed trial run, run again on /trial (lineTrial.rerun): its daemon starts it on a fresh branch.
  // `newApproach`: the stopped station's approach did not work, and the rerun asks for a different one.
  trialRerun: async (ctx, _userId, [taskId, newApproach]: [string, boolean?]) => {
    if (!(ctx.db as any).normalizeId("tasks", taskId)) return null;
    return await ctx.runMutation!((api as any).lineTrial.rerun, { task: taskId, ...(newApproach ? { new_approach: true } : {}) });
  },
  // A stopped trial run's problem closed on /trial (lineTrial.closeStopped): it drops, its findings retire with it.
  trialClose: async (ctx, _userId, [taskId]: [string]) => {
    if (!(ctx.db as any).normalizeId("tasks", taskId)) return null;
    return await ctx.runMutation!((api as any).lineTrial.closeStopped, { task: taskId });
  },
  // /trial's "Raise the limits…" (lineTrial.raiseLimits): the trial's dispatcher may start runs again.
  trialRaiseLimits: async (ctx, _userId, [projectId, maxRuns, capUsd]: [string, number, number]) => {
    if (!(ctx.db as any).normalizeId("projects", projectId)) return null;
    return await ctx.runMutation!((api as any).lineTrial.raiseLimits, { project: projectId, max_runs: maxRuns, cap_usd: capUsd });
  },
  // "Re-ask" on a run paused where no answer can land (lineActions
  // reaskOnRunMachineCore): its machine asks the run again. From the trial's
  // pane by problem, and from a decision's own page by decision.
  trialReask: async (ctx, userId, [taskId]: [string]) => {
    if (!(ctx.db as any).normalizeId("tasks", taskId)) return null;
    return await reaskOnRunMachineCore(ctx, userId, taskId);
  },
  reaskDecision: async (ctx, userId, [decisionId]: [string]) => {
    if (!(ctx.db as any).normalizeId("session_decisions", decisionId)) return null;
    return await reaskDecisionCore(ctx, userId, decisionId as Id<"session_decisions">);
  },
  // A person's verdict on one decision a line step made (line-workspace.md
  // LW4); null takes it back. The label lands where the run lives.
  labelDecision: async (ctx, _userId, [runId, nodeId, verdict, note]: [string, string, "right" | "wrong" | null, string | null | undefined]) => {
    if (!(ctx.db as any).normalizeId("workflow_runs", runId) && !(ctx.db as any).normalizeId("signals", runId)) return null;
    return await ctx.runMutation!((api as any).lineWorkspace.label, { run_id: runId, node_id: nodeId, verdict, ...(note ? { note } : {}) });
  },
  // A role following a chat channel (agent-channels.md C1). orgChannels
  // resolves the role by short id or handle and checks the admin grant.
  followOrgChannel: async (ctx, _userId, [roleShortId, channelId, follow]: [string, string, boolean]) => {
    if (!isServerId(channelId)) return;
    return await ctx.runMutation!((api as any).orgChannels[follow ? "follow" : "unfollow"], {
      role: roleShortId,
      channel: channelId,
    });
  },
  retireOrgRole: async (ctx, _userId, [roleId, standingSession]: [string, "keep" | "retire" | undefined]) => {
    // S16: what becomes of the seat's standing agent. Absent lets the server
    // choose (keep for the head of people, retire for any other seat).
    return await ctx.runMutation!((api as any).orgRoles.retire, { role_id: roleId, ...(standingSession ? { standing_session: standingSession } : {}) });
  },
  // Staffing (org-staffing.md S4/S6). The web pushes a role stub for the
  // head of people and flips a proposal's changes to accepted on the draft;
  // these are the server writes those rows reconcile against.
  staffHeadOfPeople: async (ctx, _userId, [input]: [any]) => {
    return await ctx.runMutation!((api as any).orgRoles.staff, {
      ...(input.team_id ? { team_id: input.team_id } : {}),
      ...(input.adopt_conversation_id ? { adopt_conversation_id: input.adopt_conversation_id } : {}),
      ...(input.project_path ? { project_path: input.project_path } : {}),
      // S16: seat the existing standing agent (default) or start a fresh one.
      ...(input.seat ? { seat: input.seat } : {}),
    });
  },
  // The Executive Assistant (org-staffing.md S30): the person's right hand.
  hireExecutiveAssistant: async (ctx, _userId, [input]: [any]) => {
    return await ctx.runMutation!((api as any).orgRoles.hireAssistant, {
      reach: input.reach,
      ...(input.personal ? { personal: true } : {}),
      ...(input.given_name ? { given_name: input.given_name } : {}),
      ...(input.handle ? { handle: input.handle } : {}),
      ...(input.avatar ? { avatar: input.avatar } : {}),
      ...(input.project_path ? { project_path: input.project_path } : {}),
      ...(input.adopt_conversation_id ? { adopt_conversation_id: input.adopt_conversation_id } : {}),
    });
  },
  // Org gestures the server shapes (orgSlice OrgServerVerbs): each runs the
  // mutation the page used to call itself, and returns its result.
  splitOrgRole: async (ctx, _userId, [args]: [{ role_id: string; halves: { name: string; handle: string; refs: string[] }[]; standing_session: "keep" | "retire" }]) => {
    return await ctx.runMutation!((api as any).orgSplit.split, { role_id: args.role_id, halves: args.halves, standing_session: args.standing_session });
  },
  settleOrgHandoff: async (ctx, _userId, [roleId, how]: [string, "run" | "close"]) => {
    return await ctx.runMutation!((api as any).orgHandoff.settle, { role_id: roleId, how });
  },
  setOrgLineMerge: async (ctx, _userId, [roleId, on, perDay, rate]: [string, boolean, number | undefined, { bar: number; min: number } | null | undefined]) => {
    return await ctx.runMutation!((api as any).orgLineMerge.setLineMerge, { role_id: roleId, on, ...(perDay !== undefined && perDay !== null ? { per_day: perDay } : {}), ...(rate !== undefined ? { rate } : {}) });
  },
  resetOrg: async (ctx, _userId, [teamId]: [string | undefined]) => {
    return await ctx.runMutation!((api as any).orgRoles.reset, teamId ? { team_id: teamId } : {});
  },
  provisionOrgRole: async (ctx, _userId, [roleId]: [string]) => {
    return await ctx.runMutation!((api as any).orgRoles.provision, { role_id: roleId });
  },
  ...ROLE_FAILOVER_SIDE_EFFECTS,
  markOrgTemplateSetup: async (ctx, _userId, [instanceKey, id, status]: [string, string, "done" | "open" | "skipped"]) => {
    return await ctx.runMutation!((api as any).orgTemplates.setup, { instance_key: instanceKey, id, status });
  },
  answerOrgTemplateInput: async (ctx, _userId, [instanceKey, key, value]: [string, string, string]) => {
    return await ctx.runMutation!((api as any).orgTemplates.answer, { instance_key: instanceKey, key, value });
  },
  activateOrgTemplateRoutine: async (ctx, _userId, [taskId]: [string]) => {
    return await ctx.runMutation!((api as any).orgTemplates.activateRoutine, { task_id: taskId });
  },
  requestOrgTemplateBind: async (ctx, _userId, [instanceKey, secrets, deviceId]: [string, any[], string | undefined]) => {
    return await ctx.runMutation!((api as any).orgTemplates.requestBind, { instance_key: instanceKey, secrets, ...(deviceId ? { device_id: deviceId } : {}) });
  },
  setOrgTemplateLearning: async (ctx, _userId, [teamId, enabled]: [string | undefined, boolean]) => {
    return await ctx.runMutation!((api as any).orgTemplateLearning.setLearning, { ...(teamId ? { team_id: teamId } : {}), enabled });
  },
  // Withdraw (S4 supersession: the person takes the replaced proposal down;
  // the human gate on the mutation is what allows it).
  withdrawOrgProposal: async (ctx, _userId, [proposalRef]: [string]) => {
    return await ctx.runMutation!((api as any).orgProposals.withdraw, { proposal: proposalRef });
  },
  // A person's answers to a proposal, sent together (org-staffing.md S39):
  // approve, reject or a note per card, applied and kept by the mutation. The
  // store's items carry change ids for its own rows; the mutation reads seqs.
  // `say` is for a surface with no composer: the mutation writes the answers
  // into the proposal's thread as one message under the given client id.
  replyOnOrgProposal: async (ctx, _userId, [proposalId, items, seen, opts]: [string, Array<{ verdict: "approve" | "reject" | "note"; seqs: number[]; text?: string; change_ids?: string[] }>, { revised_at: number; seqs?: number[] } | undefined, { leave_sessions?: boolean; say?: { thread?: string; body?: string; client_id?: string } } | undefined]) => {
    return await ctx.runMutation!((api as any).orgProposals.reply, {
      proposal: proposalId,
      items: items.map((i) => ({ verdict: i.verdict, seqs: i.seqs, ...(i.change_ids?.length ? { change_ids: i.change_ids } : {}), ...(i.text ? { text: i.text } : {}) })),
      ...(seen ? { seen } : {}),
      ...(opts?.leave_sessions ? { leave_sessions: true } : {}),
      ...(opts?.say ? { say: { ...(opts.say.body ? { body: opts.say.body } : {}), ...(opts.say.client_id ? { client_id: opts.say.client_id } : {}) } } : {}),
    });
  },
  // Take an entry of the org record back, or apply it again (org-staffing.md
  // S21). `with` names the later entries the preview said go with it: the
  // mutation undoes them together or refuses the gesture. Human only; the
  // mutation's own gate is what refuses a session.
  undoOrgChange: async (ctx, _userId, [batch, opts]: [string, { with?: string[] } | undefined]) => {
    return await ctx.runMutation!((api as any).orgChanges.undo, { batch, ...(opts?.with?.length ? { with: opts.with } : {}) });
  },
  redoOrgChange: async (ctx, _userId, [batch, opts]: [string, { with?: string[] } | undefined]) => {
    return await ctx.runMutation!((api as any).orgChanges.redo, { batch, ...(opts?.with?.length ? { with: opts.with } : {}) });
  },
  // Capability bindings ride dispatch as NAMED side effects, never as generic
  // table patches: applyPatches drops any table missing from TABLE_CONFIG with
  // no error, so a generic patch to capability_bindings would silently not
  // stick. Both call the one exported upsert, so the optimistic path and the
  // CLI mutation cannot diverge on the upsert key.
  setCapabilityBinding: async (ctx, userId, [opts]: [any]) => {
    return await upsertBinding(ctx, userId as unknown as string, {
      capability_slug: opts.capability_slug,
      scope_kind: opts.scope_kind,
      scope_key: opts.scope_key ?? "",
      enabled: !!opts.enabled,
      config: opts.config,
      client_filter: opts.client_filter,
      client_key: opts.client_key,
      team_id: opts.team_id,
    });
  },
  // The kit (teamKit.ts). Share asks the machine that holds the item to
  // upload it; the stub row the store wrote is superseded by slug.
  shareToKit: async (ctx, _userId, [opts]: [any]) => {
    return await ctx.runMutation!((api as any).teamKit.requestTeamKitPublish, {
      device_id: opts.device_id,
      kind: opts.kind,
      name: opts.name,
      ...(opts.team_id ? { team_id: opts.team_id } : {}),
      ...(opts.client_key ? { client_key: opts.client_key } : {}),
    });
  },
  removeKitItem: async (ctx, _userId, [itemId]: [string]) => {
    if (!itemId || itemId.startsWith("tk_")) return null;
    return await ctx.runMutation!((api as any).teamKit.removeItem, { item_id: itemId });
  },
  adoptKitItem: async (ctx, _userId, [opts]: [any]) => {
    return await ctx.runMutation!((api as any).teamKit.adoptKitItem, {
      device_id: opts.device_id,
      slug: opts.slug,
      hash: opts.hash,
    });
  },
  grantKitConsent: async (ctx, _userId, [opts]: [any]) => {
    return await ctx.runMutation!((api as any).teamKit.grantConsent, {
      device_id: opts.device_id,
      slug: opts.slug,
      hash: opts.hash,
    });
  },
  createCapabilityBinding: async (ctx, userId, [opts]: [any]) => {
    return await upsertBinding(ctx, userId as unknown as string, {
      capability_slug: opts.capability_slug,
      scope_kind: opts.scope_kind,
      scope_key: opts.scope_key ?? "",
      enabled: opts.enabled !== false,
      config: opts.config,
      client_filter: opts.client_filter,
      client_key: opts.client_key,
      team_id: opts.team_id,
    });
  },
  flushResolvedSessionFields: async (
    ctx,
    userId,
    [conversationId, fields]: [string, Record<string, any>],
  ) => {
    // Reuse the generic conversation patch gate so ownership, immutable fields,
    // null tombstones, and secondary-owner rules stay identical to ordinary
    // local-first patches. The named action exists solely to make the
    // stub→real flush durable in the legacy outbox.
    await applyPatches(ctx, userId, {
      conversations: { [conversationId]: fields || {} },
    }, { cause: "web:flushResolvedSessionFields" });
  },

  applyUndoPatches: async (
    ctx,
    userId,
    [patches]: [Record<string, Record<string, Record<string, any>>>],
  ) => {
    // Undo values use the same allowlists, ownership checks, immutable-field
    // filtering, and null-tombstone semantics as ordinary optimistic patches.
    await applyPatches(ctx, userId, patches || {}, { cause: "web:applyUndoPatches" });
  },

  updateClientUI: async (ctx, userId, _args, result) => {
    if (!result || typeof result !== "object" || Array.isArray(result)) return;
    // `result` is the exact client-stamped partial. Replaying it preserves LWW
    // time and still lands when the local value was already equal (and thus
    // action() generated no automatic patch).
    await applyPatches(ctx, userId, {
      client_state: { _: { ui: result as Record<string, any> } },
    });
  },

  saveView: async (ctx, userId, _args, result) => {
    if (!Array.isArray(result)) return;
    await applyPatches(ctx, userId, {
      client_state: { _: { ui: { saved_views: result } } },
    });
  },

  deleteView: async (ctx, userId, _args, result) => {
    if (!Array.isArray(result)) return;
    await applyPatches(ctx, userId, {
      client_state: { _: { ui: { saved_views: result } } },
    });
  },

  updateClientLayout: async (
    ctx,
    userId,
    [key, value]: [string, any],
  ) => {
    if (typeof key !== "string" || !key) return;
    await applyPatches(ctx, userId, {
      client_state: { _: { layouts: { [key]: value } } },
    });
  },

  persistClientTips: async (
    ctx,
    userId,
    [partial]: [Record<string, any>],
  ) => {
    // `_inlineSuppressed` is deliberately removed by the client wrapper. Build
    // the singleton patch here so its exact local update can remain one sync()
    // while this cross-device subset still rides a named durable action.
    await applyPatches(ctx, userId, {
      client_state: { _: { tips: partial || {} } },
    });
  },

  clearDraftFinal: async (ctx, userId, [conversationId]: [string]) => {
    if (typeof conversationId !== "string" || !conversationId) return;
    await applyPatches(ctx, userId, {
      client_state: { _: { drafts: { [conversationId]: null } } },
    });
    // The conversation row is the draft's second durable home (mobile persists
    // straight to conversations.draft_message). Clear it here too, so a send
    // doesn't depend on a fire-and-forget patchConversation that a live push
    // can race — or that throws outright on a session the user doesn't own.
    const convId = ctx.db.normalizeId("conversations", conversationId);
    const conv = convId ? await ctx.db.get(convId) : null;
    if (conv && conv.user_id === userId && conv.draft_message != null) {
      await ctx.db.patch(conv._id, { draft_message: undefined });
    }
  },

  switchProject: async (ctx, userId, [convId, path]: [string, string]) => {
    const conv = await ctx.db.get(convId as Id<"conversations">);
    if (!conv || conv.user_id !== userId) throw new Error("Not authorized");
    await ctx.db.patch(convId as Id<"conversations">, {
      project_path: path,
      git_root: path,
    });
    const now = Date.now();
    await killUnlessQueued(ctx, userId, conv, "web:switchProject", now);
    const daemonType = fromConvexAgentType(conv.agent_type);
    await enqueueStartSession(ctx, userId, {
      conversationId: convId as Id<"conversations">,
      agentType: daemonType,
      projectPath: path,
      gitRoot: path,
      createdAt: now + 1,
    });
  },

  createSession: async (ctx, userId, [opts]: [{ agent_type?: string; project_path?: string; git_root?: string; session_id?: string; linked_object?: { type: string; id: string }; model?: string; effort?: string; isolated?: boolean; worktree_name?: string; stable_mode?: string; stable_exclude?: string[]; target_device_id?: string; target_picked?: boolean; target_pool?: { team: string; name: string }; cloud_device_id?: string; cloud_workspace?: string; cloud_start_from?: string; agent_definition?: string; claude_profile?: string; codex_profile?: string; opencode_profile?: string; private?: boolean; no_memory?: boolean; team?: boolean; team_visibility?: string; first_message?: string; first_message_client_id?: string; project_id?: string; project_default?: boolean; new_project?: { title: string; client_key?: string; description?: string; team_id?: string }; priority?: string; /** Ignored: a tab from before milestones went still sends them (pl-1199). */ priority_step?: string; plan?: string; /** Started to do the linked task (SessionStart). */ task_start?: boolean; /** Started as the priority's orchestrator, from its goal line (SessionStart). */ orchestrator?: boolean; fire_and_forget?: boolean; first_message_images?: string[] }]) => {
    // Whether it becomes the orchestrator or an ordinary session (orchestratorOpts), it has no folder and goes to the always-on host.
    const homeOk = !!opts.orchestrator;
    const orchestrates = opts.orchestrator ? await orchestratorStart(ctx, userId, opts.priority) : null;
    if (opts.orchestrator) opts = await orchestratorOpts(ctx, userId, opts);
    // Fire and forget: this same create, out of sight, with the request as its first turn (spawn.ts).
    if (opts.fire_and_forget && !isHostedAgentType(opts.agent_type)) return await createFireAndForget(ctx, userId, opts, (rest) => SIDE_EFFECTS.createSession(ctx, userId, [rest]));
    // A hosted conversation (the simple lane's assistant) runs in this
    // backend: no device, no daemon command. Its start queues the first
    // message in the same transaction, idempotent on session_id like below.
    const handThread = opts.linked_object?.type === "chat_thread" ? opts.linked_object.id : null;
    // Cast for a person with a cast machine: the same start, as a pi session
    // on their own cloud machine (castMachines.ts) instead of in this backend.
    const onCastMachine = isHostedAgentType(opts.agent_type) && castMachinesEnabledFor(userId);
    if (onCastMachine) opts = { ...opts, agent_type: "pi", target_device_id: undefined, cloud_device_id: undefined };
    if (handThread && isHostedAgentType(opts.agent_type)) throw new Error("A thread can only be handed to an agent on a machine");
    refuseHostedClaudeProfile(opts);
    if (isHostedAgentType(opts.agent_type)) {
      const started = await startHostedConversationFor(ctx as any, userId, {
        session_id: opts.session_id,
        firstMessage: opts.first_message,
        first_message_client_id: opts.first_message_client_id,
      });
      // A hosted session started for a task or doc (a compose link, a context
      // chat) is linked to it the same way a machine session is below.
      if (opts.linked_object?.id) {
        await linkConversationToObject(ctx, userId, opts.linked_object.type, opts.linked_object.id, started.conversation_id);
        // Born bound to a task a lead owns: the lead's, as below (S35).
        if (opts.linked_object.type === "task") {
          await (ctx as any).scheduler?.runAfter(0, internal.sessionOwnership.reconcileHold, { conversation_id: started.conversation_id });
        }
      }
      // A replayed create (the outbox re-firing) links nothing again.
      if (started.created) await linkStartedSession(ctx, userId, started.conversation_id, opts);
      return started.conversation_id;
    }
    const sessionId = opts.session_id || crypto.randomUUID();
    // Dispatch args are v.any(): the mode and the seed choice are normalised at the boundary.
    const cloudWorkspace = normalizeCloudWorkspace(opts.cloud_workspace);
    const cloudStartFrom = effectiveStartFrom(cloudWorkspace, opts.cloud_start_from, undefined);
    // Idempotent on (user, session_id). The optimistic web client keys a New
    // Session by a client-minted stub id and passes it as session_id, then
    // waits for this conversation to sync back and supersede the stub. That
    // create can legitimately arrive more than once for the same session_id:
    // the dispatch outbox re-fires across reloads (MAX_OUTBOX_BOOT_ATTEMPTS),
    // and the client's stuck-stub heal re-issues it when the first attempt was
    // given up. Returning the existing row instead of inserting a duplicate
    // avoids stranding twin conversations (the fork-resume doppelganger class)
    // and is what makes client-side re-create safe. Skips the rate limit too —
    // reviving an already-created session shouldn't count against the quota.
    if (opts.session_id) {
      const existing = await findConversationBySessionReference(ctx, sessionId, userId)
        ?? await findAgentBoxSessionCreatedBy(ctx, sessionId, userId);
      if (existing) {
        // Older ContextChat created first and linked in a second dispatch. If
        // that follow-up was lost, an idempotent replay must repair the source
        // relation instead of returning before it has a chance to converge.
        if (opts.linked_object?.id && !handThread) {
          await linkConversationToObject(
            ctx,
            userId,
            opts.linked_object.type,
            opts.linked_object.id,
            existing._id,
          );
        }
        return existing._id;
      }
    }
    await checkRateLimit(ctx as any, userId, "createConversation");
    const handFacts = handThread ? await handableThread(ctx as any, userId, handThread) : null;
    const handChannel = handFacts?.channel ?? null;
    if (handFacts) {
      await assertMayBind(ctx as any, userId, handFacts.root);
      if (handIsPrivate(handFacts.channel)) opts = { ...opts, private: true };
    }
    const now = Date.now();
    // The compose bar's "as <definition>" pick: the definition's client, model
    // and effort fill whatever the row left unset, and the rest of it (tools,
    // prompt, mode, worktree) rides the start command to the daemon.
    const asDef = await resolveSpawnDefinition(ctx, userId, opts.agent_definition, {
      agentType: opts.agent_type,
      model: opts.model,
      effort: opts.effort,
      isolated: opts.isolated,
    });
    if (asDef.definition) {
      opts = { ...opts, agent_type: asDef.agentType ?? opts.agent_type, model: asDef.model, effort: asDef.effort, isolated: asDef.isolated };
    }
    if (handThread && isHostedAgentType(opts.agent_type)) throw new Error("A thread can only be handed to an agent on a machine");
    const agentType = (opts.agent_type || "claude_code") as ConvexAgentType;
    const runnerUserId = await sessionLaunchRunner(ctx, userId, opts.target_device_id);
    if (handChannel && handIsPrivate(handChannel) && String(runnerUserId) !== String(userId)) throw new Error("A thread from a private room can only run on your own machine");
    // "Run in the cloud" names one of the RUNNER's own wake-on-use hosts; an
    // agent box (runner ≠ caller) or a foreign/laptop device id is refused
    // before any row exists.
    if (opts.cloud_device_id) await resolveCloudDevice(ctx, runnerUserId, opts.cloud_device_id);
    // A Claude provider profile is refused here, before any row exists, or pins the create to its machine.
    const profiled = await opencodeProfileCreate(ctx, runnerUserId, fromConvexAgentType(agentType), await codexProfileCreate(ctx, runnerUserId, fromConvexAgentType(agentType), await claudeProfileCreate(ctx, runnerUserId, fromConvexAgentType(agentType), opts)));
    opts = profiled.opts;
    const mappings = await ctx.db
      .query("directory_team_mappings")
      .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
      .collect();

    // Resolve project_path from linked task (or its team mapping) before falling back to client-supplied path.
    let resolvedProjectPath = opts.project_path;
    let resolvedGitRoot = opts.git_root;
    let resolvedGitRemoteUrl: string | undefined = undefined;
    let linkedTask: any = null;
    if (opts.linked_object?.type === "task" && opts.linked_object.id) {
      try {
        linkedTask = await ctx.db.get(opts.linked_object.id as Id<"tasks">);
      } catch { linkedTask = null; }
      if (linkedTask) {
        if (!(await canAccessTask(ctx as any, userId, linkedTask))) {
          linkedTask = null;
        } else {
          // Resolve project_path/git_root/git_remote_url from the task. Shared
          // with tasks.assignToAgent so both task-launch paths route identically.
          const resolved = await resolveTaskGitContext(ctx, userId, linkedTask, mappings, {
            project_path: resolvedProjectPath,
            git_root: resolvedGitRoot,
          });
          resolvedProjectPath = resolved.project_path;
          resolvedGitRoot = resolved.git_root;
          resolvedGitRemoteUrl = resolved.git_remote_url;
        }
      }
    }
    const conversationPath = resolvedGitRoot || resolvedProjectPath;
    let { teamId: resolvedTeamId, isPrivate, autoShared } = resolveTeamForPath(
      mappings,
      conversationPath,
      linkedTask?.team_id
    );
    // Nest orchestration workers under their plan's creator session so they
    // don't clutter the top-level inbox. The plan is found via a linked task
    // or a directly-linked plan; resolveWorkerParentConversation only returns
    // a parent that the inbox will actually render the child under.
    // The row's plan is read later as the session's own (its handoff, its
    // log), so it is stored only when the person can open it.
    const askedPlan = linkedTask?.plan_id ?? (opts.linked_object?.type === "plan" ? opts.linked_object.id : undefined);
    const askedPlanId = askedPlan ? ctx.db.normalizeId("plans", String(askedPlan)) : null;
    const linkedPlan = askedPlanId ? await ctx.db.get(askedPlanId) : null;
    const workerPlanId: Id<"plans"> | undefined = linkedPlan && (await canAccessPlan(ctx as any, userId, linkedPlan)) ? linkedPlan._id : undefined;
    const parentConversationId = await resolveWorkerParentConversation(ctx, userId, workerPlanId, { task: linkedTask });

    // Born in the project its composer named (session-projects.md SP1). A
    // team project routes the session to its team when the folder names none;
    // who may read it still follows the folder (is_private below).
    // Started as a new project (the composer's Project toggle): the project is
    // made here, in the session's own transaction, in the workspace the
    // composer was in, and this session is its canonical one.
    const newProjectTeam = opts.new_project?.team_id && (await isTeamMember(ctx as any, userId, opts.new_project.team_id as Id<"teams">))
      ? (opts.new_project.team_id as Id<"teams">) : undefined;
    const newProjectId = opts.new_project?.title?.trim()
      ? await insertProject(ctx, userId, { title: opts.new_project.title.trim().slice(0, 120), client_key: opts.new_project.client_key, title_from_session: true, ...(opts.new_project.description?.trim() ? { description: opts.new_project.description.trim().slice(0, 2000) } : {}), ...(newProjectTeam ? { team_id: newProjectTeam } : {}) })
      : null;
    const project = newProjectId ? await ctx.db.get(newProjectId) : await readableProject(ctx, userId, opts.project_id);
    const projectId = project?._id ?? null;
    // No project named and nothing else placing the session: the person's repo link does (session-projects.md SP7).
    const linkPlacement = await placeByLinkOnCreate(ctx, userId, { project, parent: parentConversationId, task: linkedTask, plan: workerPlanId, folder: conversationPath, session: { git_remote_url: resolvedGitRemoteUrl, git_root: resolvedGitRoot, project_path: resolvedProjectPath, owner_device_id: opts.target_device_id ?? opts.cloud_device_id }, runner: runnerUserId });
    if (project?.team_id && !resolvedTeamId && (await isTeamMember(ctx as any, userId, project.team_id))) resolvedTeamId = project.team_id;
    // Started from a priority: where nothing the person set names a
    // team (no folder rule, no project or task team), the priority's
    // workspace routes the session, in place of a team guessed from nowhere.
    // A folder or project the person mapped to a team always wins, and
    // sharing is only ever what the folder rule or their own pick gives: a
    // Start never widens who reads a session. Where that leaves the session
    // outside the priority's workspace, the link is refused (linkSession) and
    // the composer says why (web lib/priorityStartLink).
    const startIn = await startWorkspace(ctx, userId, opts.priority);
    const mappedByPerson = !!matchDirectoryMapping(mappings, conversationPath) || !!project?.team_id || !!linkedTask?.team_id;
    if (startIn && !mappedByPerson) resolvedTeamId = startIn.team ?? undefined;
    if (handChannel && String(resolvedTeamId ?? "") !== String(handChannel.team_id)) opts = { ...opts, private: true };
    // Team (the composer's Personal | Team switch): a team session, owned by
    // everyone on the team and read whole by them, on the team buildShareUpdate
    // resolves. Behind the team's Team sessions feature. Personal sends nothing,
    // so the folder rule decides as it always has.
    let teamSession = false;
    if (opts.team && !opts.private) {
      const share = await buildCreationShare(ctx, { team_id: resolvedTeamId, git_root: resolvedGitRoot, project_path: resolvedProjectPath, git_remote_url: resolvedGitRemoteUrl }, userId);
      // Only where that team has Team sessions on: elsewhere the pick changes
      // nothing and the session starts as it always would.
      if (share.team_id && await canUseTeamSessions(ctx as any, share.team_id)) {
        resolvedTeamId = share.team_id;
        isPrivate = false;
        autoShared = false;
        teamSession = true;
      }
    }
    // What the team sees, picked in the composer (Hidden is `private` above):
    // Summary or Full shares it from the first write, on the team a Team pick
    // would land on, as a manual share the folder rule never revisits.
    const pickedVisibility = !opts.private && !teamSession && (opts.team_visibility === "summary" || opts.team_visibility === "full")
      ? opts.team_visibility : undefined;
    let sharedVisibility: "summary" | "full" | undefined;
    if (pickedVisibility) {
      const share = await buildCreationShare(ctx, { team_id: resolvedTeamId, git_root: resolvedGitRoot, project_path: resolvedProjectPath, git_remote_url: resolvedGitRemoteUrl }, userId);
      if (share.team_id) {
        resolvedTeamId = share.team_id;
        isPrivate = false;
        autoShared = false;
        sharedVisibility = pickedVisibility;
      }
    }
    if (opts.target_pool) resolvedTeamId = await poolSessionTeam(ctx, userId, { ...opts, target_pool: opts.target_pool }, { runner: runnerUserId, team: resolvedTeamId, mappings, folder: conversationPath });
    const conversationId = await ctx.db.insert("conversations", {
      runs_in_parent: false,
      user_id: runnerUserId,
      ...(runnerUserId !== userId ? { author_user_id: userId } : {}),
      team_id: resolvedTeamId,
      ...(projectId ? { project_id: projectId } : linkPlacement),
      ...profiled.fields,
      agent_type: agentType,
      session_id: sessionId,
      project_path: resolvedProjectPath,
      git_root: resolvedGitRoot,
      ...(resolvedGitRemoteUrl ? { git_remote_url: resolvedGitRemoteUrl } : {}),
      started_at: now,
      updated_at: now,
      message_count: 0,
      // A session about the person's own settings (the sharing agent) is kept
      // private from its first write, the way setPrivacy keeps one private:
      // no folder rule can share it.
      ...(opts.private
        ? { is_private: true, team_visibility: "private" as const }
        : { is_private: isPrivate, auto_shared: autoShared || undefined, ...(teamSession ? { team_visibility: "full" as const } : sharedVisibility ? { team_visibility: sharedVisibility } : {}) }),
      status: "active" as const,
      // Named from its first frame by what it is for, until the titler runs.
      ...provisionalTitle(opts.first_message, linkedTask?.title),
      ...(linkedTask ? { active_task_id: linkedTask._id } : {}),
      // Stamp the plan so the inbox can group plan workers even without a viable
      // parent session to nest under (the grouping fallback).
      ...(workerPlanId ? { active_plan_id: workerPlanId } : {}),
      ...(parentConversationId ? { parent_conversation_id: parentConversationId, is_subagent: true } : {}),
      ...(await noMemoryFor(ctx, opts.no_memory, parentConversationId)),
      // "Run in the cloud": park the row on the host before anything is queued.
      // The same pair createQuickSession stamps — the web's deferred create just
      // reaches this side effect instead of that mutation.
      ...(opts.cloud_device_id
        ? { owner_device_id: opts.cloud_device_id, cloud_placement: "pending" as const, cloud_workspace: cloudWorkspace, cloud_start_from: cloudStartFrom }
        : {}),
    });
    await ctx.db.patch(conversationId, { short_id: conversationId.toString().slice(0, 7) });
    await retainSessionCreator(ctx, conversationId, userId, runnerUserId);
    // A team session has no person owners: the team owns it.
    if (teamSession && resolvedTeamId) {
      await setSessionOwnerRows(ctx, conversationId, [], userId);
      await addSessionTeamOwnerRow(ctx, conversationId, resolvedTeamId, userId);
    }
    if (projectId && (opts.project_default || newProjectId)) await claimProjectDefaultSession(ctx, projectId, conversationId);
    // A session born bound to a task or plan a lead owns is the lead's (S35).
    if (linkedTask || workerPlanId) await (ctx as any).scheduler?.runAfter(0, internal.sessionOwnership.reconcileHold, { conversation_id: conversationId });

    // Context-launched sessions keep their source relation in the SAME
    // transaction as creation. A parked asyncAction has no later Promise result
    // for the client to hang a link continuation from, so post-create linking
    // would lose doc/plan context across an unwired window.
    if (opts.linked_object?.id && !handThread) {
      await linkConversationToObject(
        ctx,
        userId,
        opts.linked_object.type,
        opts.linked_object.id,
        conversationId,
      );
    }
    if (handThread) await handThreadToSession(ctx as any, userId, (await ctx.db.get(conversationId))!, handThread);
    // Started from a priority: mapped to it, after any task link, so the priority the person chose wins.
    if (orchestrates) await makeOrchestrator(ctx, orchestrates, (await ctx.db.get(conversationId))!, { named: true });
    else await linkStartedSession(ctx, userId, conversationId, opts);
    // Started to do the task (a composer opened on it), as spawnSessionForTask starts one: its issue hears a
    // session took it and its first message carries the brief (withStartBrief). A chat about the task is neither.
    const startedTask = opts.task_start ? linkedTask : null;
    if (startedTask) {
      await ctx.db.patch(conversationId, { task_start: true });
      await notePickupOnIssue(ctx, startedTask, conversationId);
    }

    const daemonType = fromConvexAgentType(agentType);
    // Per-session model/effort, stamped on the row and passed to the start: what the composer picked, else the
    // task's own execution hints on a start to do it (task-graph.md TG8).
    const launch = await stampLaunchModel(ctx, conversationId, agentType, { model: opts.model ?? startedTask?.model, effort: opts.effort ?? startedTask?.effort });
    // A cloud session starts nowhere yet: the browser cannot SSH, so an online
    // local daemon prepares the host (wake, refresh the checkout, acquire a
    // worktree) and then places the row, and placement is what enqueues the
    // start. Queuing start_session here would race that and route the session at
    // a host with no checkout to run in.
    if (opts.cloud_device_id) {
      if (cloudWorkspace === "shared") {
        // A busy checkout NEVER throws here: the outbox classifies a thrown
        // create as permanent and drops it, and the stub's self-heal would
        // re-issue the same refused create. The row stays parked with the
        // refusal as its session_error (visible on the card) and no
        // cloud_spawn — a pending shared row with an error holds nothing, so
        // it frees nothing it does not have; a later re-pick re-claims.
        const repo = resolvedGitRoot || resolvedProjectPath;
        const occupant = repo ? await findSharedCheckoutOccupant(ctx, runnerUserId, opts.cloud_device_id, { repoBasename: posixRepoBasename(repo) }) : null;
        if (occupant) {
          await ctx.db.patch(conversationId, {
            session_error: checkoutInUseMessage(occupant.cloud_checkout_path ?? occupant.project_path ?? repo!, occupant),
            updated_at: Date.now(),
          });
          return conversationId;
        }
      }
      const row = await ctx.db.get(conversationId);
      await parkOnCloudHost(ctx, runnerUserId, row, opts.cloud_device_id, {
        projectPath: resolvedProjectPath,
        gitRoot: resolvedGitRoot,
        workspace: cloudWorkspace,
        startFrom: cloudStartFrom, machineDefault: opts.target_pool ? "pool" : opts.target_picked === false,
      });
      return conversationId;
    }
    if (onCastMachine) {
      await startOnCastMachine(ctx as any, userId, conversationId);
      if (opts.first_message?.trim()) {
        await enqueuePendingMessage(ctx as any, await ctx.db.get(conversationId), userId, {
          content: opts.first_message, client_id: opts.first_message_client_id, human: true,
        });
      }
      return conversationId;
    }
    await enqueueStartSession(ctx, runnerUserId, {
      conversationId,
      agentType: daemonType,
      projectPath: resolvedProjectPath || resolvedGitRoot,
      gitRoot: resolvedGitRoot,
      createdAt: now,
      queueable: !(opts as any)[START_UNQUEUED],
      // The human behind the create: lets the chokepoint upgrade a dropdown
      // pick of the runner's own cloud host to placement (mobile has no cloud
      // toggle; it sends target_device_id alone).
      callerUserId: userId,
      // Isolated-worktree sessions: forward the launch flag so the daemon's
      // start_session creates the git worktree up front. This is the SAME path
      // reconfigureSession/createQuickSession use; without it the "isolated
      // worktree" toggle silently did nothing until a later project switch.
      ...(opts.isolated ? { isolated: true } : {}),
      ...(opts.worktree_name ? { worktreeName: opts.worktree_name } : {}),
      // The machine on the new-session page. Web creates are deferred to the first send, so it rides the create
      // itself: there is no blank conversation to reconfigure beforehand (reconfigureSession serves the eager-create
      // surfaces, e.g. mobile). target_picked false is the picker's untouched default, which the work queue does not
      // pin to; an older tab sends none, a pin as before.
      ...(opts.target_device_id ? { targetDeviceId: opts.target_device_id, ...(opts.target_picked === false ? { targetIsDefault: true } : {}) } : {}),
      // It needs no checkout, and its owner's always-on host is often a remote one.
      ...(homeOk ? { homeOk } : {}),
      ...launch,
      ...(opts.stable_mode ? { stableMode: opts.stable_mode } : {}),
      ...(opts.stable_exclude?.length ? { stableExclude: opts.stable_exclude } : {}),
      ...(asDef.definition ? { definition: asDef.definition } : {}),
    });

    return conversationId;
  },

  retryPendingMessage: async (ctx, userId, [convId, ref]: [string, { messageId?: string; clientId?: string; force?: boolean }]) =>
    retryPendingMessageForUser(ctx, userId, convId as Id<"conversations">, ref),

  cancelPendingMessage: async (ctx, userId, [convId, ref]: [string, { messageId?: string; clientId?: string }]) =>
    cancelPendingMessageForUser(ctx, userId, convId as Id<"conversations">, ref),
  // A shared session's queue, steered by anyone who may send into it.
  reorderQueued: async (ctx, userId, [convId, messageId, beforeId]: [string, string, string | null]) =>
    reorderQueuedForUser(ctx, userId, convId as Id<"conversations">, { messageId, beforeId }),
  mergeQueued: async (ctx, userId, [convId, messageId, intoId]: [string, string, string]) =>
    mergeQueuedForUser(ctx, userId, convId as Id<"conversations">, { messageId, intoId }),
  // For tabs opened before every send went in at once: an ordinary send. Delete with ct-121696.
  queueMessage: async (ctx, userId, [convId, content, clientId, typed]: [string, string, string, string | undefined]) => {
    const conversation = await ctx.db.get(convId as Id<"conversations">);
    if (!conversation) throw new Error("conversation_deleted");
    if (!(await canSendProductMessage(ctx, userId, conversation))) throw new Error("Unauthorized");
    return (await parkForAttendingOwner(ctx, conversation, userId, { content, clientId })) ?? await enqueuePendingMessage(ctx, conversation, userId, { content: await personSendContent(ctx, conversation, userId, content), client_id: clientId, human: true, ...composerChannel(typed) });
  },
  releaseQueued: async (ctx, userId, [convId]: [string]) =>
    releaseQueuedForUser(ctx, userId, convId as Id<"conversations">),

  sendMessage: async (
    ctx,
    userId,
    // quoteIds: the composer quotes the message carries (quoteDrafts.ts), sent
    // only by builds with the quote record on. Older builds send four args.
    // typed: the words the person typed, only from the composer's own submit (composerChannel).
    [convId, content, imageIds, clientId, quoteIds, typed]: [string, string, string[] | undefined, string | undefined, string[] | undefined, string | undefined],
    result,
  ) => {
    const quoteClientIds = Array.isArray(quoteIds) && quoteIds.length ? quoteIds : undefined;
    if (hasReceiptCommandId(result)) {
      const commandId = receiptCommandId("sendMessage", result);
      return await ctx.runMutation!(api.pendingMessages.sendMessageV2, {
        command_id: commandId,
        client_id: commandId,
        conversation_id: convId as Id<"conversations">,
        content,
        ...(imageIds?.length ? { image_storage_ids: imageIds as Id<"_storage">[] } : {}),
        ...(quoteClientIds ? { quote_client_ids: quoteClientIds } : {}),
        ...(typeof typed === "string" ? { typed } : {}),
      });
    }
    const conversation = await ctx.db.get(convId as Id<"conversations">);
    // Distinct error for a deleted row: the client may be sending into a cached
    // ghost (never-prune cache) and needs to surface "restore session", not a
    // baffling auth failure.
    if (!conversation) throw new Error("conversation_deleted");
    // One send rule for every surface. The web poll card and inline composer land
    // here; CollabComposer and `cast send` land in performSessionSend; the receipt
    // path above lands in sendMessageV2 — all three admit exactly the same senders
    // (runner, owner set, team member of a team-visible session, or a collab
    // grant). Delivery routing is unaffected: enqueuePendingMessage stamps the
    // RUNNER's id for the daemon poll either way.
    if (!(await canSendProductMessage(ctx, userId, conversation))) throw new Error("Unauthorized");

    // Single canonical writer: dedups on client_id, stamps owner_user_id for the daemon's
    // delivery poll, and wakes the conversation (un-dismiss, completed→active).
    const stampQuotes = quoteClientIds && clientId ? quoteClientIds : undefined;
    const waiting = await quotesWaiting(ctx, conversation._id, stampQuotes);
    const queued = (await parkForAttendingOwner(ctx, conversation, userId, { content, clientId, images: imageIds })) ?? await enqueuePendingMessage(ctx, conversation, userId, {
      content: await withStartBrief(ctx, conversation, await personSendContent(ctx, conversation, userId, content), clientId),
      image_storage_ids: imageIds?.length ? (imageIds as any) : undefined,
      client_id: clientId,
      human: true,
      ...composerChannel(typed),
    });
    if (stampQuotes) await stampQuotesSent(ctx, userId, conversation._id, clientId!, stampQuotes, waiting);
    return queued;
  },
  // The composer's quote batch, mirrored (quoteDrafts.ts). The batch itself is
  // local; these keep its server twin in step. A quote on a conversation that
  // has no server row yet has nothing to attach to and is skipped.
  saveQuoteDrafts: async (ctx, userId, [convId, raw]: [string, unknown]) => {
    const drafts = parseQuoteDrafts(raw);
    if (!isServerId(convId) || drafts.length === 0) return;
    return await saveQuotes(ctx, userId, convId as Id<"conversations">, drafts);
  },
  removeQuoteDrafts: async (ctx, userId, [clientIds]: [unknown]) => {
    const ids = Array.isArray(clientIds) ? clientIds.filter((id): id is string => typeof id === "string") : [];
    if (ids.length === 0) return;
    return await removeQuotes(ctx, userId, ids);
  },

  // Runner or second-party owner; runner-addressed, deduplicated, and re-queues
  // stranded messages — the same core as users.resumeSession.
  resumeSession: async (ctx, userId, [convId]: [string]) =>
    resumeConversationSession(ctx, userId, convId as Id<"conversations">),

  // A device move ("Run here" / "Move to <remote>"), from the store's
  // moveSessionToDevice, which painted the sessionCommands row keyed by
  // requestId. A remote destination is a move_to_device on the source daemon
  // (it transfers the worktree, then resumes there); a local one re-homes the
  // session and resumes it on that device, or brings it back from a cloud host
  // as a real move (sessionMigrations.runHere). Both writers carry the request id.
  moveSessionToDevice: async (ctx, _userId, [requestId, convId, toDeviceId, toRemote]: [string, string, string, boolean]) => {
    return toRemote
      ? await ctx.runMutation!(api.devices.moveToRemote, { conversation_id: convId, to_device_id: toDeviceId, request_id: requestId })
      : await ctx.runMutation!(api.sessionMigrations.runHere, { conversation_id: convId, device_id: toDeviceId, request_id: requestId });
  },

  // A cloud session's live mirror into a laptop worktree: the web stamps
  // local_mirror starting/stopping on the draft; this queues the laptop job.
  setLocalMirror: async (ctx, userId, [convId, enable, deviceId, opts]: [string, boolean, string | undefined, boolean | { overwrite?: boolean; mode?: LocalMirrorMode; resolve?: MirrorResolve } | undefined]) =>
    // A bare boolean is an older web's overwrite flag.
    performSetLocalMirror(ctx as any, userId, convId as Id<"conversations">, { enable, deviceId, ...(typeof opts === "boolean" ? { overwrite: opts } : opts ?? {}) }),

  // Settings > Machines: wake, sleep, apply setup, save or delete an image on a
  // cloud host, or launch another like it (`arg`: the image, or the size).
  // The web marks the action running on the roster draft.
  cloudHostAction: async (ctx, userId, [hostDeviceId, action, arg]: [string, CloudHostAction, string | undefined]) =>
    performCloudHostAction(ctx as any, userId, hostDeviceId, action, arg),
  // Settings > Machines' autoscale switch on a Linux host (the template). The
  // web paints the roster row; this stores the policy the laptop reads.
  setRoutingPool: async (ctx, userId, [deviceId, pool]: [string, { team: string; name: string } | null]) =>
    performSetRoutingPool(ctx, userId, deviceId, pool),
  setCloudAutoscale: async (ctx, userId, [hostDeviceId, policy]: [string, { enabled: boolean; max_extra: number; size: string }]) =>
    performSetCloudAutoscale(ctx as any, userId, hostDeviceId, policy),

  // Remove a login now that is gone from this computer, or keep it on the machines. The web writes the press on the roster row.
  answerLeavingLogin: async (ctx, userId, [deviceId, login, since, says]: [string, string, number, LoginAnswerSays]) =>
    performAnswerLeavingLogin(ctx, userId, deviceId, login, since, says),

  // Settings > Machines. The web drops the rows from `machineRoster` on the
  // draft; that list is not a dispatch table, so this is the only server write.
  removeMachines: async (ctx, userId, [deviceIds]: [string[]]) => performRemoveDevices(ctx as any, userId, deviceIds),

  // Settings > Machines' share control: the web writes the device's team set
  // on the roster draft; device_shares is the server home of that fact.
  setDeviceShares: async (ctx, userId, [deviceId, teamIds]: [string, string[]]) =>
    performSetDeviceShares(ctx as any, userId, deviceId, teamIds),
  // Settings > Machines' "Accept direct links": the web flips the roster row's
  // direct_links_off; the device row is what folderSync reads.
  setDeviceDirectLinks: async (ctx, userId, [deviceId, enabled]: [string, boolean]) =>
    performSetDeviceDirectLinks(ctx as any, userId, deviceId, enabled),
  // Settings > Machines' "Reserved for": the web writes the roster row's
  // reserved_for; the device row is what every automatic placement reads.
  setDeviceReservation: async (ctx, userId, [deviceId, purpose, lead]: [string, string, string?]) =>
    performSetDeviceReservation(ctx as any, userId, deviceId, purpose, lead),
  // Settings > Claude Accounts' pool pill: the web writes the account's team
  // set on the accountPool draft; account_shares is the server home.
  setAccountShares: async (ctx, userId, [deviceId, email, teamIds]: [string, string, string[]]) =>
    performSetAccountShares(ctx as any, userId, deviceId, email, teamIds),
  // Settings > Claude Accounts' machine control: narrow an account to some of
  // the owner's machines, or open it to all of them (null).
  setAccountDevices: async (ctx, userId, [email, deviceIds]: [string, string[] | null]) =>
    performSetAccountDevices(ctx as any, userId, email, deviceIds),
  // Team machines (teamHosts.ts): the web paints the teamMachines rows; the
  // server writes the member row and queues the admin daemon's work.
  joinTeamMachine: async (ctx, userId, [hostId, opts]: [string, { linux_user?: string } | undefined]) =>
    performJoinTeamHost(ctx as any, userId, hostId as Id<"team_hosts">, opts ?? {}),
  removeTeamMachineMember: async (ctx, userId, [memberId]: [string]) =>
    performRemoveTeamHostMember(ctx as any, userId, memberId as Id<"team_host_members">),
  renameTeamMachine: async (ctx, userId, [hostId, name]: [string, string]) =>
    performRenameTeamHost(ctx as any, userId, hostId as Id<"team_hosts">, name),
  unregisterTeamMachine: async (ctx, userId, [hostId]: [string]) =>
    performUnregisterTeamHost(ctx as any, userId, hostId as Id<"team_hosts">),
  // A snippet or machine setting switched on one device: the web paints the
  // roster row's settings; the device's apply_snippet command does the rest.
  setDeviceSnippet: async (ctx, userId, [deviceId, change]: [string, DeviceSnippetChange]) =>
    performSetDeviceSnippet(ctx as any, userId, deviceId, change),
  // A provider key set or removed on one device: the web paints the roster
  // row's managed ids; the key itself travels sealed to the device.
  setProviderKey: async (ctx, userId, [deviceId, change]: [string, ProviderKeyCommand]) =>
    performSetProviderKey(ctx as any, userId, deviceId, change),
  // Settings > Daemon's Update: the web paints the row's request; the row
  // itself is what the device's next beat picks up.
  requestDeviceUpdate: async (ctx, userId, [deviceId, version]: [string, string?]) =>
    performRequestDeviceUpdate(ctx as any, userId, deviceId, version ?? undefined),
  // Settings > Devices' name and icon: the web paints the roster row (or the
  // agent box's settings row); the device row is the server home.
  setDeviceAppearance: async (ctx, userId, [deviceId, change, ownerUserId]: [string, DeviceAppearanceChange, string | undefined]) =>
    performSetDeviceAppearance(ctx as any, userId, deviceId, change, ownerUserId as Id<"users"> | undefined),
  // Settings > Devices' per-profile name, icon and color: same shape, same owner rule.
  setClaudeProfileLook: async (ctx, userId, [deviceId, profileId, change]: [string, string, { name?: string; icon?: string; color?: string }]) =>
    performSetClaudeProfileLook(ctx as any, userId, deviceId, profileId, change),
  // The same for an agent after Claude (Codex): its looks are keyed by agent, then profile id.
  setAgentProfileLook: async (ctx, userId, [deviceId, agent, profileId, change]: [string, string, string, { name?: string; icon?: string; color?: string }]) =>
    performSetAgentProfileLook(ctx as any, userId, deviceId, agent, profileId, change),

  linkConversation: async (ctx, userId, [objectType, objectId, conversationId]: [string, string, string]) => {
    await linkConversationToObject(
      ctx,
      userId,
      objectType,
      objectId,
      conversationId as Id<"conversations">,
    );
  },

  // The reader opened or dismissed an agent's pane offer. One handler for both
  // gestures: the offer only has to know it was handled. `at` is the client's
  // own timestamp, written verbatim, so the optimistic value and the server's
  // echo are the same object and the local field lock retires (see
  // stampBrowserPaneOfferHandled).
  dismissBrowserPaneOffer: async (ctx, userId, [convId, at]: [string, number]) => {
    await stampBrowserPaneOfferHandled(ctx, userId, convId as Id<"conversations">, at);
  },
  // The folder-transfer strip's Cancel: the web marks the row cancelling; the
  // owner's daemon reads the stamp back on its next progress report.
  cancelPeerTransfer: async (ctx, userId, [convId, startedAt]: [string, number]) => {
    await performCancelPeerTransfer(ctx, userId, convId as Id<"conversations">, startedAt);
  },
  dismissPeerTransfer: async (ctx, userId, [convId, startedAt]: [string, number]) => {
    await performDismissPeerTransfer(ctx, userId, convId as Id<"conversations">, startedAt);
  },

  // The inbox hide gestures. For the runner and the owner set the patches above
  // carry the gesture (the row's own stamps). For anyone else — a teammate's
  // row on the team board — applyPatches dropped the patch and the store only
  // forgot its copy; the team fold then re-fed the row on the next push. The
  // viewer's gesture is recorded in inbox_hides instead, which the team scan
  // skips. hideConversationForViewer is a no-op for the runner and owners, so
  // one handler serves both cases without the client telling them apart.
  stashSession: async (ctx, userId, [convId]: [string, { hidden?: boolean } | undefined]) => {
    await hideForViewerByClientId(ctx, userId, convId, "stash");
  },
  killSession: async (ctx, userId, [convId]: [string]) => {
    await hideForViewerByClientId(ctx, userId, convId, "dismiss");
  },
  killSessions: async (ctx, userId, [convIds]: [string[]]) => {
    for (const convId of convIds ?? []) await hideForViewerByClientId(ctx, userId, convId, "dismiss");
  },
  // A close sets a session that is mid-turn aside and closes the rest; the
  // action's result names the ones it set aside (inboxStore closeSessions).
  closeSession: async (ctx, userId, [convId]: [string], result?: { aside?: string[] }) => {
    await hideForViewerByClientId(ctx, userId, convId, result?.aside?.includes(convId) ? "stash" : "dismiss");
  },
  closeSessions: async (ctx, userId, [convIds]: [string[]], result?: { aside?: string[] }) => {
    for (const convId of convIds ?? []) await hideForViewerByClientId(ctx, userId, convId, result?.aside?.includes(convId) ? "stash" : "dismiss");
  },
  deleteSession: async (ctx, userId, [convId]: [string]) => {
    const id = ctx.db.normalizeId("conversations", convId);
    if (id) await deleteSessionAsOwner(ctx, userId, id);
  },
  restoreSession: async (ctx, userId, [convId]: [string]) => {
    const id = ctx.db.normalizeId("conversations", convId);
    if (id) await unhideConversationForViewer(ctx, userId, id);
  },

  // Mirror of conversations.setPrivacy — these two fields are immutable in
  // applyPatches because flipping them re-resolves team sharing, so the write
  // happens here while the client optimistically updates local state.
  setPrivacy: async (ctx, userId, [convId, isPrivate]: [string, boolean]) => {
    const conv = await ctx.db.get(convId as Id<"conversations">);
    if (!conv) throw new Error("Conversation not found");
    if (conv.user_id.toString() !== userId.toString()) throw new Error("Unauthorized");
    // Sharing must guarantee a team_id (buildShareUpdate); locking forces the
    // private visibility marker. Never let is_private:false and team_id diverge.
    await refuseHidingTeamSession(ctx as any, conv._id, { is_private: isPrivate });
    const updates = isPrivate
      ? PRIVATE_LOCK
      : await buildShareUpdate(ctx, conv, userId);
    // Also rewrites linked work items' stored access key.
    await patchConversationVisibility(ctx, conv, updates);
  },
  moveSessionToWorkspace: (ctx, userId, [convId, teamId]: [string, string | null]) => moveConversationToWorkspace(ctx, userId, convId, teamId),
  // "Anyone with the link" on (a client-minted token) or off (null). share_token
  // is not a dispatchable field, so this is its only web write path.
  setShareLink: (ctx, userId, [convId, token]: [string, string | null]) => writeShareLink(ctx, userId, convId, token ?? null),
  // An owner's session: its links to single messages, those named or all of them.
  turnOffMessageLinks: (ctx, userId, [convId, linkIds]: [string, string[] | null | undefined]) => turnOffMessageLinksFor(ctx, userId, convId, linkIds),
  // A signed-in viewer trades a presented share token for a durable redemption.
  redeemShareToken: async (ctx, userId, [token]: [string]) => redeemShareTokenFor(ctx, userId, token),

  // Guest suggestions on a shared session (guestSuggestions.ts), owner only.
  // The client already shows the switch flipped and the decided card gone.
  setGuestSuggestions: async (ctx, userId, [convId, enabled]: [string, boolean]) => {
    await writeGuestSuggestions(ctx, userId, convId, !!enabled);
  },
  sendGuestSuggestion: async (ctx, userId, [suggestionId, body]: [string, string?]) => {
    return await sendGuestSuggestionFor(ctx, userId, suggestionId, body);
  },
  dismissGuestSuggestion: async (ctx, userId, [suggestionId]: [string]) => {
    return await dismissGuestSuggestionFor(ctx, userId, suggestionId);
  },
  // A teammate's side of the same cards (teamSuggestions.ts): take one back,
  // propose an answer to the agent's question or a permission, and the
  // owner's switch for whether teammates suggest while they are here.
  withdrawTeamSuggestion: async (ctx, userId, [suggestionId, convId]: [string, string?]) => {
    return await withdrawTeamSuggestionFor(ctx, userId, suggestionId, convId);
  },
  sendTeamSuggestionNow: async (ctx, userId, [suggestionId, convId]: [string, string?]) => {
    return await sendMineNowFor(ctx, userId, suggestionId, convId);
  },
  proposeAnswer: async (ctx, userId, [convId, toolUseId, body, clientKey]: [string, string, string, string?]) => {
    return await proposeAnswerFor(ctx, userId, convId, toolUseId, body, clientKey);
  },
  proposePermission: async (ctx, userId, [_convId, permissionId, decision, clientKey]: [string, string, "approved" | "denied", string?]) => {
    return await proposePermissionFor(ctx, userId, permissionId, decision, clientKey);
  },

  // The same switch for docs, plans, tasks and calls (publicShare.ts).
  setObjectShareLink: async (ctx, userId, [kind, id, token]: [string, string, string | null]) => {
    await writeObjectShareLink(ctx, userId, kind, id, token ?? null);
  },

  // The weekly card (weeklyCards.ts): what the card shows, and the opt-in.
  setWeeklyCardOptions: async (ctx, userId, [cardId, opts]: [string, { show_projects?: boolean; show_tokens?: boolean }]) => {
    await setWeeklyCardOptionsFor(ctx, userId, cardId, { show_projects: opts?.show_projects, show_tokens: opts?.show_tokens });
  },
  setWeeklyCardEnabled: async (ctx, userId, [enabled]: [boolean]) => {
    await setWeeklyCardEnabledFor(ctx, userId, enabled === true);
  },

  // A person's controls over their priorities (priorities.ts; web store/prioritiesSlice).
  // The API's own mutations, so the owner, feature and step checks are theirs.
  movePriority: async (ctx, _userId, [shortId, to]: [string, number | "up" | "down"]) =>
    to === "up" ? ctx.runMutation!((api as any).priorities.moveUp, { short_id: shortId })
      : to === "down" ? ctx.runMutation!((api as any).priorities.moveDown, { short_id: shortId })
        : ctx.runMutation!((api as any).priorities.moveTo, { short_id: shortId, to }),
  ...MILESTONE_VERBS,
  setPriorityAside: async (ctx, _userId, [shortId]: [string]) => ctx.runMutation!((api as any).priorities.setAside, { short_id: shortId }),
  restorePriority: async (ctx, _userId, [shortId]: [string]) => ctx.runMutation!((api as any).priorities.restore, { short_id: shortId }),
  closePriority: async (ctx, _userId, [shortId]: [string]) => ctx.runMutation!((api as any).priorities.close, { short_id: shortId }),
  snoozePriority: async (ctx, _userId, [shortId, until]: [string, number | null]) => ctx.runMutation!((api as any).priorities.snooze, { short_id: shortId, until }),
  archivePriority: async (ctx, _userId, [shortId, archived]: [string, boolean]) => ctx.runMutation!((api as any).priorities.archive, { short_id: shortId, archived }),
  renamePriorityTitle: async (ctx, _userId, [shortId, title]: [string, string]) => ctx.runMutation!((api as any).priorities.renameTitle, { short_id: shortId, title }),
  markPriorityDone: async (ctx, _userId, [shortId]: [string]) => ctx.runMutation!((api as any).priorities.markDone, { short_id: shortId }),
  // The undo of the person's own done (web lib/priorityWrites records it, on web and the phone): the state the press replaced comes back.
  undoPriorityDone: async (ctx, _userId, [shortId, prior]: [string, Record<string, unknown>]) => ctx.runMutation!((api as any).priorities.undoDone, { short_id: shortId, prior }),
  mergePriority: async (ctx, _userId, [shortId, into]: [string, string]) => ctx.runMutation!((api as any).priorities.merge, { short_id: shortId, into }),
  passPriority: async (ctx, _userId, [shortId, to]: [string, { id: string }]) => ctx.runMutation!((api as any).priorities.pass, { short_id: shortId, to: to.id }),
  // The second argument is the priority the web painted the session off; the mutation reads the session's own. The
  // fourth, a milestone key, is ignored: a running tab still sends it (pl-1199 follow-up: drop it once none does).
  movePrioritySession: async (ctx, _userId, [session, _from, shortId]: [string, string, string, string | null]) => ctx.runMutation!((api as any).priorities.moveSession, { session, short_id: shortId }),
  movePriorityTask: async (ctx, _userId, [task, _from, shortId]: [string, string, string]) => ctx.runMutation!((api as any).priorities.moveTask, { task, short_id: shortId }),
  prioritySessionNotThis: async (ctx, _userId, [session]: [string, string]) => ctx.runMutation!((api as any).priorities.sessionNotThis, { session }),
  createPriority: async (ctx, _userId, [client_key, { from: _from, ...init }]: [string, { workspace: string; title: string; task?: string; from_call?: string; call_item?: string; from?: string }]) => ctx.runMutation!((api as any).priorities.create, { client_key, ...init }),
  // Must-deliver on the web (its outbox re-drives it until acknowledged): the client key stores it once.
  // Web sends [shortId, text, clientKey]; a tab from before pl-1199 sends a milestone key third and the client key fourth
  // (pl-1199 follow-up: drop the four-argument form once none does).
  correctPriority: async (ctx, _userId, args: [string, string, string | null | undefined, string?]) => {
    const [shortId, text] = args;
    const clientKey = args.length >= 4 ? args[3] : args[2];
    return ctx.runMutation!((api as any).priorities.correct, { short_id: shortId, text, ...(clientKey ? { client_key: clientKey } : {}) });
  },
  deletePriorityCorrection: async (ctx, _userId, [correctionId]: [string]) => ctx.runMutation!((api as any).priorities.deleteCorrection, { correction_id: correctionId }),
  runPriorities: async (ctx, _userId, [workspace]: [string]) => ctx.runMutation!((api as any).priorities.run, { workspace }),

  // A member's level for a whole team (settings, the share-in-full nudge).
  // Distinct from setTeamVisibility below, which is one conversation's override.
  setTeamMembershipVisibility: async (ctx, userId, [teamId, visibility, mode]: [string, string, "everything" | "going_forward" | undefined]) => {
    if (!isServerId(teamId)) throw new Error("Unknown team");
    if (!isTeamVisibilityLevel(visibility)) throw new Error("Unknown visibility level");
    if (mode !== undefined && mode !== "everything" && mode !== "going_forward") throw new Error("Unknown visibility mode");
    return applyMembershipVisibilityChange(ctx, userId, teamId as Id<"teams">, visibility, mode);
  },

  setTeamVisibility: async (ctx, userId, [convId, visibility]: [string, "summary" | "full" | null]) => {
    const conv = await ctx.db.get(convId as Id<"conversations">);
    if (!conv || conv.user_id.toString() !== userId.toString()) throw new Error("Unauthorized");
    await refuseHidingTeamSession(ctx as any, conv._id, { team_visibility: visibility });
    // Setting any team visibility shares the conversation, so guarantee a
    // team_id alongside it (else it's shared-with-nobody).
    const updates = await buildShareUpdate(ctx, conv, userId);
    await patchConversationVisibility(ctx, conv, {
      ...updates,
      team_visibility: visibility ?? undefined,
    });
  },

  // Delegate to tasks.webUpdate so every task-write rule lives in one place:
  // canAccessTask (stronger than the old active-team check), the parent
  // machinery (resolveParentTask: access + workspace + cycle + depth), the
  // close-guard on parents with open subtasks, the in_progress rollup, plan
  // progress recalc, and subscriber notifications — the old inline fork had
  // already drifted (it skipped recalc + notify on status-only changes).
  // The optional third element carries the close-guard resolution.
  updateTaskStatus: async (ctx, userId, [shortId, newStatus, resolution]: [string, string, string?]) => {
    await (ctx as any).runMutation(api.tasks.webUpdate, {
      short_id: shortId,
      status: newStatus,
      subtask_resolution: resolution === "cascade" || resolution === "only_parent" ? resolution : undefined,
    });
  },

  // Same delegation, with an explicit allowlist — dispatch fields come straight
  // from the client, and an unknown key must never silently become a write.
  // `parent` goes through here so resolveParentTask stays the ONLY entry point
  // for nesting writes; never copy it into a dispatch-side patch.
  updateTask: async (ctx, userId, [shortId, fields]: [string, Record<string, any>]) => {
    await (ctx as any).runMutation(api.tasks.webUpdate, {
      short_id: shortId,
      status: fields.status,
      status_id: fields.status_id,
      priority: fields.priority,
      title: fields.title,
      description: fields.description,
      labels: fields.labels,
      assignee: fields.assignee,
      triage_status: fields.triage_status,
      execution_status: fields.execution_status,
      project_id: fields.project_id,
      project_path: fields.project_path,
      parent: fields.parent,
      sort_order: fields.sort_order,
      duplicate_of: fields.duplicate_of,
      from_call: fields.from_call,
      readiness: fields.readiness,
      readiness_note: fields.readiness_note,
      model: fields.model,
      effort: fields.effort,
      ephemeral: fields.ephemeral,
      subtask_resolution:
        fields.subtask_resolution === "cascade" || fields.subtask_resolution === "only_parent"
          ? fields.subtask_resolution
          : undefined,
    });
  },

  // Task blockers (task-graph.md TG4, TG12): the task page's add-blocker
  // palette and the Blocked by row's remove, through the same core as
  // `cast task dep`. The store patches both rows' mirrors on the draft.
  addBlocker: async (ctx, userId, [shortId, blocker]: [string, string]) =>
    addDepCore(ctx as any, userId, { short_id: String(shortId), blocked_by: String(blocker) }),
  removeBlocker: async (ctx, userId, [shortId, blocker]: [string, string]) =>
    removeDepCore(ctx as any, userId, { short_id: String(shortId), blocked_by: String(blocker) }),
  removeBlocks: async (ctx, userId, [shortId, dependent]: [string, string]) =>
    removeDepCore(ctx as any, userId, { short_id: String(shortId), blocks: String(dependent) }),

  // Task links that do not block (task-graph.md TG5). The store's relateTasks
  // and unrelateTasks patch both rows' related on the draft.
  relateTasks: async (ctx, userId, [shortId, other]: [string, string]) => relateCore(ctx as any, userId, shortId, other, "add"),
  unrelateTasks: async (ctx, userId, [shortId, other]: [string, string]) => relateCore(ctx as any, userId, shortId, other, "remove"),

  // Delegate to tasks.webCreate so every workspace rule lives in one place:
  // team_id membership enforcement (createDataContext.resolveWorkspace),
  // plan access + same-workspace checks, and plan-workspace inheritance. The
  // old inline insert took a client-supplied team_id unchecked (any team) and
  // linked any plan by short_id without access control. Pass an explicit
  // allowlist of args — dispatch opts come straight from the client.
  createTask: async (ctx, userId, [opts]: [any]) => {
    return await (ctx as any).runMutation(api.tasks.webCreate, {
      title: opts.title,
      description: opts.description,
      task_type: opts.task_type,
      status: opts.status,
      status_id: opts.status_id,
      priority: opts.priority,
      project_id: opts.project_id,
      labels: opts.labels,
      plan_id: opts.plan_id,
      team_id: opts.team_id,
      workspace: opts.workspace,
      assignee: opts.assignee,
      project_path: opts.project_path,
      // Subtask create — resolved server-side by resolveParentTask.
      parent: opts.parent,
      // Idempotency key: a retried/replayed create returns the same row.
      client_key: opts.client_key,
      from_call: opts.from_call,
      model: opts.model,
      effort: opts.effort,
      ephemeral: opts.ephemeral,
    });
  },

  // Waits (task-graph.md TG2). The client paints the wait under its own id and
  // passes it here, so the synced row reconciles the optimistic one; input is
  // client JSON, which addWaitCore rebuilds field by field.
  addWait: async (ctx, userId, [shortId, input]: [string, AddWaitInput]) =>
    addWaitCore(ctx as any, userId, shortId, {
      ref: input?.ref, target: input?.target, repository: input?.repository, time_zone: input?.time_zone, id: input?.id,
    }),
  removeWait: async (ctx, userId, [shortId, waitId]: [string, string]) =>
    removeWaitCore(ctx as any, userId, shortId, { wait_id: String(waitId) }),

  // Delegate to tasks.webAddComment so the local-first path keeps image
  // attachments, the canAccessTask check, and subscriber notifications — none of
  // which the old inline insert had. Same ctx.runMutation reuse as updatePlan.
  addTaskComment: async (ctx, userId, [shortId, text, commentType, imageIds]: [string, string, string?, string[]?]) => {
    await (ctx as any).runMutation(api.tasks.webAddComment, {
      short_id: shortId,
      text,
      comment_type: commentType || undefined,
      image_storage_ids: imageIds && imageIds.length ? imageIds : undefined,
    });
  },

  // The doc star (rendered as a star; stored as `pinned`). Access is the doc's
  // own workspace rule, not the viewer's active team: a doc in another team
  // the viewer belongs to must star too, and team_id is routing, never access.
  pinDoc: async (ctx, userId, [docId, pinned]: [string, boolean]) => {
    const doc = await ctx.db.get(docId as Id<"docs">);
    if (!doc) throw new Error("Doc not found");
    if (!(await canAccessDoc(ctx, userId, doc))) throw new Error("Unauthorized");
    await ctx.db.patch(doc._id, { pinned, updated_at: Date.now() });
  },

  archiveDoc: async (ctx, userId, [docId]: [string]) => {
    const doc = await docFor(ctx, docId);
    if (!doc) throw new Error("Doc not found");
    // The doc's own workspace rule, as pinDoc: team_id is routing, never access.
    if (!(await canAccessDoc(ctx, userId, doc))) throw new Error("Not authorized");
    await requireArtifactEditor(ctx, doc, userId);
    await ctx.db.patch(doc._id, { archived_at: Date.now(), updated_at: Date.now() });
  },

  restoreArchivedDoc: async (ctx, userId, [docId]: [string]) => {
    const doc = await ctx.db.get(docId as Id<"docs">);
    if (!doc) throw new Error("Doc not found");
    if (!(await canAccessDoc(ctx, userId, doc))) throw new Error("Unauthorized");
    await requireArtifactEditor(ctx, doc, userId);
    // Preserve the undo snapshot's exact metadata: only clear the archive flag;
    // do not synthesize a new updated_at that would reorder the restored doc.
    await ctx.db.patch(doc._id, { archived_at: undefined });
  },

  // Live artifacts (web store/liveArtifactsSlice.ts): an element batch, the
  // draft's save/discard, a named checkpoint. Same core the CLI writes through.
  applyLiveOps: async (ctx, userId, [docId, layer, ops, clientId, claim]: [string, "main" | "draft" | "comments", any[], string | undefined, any]) => {
    return await applyAsWebUser(ctx, userId, docId, layer, ops, clientId, claim);
  },
  // The rest of a big write (web liveSendOps): the same batch, painted on the client without
  // pending locks, since the page holds the doc's rows back until the whole write is in.
  liveSendOps: async (ctx, userId, [docId, layer, ops, clientId, claim]: [string, "main" | "draft" | "comments", any[], string | undefined, any]) => {
    return await applyAsWebUser(ctx, userId, docId, layer, ops, clientId, claim);
  },
  liveDraft: async (ctx, _userId, [docId, op, draftAt]: [string, "start" | "save" | "discard", number | undefined]) => {
    if (!ctx.db.normalizeId("docs", docId)) return null;
    if (op === "start") return await (ctx as any).runMutation(api.liveArtifacts.draftStart, { doc_id: docId });
    const fn = op === "save" ? api.liveArtifacts.draftSave : api.liveArtifacts.draftDiscard;
    return await (ctx as any).runMutation(fn, { doc_id: docId, ...(typeof draftAt === "number" ? { draft_at: draftAt } : {}) });
  },
  liveSetEditAccess: async (ctx, _userId, [docId, edit, editors]: [string, "team" | "owners", string[]]) => {
    if (!ctx.db.normalizeId("docs", docId)) return null;
    return await (ctx as any).runMutation(api.liveArtifacts.setEditAccess, { doc_id: docId, edit, editors });
  },
  liveAskToEdit: async (ctx, _userId, [docId]: [string]) => {
    if (!ctx.db.normalizeId("docs", docId)) return null;
    return await (ctx as any).runMutation(api.liveArtifacts.askToEdit, { doc_id: docId });
  },
  liveCheckpoint: async (ctx, _userId, [docId, label]: [string, string | undefined]) => {
    const doc = await docFor(ctx, docId);
    if (!doc) return null;
    return await (ctx as any).runMutation(api.liveArtifacts.checkpoint, { doc_id: doc._id, ...(label ? { label } : {}) });
  },
  updateDoc: async (ctx, userId, [docId, fields]: [string, { content?: string; title?: string; doc_type?: string; labels?: string[]; overflow?: string }]) => {
    const doc = await docFor(ctx, docId);
    if (!doc) throw new Error("Doc not found");
    if (!(await canAccessDoc(ctx, userId, doc))) throw new Error("Unauthorized");
    await requireArtifactEditor(ctx, doc, userId);
    const updates: any = { updated_at: Date.now() };
    if (fields.content !== undefined) updates.content = fields.content;
    if (fields.title !== undefined) updates.title = fields.title;
    if (fields.doc_type !== undefined && docTypeChangeAllowed(doc.doc_type, fields.doc_type)) updates.doc_type = fields.doc_type;
    if (fields.labels !== undefined) updates.labels = fields.labels;
    if (fields.overflow !== undefined) updates.overflow = fields.overflow;
    await ctx.db.patch(doc._id, updates);
  },

  // Plans/projects carry server-side logic (plan progress recalc, doc-title
  // sync, access checks) that already lives in their public mutations. Rather
  // than duplicate it, the side-effect delegates via ctx.runMutation in the
  // same transaction — same identity, atomic. The client mutates plans[]/
  // projects[] optimistically; this performs the authoritative write.
  // The charter's owner is stored as `owner_role_id` (the field the web row
  // paints) but travels as `owner`, a role ref the mutation resolves inside
  // the row's workspace (lib/orgCharter.ts). One translation for both tables.
  updatePlan: async (ctx, userId, [shortId, fields]: [string, Record<string, any>]) => {
    await (ctx as any).runMutation(api.plans.webUpdate, { short_id: shortId, ...charterWire(fields) });
  },

  updateProject: async (ctx, userId, [id, fields]: [string, Record<string, any>]) => {
    await (ctx as any).runMutation(api.projects.webUpdate, { id, ...charterWire(fields) });
  },

  // Your icon for a repo (projects.setRepoIcon): the store paints the row, this is the authoritative write.
  setRepoIcon: async (ctx, userId, [repoKey, choice]: [string, string]) => {
    await (ctx as any).runMutation(api.projects.setRepoIcon, { repo_key: repoKey, choice });
  },

  // An edit of a project's .codecast/line.toml from /line/settings (pl-838).
  // The file is the truth, so the store's paint is only a preview: this asks
  // the daemon on the machine that published the profile to apply the edits
  // in place, validate them with the loader and republish, and answers the
  // daemon command id the page watches for a refusal. The checkout and the
  // machine come from the row, never the client. A throw is a permanent
  // refusal, so the client takes its paint back.
  // The store paints a sessionCommands row keyed by `requestId`; the command
  // carries it, so sessionCommands.results settles that row from the daemon's
  // answer (and its later republish report) in whichever window asked.
  editLineProfile: async (ctx, userId, [requestId, projectId, edits]: [string, string, unknown]) => {
    if (!isServerId(projectId)) throw new ConvexError("This project is not saved yet");
    if (!Array.isArray(edits) || edits.length === 0 || edits.length > 50) throw new ConvexError("An edit names one to fifty changes");
    const project = await ctx.db.get(projectId as Id<"projects">);
    if (!project || !(await canAccessProject(ctx as any, userId, project))) throw new ConvexError("Project not found");
    const lp = project.line_profile;
    if (!lp?.root || !lp.device_id) {
      // A line nothing has published yet (line-map.md LX5): the first edit
      // writes the file on the viewer's own machine that last ran a session in
      // the project's checkout, and that machine's republish makes it the
      // line's. The daemon admits only a checkout it tracks.
      const checkout = project.project_path;
      if (lp || !checkout) throw new ConvexError("No machine has uploaded this flow's settings yet, and the project does not name its folder: run one session in the project's folder, then change it here");
      const last = await ctx.db.query("conversations")
        .withIndex("by_user_git_root", (q: any) => q.eq("user_id", userId).eq("git_root", checkout))
        .order("desc")
        .filter((q: any) => q.neq(q.field("owner_device_id"), undefined))
        .first();
      if (!last?.owner_device_id) throw new ConvexError("None of your machines has run a session in this project's folder yet: open one there, then change it here");
      const commandId = await enqueueConfigCommand(ctx as any, userId, "line_profile_edit", JSON.stringify({ root: checkout, edits }), last.owner_device_id, requestId);
      return { command_id: commandId };
    }
    // Only the publisher's own machine is ever a target: the row names who
    // published it, and enqueueConfigCommand refuses a device not the viewer's.
    if (lp.publisher_user_id && lp.publisher_user_id !== String(userId)) throw new ConvexError("The checkout is on a teammate's machine: its owner can edit this file");
    const commandId = await enqueueConfigCommand(ctx as any, userId, "line_profile_edit", JSON.stringify({ root: lp.root, edits }), lp.device_id, requestId);
    return { command_id: commandId };
  },

  // A change to the line asked of an agent (line-map.md LX6): a cause in the
  // project, category line, the person's words its first signal, written by
  // the signal door's own commit (lineCause.ts). The store painted the cause
  // under `temp_task_<clientKey>`; the row carries the key, so it supersedes.
  // "Tell <writer>" / "File a finding" on a stuck checkout (checkoutAsk.ts): the store painted the ask on the row's told.
  askCheckout: async (ctx, userId, [checkoutId, who, at]: [string, string, number?]) => {
    return await askCheckoutCore(ctx, userId, checkoutId, who, at);
  },
  fileLineCause: async (ctx, userId, [clientKey, projectId, input]: [string, string, any]) => {
    if (!isServerId(projectId)) throw new ConvexError("This project is not saved yet");
    return await fileLineCauseCore(ctx, userId, clientKey, projectId as Id<"projects">, input);
  },
  // "Make this a problem" on a finding nothing filed (signals.ts makeProblemOfFindingCore).
  makeProblemOfFinding: async (ctx, userId, [signalId, more, title, into]: [string, string[]?, string?, string?]) => {
    const id = (ctx.db as any).normalizeId("signals", signalId);
    if (!id) throw new ConvexError("Finding not found");
    const also = (more ?? []).map((m) => (ctx.db as any).normalizeId("signals", m)).filter(Boolean);
    return await makeProblemOfFindingCore(ctx, userId, id, also, title, into ? (ctx.db as any).normalizeId("tasks", into) : null);
  },
  // "Not this problem" on a finding: it leaves its problem for one of its own (signals.ts moveFindingOutCore).
  moveFindingOut: async (ctx, userId, [signalId]: [string]) => {
    const id = (ctx.db as any).normalizeId("signals", signalId);
    if (!id) throw new ConvexError("Finding not found");
    return await moveFindingOutCore(ctx, userId, id);
  },
  // "Merge into ct-N" on a problem the line reads as an older one's twin (signals.ts mergeProblemCore).
  mergeProblem: async (ctx, userId, [taskRef, intoRef]: [string, string]) => await mergeProblemCore(ctx, userId, taskRef, intoRef),
  // "Done" on a finding that asks a person to act: it leaves For you (signals.ts markAskDoneCore).
  markAskDone: async (ctx, userId, [signalId, done]: [string, boolean]) => {
    const id = (ctx.db as any).normalizeId("signals", signalId);
    if (!id) throw new ConvexError("Finding not found");
    return await markAskDoneCore(ctx, userId, id, done);
  },
  // "Start now" on a line cause: the project lead's line, started on it.
  startLineCause: async (ctx, userId, [taskId]: [string]) => {
    if (!isServerId(taskId)) throw new ConvexError("The problem is still being filed; start it in a moment");
    return await startLineCauseCore(ctx, userId, taskId as Id<"tasks">);
  },
  // "Resume" on a run whose runner died: its machine continues it where it stands.
  resumeLineRun: async (ctx, userId, [runId]: [string]) => {
    if (!isServerId(runId)) throw new ConvexError("The run is still being created");
    return await resumeRunCore(ctx, userId, runId as Id<"workflow_runs">);
  },
  // "Rebase and land…" on an approved fix its landing step refused for being behind: the run picks up at its Rebase station.
  landLineRun: async (ctx, userId, [runId]: [string]) => {
    if (!isServerId(runId)) throw new ConvexError("The run is still being created");
    return await landAgainCore(ctx, userId, runId as Id<"workflow_runs">);
  },
  // "Deploy" on the Line page's Deploys view (deploys.md DP2): one deploy sending the project's waiting fixes, run on the machine that publishes its line.
  deployLine: async (ctx, userId, [clientKey, projectId]: [string, string]) => {
    if (!isServerId(projectId)) throw new ConvexError("The project is still being created");
    return await requestDeployCore(ctx, userId as Id<"users">, projectId, { clientKey });
  },
  // "Deploy", "Redeploy" or "Roll back" on the Deploys page (deploys.md DP12): one target of a team, sent from the machine that publishes it.
  deployTarget: async (ctx, userId, [clientKey, teamId, repository, target, action, of]: [string, string, string, string, "deploy" | "redeploy" | "rollback", string | null]) => {
    if (!isServerId(teamId)) throw new ConvexError("The team is still being created");
    return await requestTargetDeployCore(ctx, userId as Id<"users">, { team_id: teamId as Id<"teams">, repository, target, action, ...(of ? { of } : {}), client_key: clientKey });
  },
  // "Pause" and "Lift" on the Deploys page (deploys.md DP17): a repository's production, held as the CLI holds it.
  pauseProduction: async (ctx, userId, [teamId, repository, reason]: [string, string, string]) => {
    if (!isServerId(teamId)) throw new ConvexError("The team is still being created");
    return await pauseFor(ctx, userId as Id<"users">, { team_id: teamId as Id<"teams">, repository, reason });
  },
  liftProductionPause: async (ctx, userId, [teamId, repository]: [string, string]) => {
    if (!isServerId(teamId)) throw new ConvexError("The team is still being created");
    return await liftFor(ctx, userId as Id<"users">, { team_id: teamId as Id<"teams">, repository });
  },
  // "Roll back" on the Deploys page for a target whose deploys run as a workflow (DP19): pause, queue the rollback,
  // file what ends it. The requested deploy supersedes the page's stub by its client key.
  rollbackProduction: async (ctx, userId, [clientKey, teamId, repository, target, of, reason]: [string, string, string, string, string | null, string]) => {
    if (!isServerId(teamId)) throw new ConvexError("The team is still being created");
    return await rollbackFor(ctx, userId as Id<"users">, { team_id: teamId as Id<"teams">, repository, target, ...(of ? { of } : {}), reason, client_key: clientKey });
  },
  // "Stop the run" on a run far past its usual time: it ends as a person's cancel, and its task says so.
  stopLineRun: async (ctx, userId, [runId]: [string]) => {
    if (!isServerId(runId)) throw new ConvexError("The run is still being created");
    await cancelRunByPerson(ctx, userId as Id<"users">, runId as Id<"workflow_runs">);
    return { ok: true as const };
  },

  // The line workspace's actions (line-workspace.md LW4, lineActions.ts).
  // Save a step's prompt: the daemon on the graph's machine writes the file
  // the .cast names, under the store's request id (sessionCommands settles it).
  editLineGraph: async (ctx, userId, [requestId, workflowId, input]: [string, string, any]) => {
    if (!isServerId(workflowId)) throw new ConvexError("This graph is not saved in codecast");
    return await editLineGraphCore(ctx, userId, requestId, workflowId as Id<"workflows">, input);
  },
  // Try an edit on past cases: one line_tries row per case, run on the graph's machine.
  tryLineStep: async (ctx, userId, [tryId, workflowId, input]: [string, string, any]) => {
    if (!isServerId(workflowId)) throw new ConvexError("This graph is not saved in codecast");
    return await tryLineStepCore(ctx, userId, tryId, workflowId as Id<"workflows">, input);
  },
  // Ask an agent to change a step: the line cause filed with the labeled cases, and its run started.
  askLineAgent: async (ctx, userId, [clientKey, projectId, input]: [string, string, any]) => {
    if (!isServerId(projectId)) throw new ConvexError("This project is not saved yet");
    return await askLineAgentCore(ctx, userId, clientKey, projectId as Id<"projects">, input);
  },

  // A project's expectations, changed where they are read (line-map.md LX3,
  // LX5; the-line-model.md LM5). A person's own line or retirement becomes a
  // proposal that applies by the shared rule (personEditApplies); Apply / Drop
  // on an open proposal answers its card when the person holds it, so the
  // queue and the panel settle one decision. A throw is a permanent refusal:
  // the store takes its paint back.
  editExpectations: async (ctx, userId, [projectId, edit]: [string, any]) => {
    if (!isServerId(projectId)) throw new ConvexError("This project is not saved yet");
    return await personEditCore(ctx as any, userId, projectId, edit);
  },
  resolveExpectationProposal: async (ctx, userId, [_projectId, proposal, verdict]: [string, string, "apply" | "drop"], result?: { agent?: boolean }) => {
    if (verdict !== "apply" && verdict !== "drop") throw new ConvexError("Apply or drop");
    return await resolveProposalCore(ctx as any, userId, proposal, verdict, { settled: true, signedIn: true, agentTab: !!result?.agent });
  },

  // Naming a project's lead (org-roles-run-work.md R4): the owner and, when
  // the role's scope does not list the project, the scope, in one transaction.
  setProjectLead: async (ctx, userId, [projectId, roleId, opts]: [string, string | null, { leave_sessions?: boolean } | undefined]) => {
    if (!isServerId(projectId) || (roleId !== null && !isServerId(roleId))) return null;
    return await (ctx as any).runMutation((api as any).orgRoles.setProjectLead, { project_id: projectId, role_id: roleId, ...(opts?.leave_sessions ? { leave_sessions: true } : {}) });
  },

  // Initiatives (initiatives-projects-role-page.md I1). The store paints
  // initiatives[] and initiativeUpdates[] optimistically; each side effect is
  // the one public mutation the CLI also calls, so the rules live in one place.
  // The store's stub id for a new initiative is its `client_key`, and the
  // server resolves a client key to the caller's own row (lib/initiativeRef),
  // so an edit made before the create has echoed lands on the real row. When
  // the row is not there yet the mutation throws, and the outbox retries the
  // write behind the create instead of dropping it as a success.
  createInitiative: async (ctx, userId, [opts]: [Record<string, any>]) => {
    return await (ctx as any).runMutation(api.initiatives.create, opts);
  },
  updateInitiative: async (ctx, userId, [id, fields]: [string, Record<string, any>]) => {
    return await (ctx as any).runMutation(api.initiatives.update, { id, ...fields });
  },
  addInitiativeProject: async (ctx, userId, [id, projectId]: [string, string]) => {
    if (!isServerId(projectId)) throw new Error("Project not created yet");
    return await (ctx as any).runMutation(api.initiatives.addProject, { id, project_id: projectId });
  },
  removeInitiativeProject: async (ctx, userId, [id, projectId]: [string, string]) => {
    if (!isServerId(projectId)) return null;
    return await (ctx as any).runMutation(api.initiatives.removeProject, { id, project_id: projectId });
  },
  setInitiativeProjects: async (ctx, userId, [id, projectIds]: [string, string[]]) => {
    return await (ctx as any).runMutation(api.initiatives.setProjects, { id, project_ids: projectIds.filter(isServerId) });
  },
  postInitiativeUpdate: async (ctx, userId, [id, update]: [string, { client_key?: string; body: string; health?: string }]) => {
    return await (ctx as any).runMutation(api.initiatives.postUpdate, { id, ...update });
  },
  // One entry of the intent record (I5). The store settles the entry it
  // paints with the reducer the mutation runs (applyRecordOp) and hands that
  // op back as the action's result, its key, who and when decided, so the row
  // stores the entry the page shows. A call with no result painted nothing:
  // the caller's op goes as given, and the mutation finds it moves nothing or
  // refuses it in words.
  recordInitiativeEntry: async (ctx, userId, [id, op]: [string, Record<string, any>], result) => {
    return await (ctx as any).runMutation(api.initiatives.record, { id, ...((result as Record<string, any> | null | undefined) ?? op) });
  },

  // Issue sync sources (docs/architecture/issue-sync.md S1.3, S9). Like plans
  // and projects above, the authoritative write already exists as a public
  // mutation — it creates the project when none is named, registers the
  // provider webhook and schedules the first import — so the side effect
  // delegates rather than re-deriving any of it. The store paints
  // issueSyncSources optimistically; these perform the real write.
  // Agent definitions and chains. The store's upsert returns the client_key
  // it stamped on the stub (and the server id when it patched a real row), so
  // the mutation lands on the same row and the stub supersedes onto it.
  upsertAgentDefinition: async (ctx, userId, [fields]: [any], result) => {
    const { _id, ...rest } = fields ?? {};
    const r = (result ?? {}) as { client_key?: string; id?: string };
    return await (ctx as any).runMutation(api.agentDefinitions.upsert, {
      ...rest,
      ...(isServerId(r.id ?? _id) ? { id: r.id ?? _id } : {}),
      client_key: r.client_key,
    });
  },
  removeAgentDefinition: async (ctx, userId, [id]: [string]) => {
    if (!isServerId(id)) return;
    await (ctx as any).runMutation(api.agentDefinitions.remove, { id });
  },
  upsertAgentChain: async (ctx, userId, [fields]: [any], result) => {
    const { _id, ...rest } = fields ?? {};
    const r = (result ?? {}) as { client_key?: string; id?: string };
    return await (ctx as any).runMutation(api.agentDefinitions.upsertChain, {
      ...rest,
      ...(isServerId(r.id ?? _id) ? { id: r.id ?? _id } : {}),
      client_key: r.client_key,
    });
  },
  removeAgentChain: async (ctx, userId, [id]: [string]) => {
    if (!isServerId(id)) return;
    await (ctx as any).runMutation(api.agentDefinitions.removeChain, { id });
  },
  // Vault metadata edits and deletes; no value ever rides this rail. The
  // secrets functions answer a refusal as { error } for the CLI; here it
  // throws, so the outbox reads it as permanent and the client takes its paint
  // back. A row that is gone settles quietly instead (liveSecretWrite).
  updateSecretMeta: async (ctx, userId, [id, fields]: [string, Record<string, any>]) =>
    liveSecretWrite(ctx, id, () => (ctx as any).runMutation(api.secrets.updateMeta, { ref: id, ...fields })),
  // A decline names "requested": a request filled since then is kept (secrets.remove).
  removeSecret: async (ctx, userId, [id, only]: [string, "requested" | undefined]) =>
    liveSecretWrite(ctx, id, () => (ctx as any).runMutation(api.secrets.remove, { ref: id, ...(only ? { only } : {}) })),
  // `grant`: the passkey grant string turning it off spends.
  setSecretAskFirst: async (ctx, userId, [id, askFirst, grant]: [string, boolean, string?]) =>
    liveSecretWrite(ctx, id, () => (ctx as any).runMutation(api.secrets.setAskFirst, { ref: id, ask_first: askFirst, grant })),
  // `grant`: the passkey grant string turning it off spends.
  setSecretTouchId: async (ctx, userId, [id, touchId, grant]: [string, boolean, string?]) =>
    liveSecretWrite(ctx, id, () => (ctx as any).runMutation(api.secrets.setTouchId, { ref: id, touch_id: touchId, grant })),
  addIssueSyncSource: async (ctx, userId, [opts]: [any]) => {
    return await (ctx as any).runMutation(api.issueSync.addSource, {
      provider: opts.provider,
      kind: opts.kind,
      external_id: opts.external_id,
      external_key: opts.external_key,
      name: opts.name,
      url: opts.url,
      // Absent project_id means "create a project named after the source" —
      // the mutation's own contract, so an unset value is passed as unset
      // rather than guessed at here.
      project_id: isServerId(opts.project_id) ? opts.project_id : undefined,
      // Delegation settings ride the create, so an edit made while the create
      // is still in flight (dropped below as a stub-id write) is not lost.
      delegate_label: opts.delegate_label,
      delegate_assignee: opts.delegate_assignee,
      auto_spawn: opts.auto_spawn,
      push_new_tasks: opts.push_new_tasks,
    });
  },
  updateIssueSyncSource: async (ctx, userId, [id, fields]: [string, Record<string, any>]) => {
    // A gesture on a row whose create is still in flight names a stub id that
    // no server row answers to; the outbox would re-drive the argument error
    // forever. Drop it — the create carries the same settings.
    if (!isServerId(id)) return;
    await (ctx as any).runMutation(api.issueSync.updateSource, { id, ...fields });
  },
  removeIssueSyncSource: async (ctx, userId, [id]: [string]) => {
    if (!isServerId(id)) return;
    await (ctx as any).runMutation(api.issueSync.removeSource, { id });
  },
  setMcpTool: async (ctx, userId, [id, enabled, hash]: [string, boolean, string?]) => { if (opsRowId(ctx, "mcp_server_tools", id)) refuseOnError(await (ctx as any).runMutation((api as any).mcpServers.setToolEnabled, { tool_id: id, enabled, hash })); },
  removeMcpServer: async (ctx, userId, [id]: [string]) => { if (opsRowId(ctx, "mcp_servers", id) && await (ctx.db as any).get(id)) refuseOnError(await (ctx as any).runMutation((api as any).mcpServers.removeById, { server_id: id })); },

  // The Ops page (external-data.md X10, web store/opsSlice.ts). Each gesture
  // lands through the public function `cast sources|events|app` calls, which
  // owns the access check; nothing is re-derived here. A gesture on a stub
  // row (a source whose create is in flight) names no server row: dropped.
  setOpsGroupStatus: async (ctx, userId, [id, status, restore]: [string, string, { resolved_at: number | null; resolved_in: string | null; resolved_via?: "person" | "recovered" | "vendor" | null; resolved_by?: string | null }?]) => {
    const groupId = opsRowId(ctx, "event_groups", id);
    if (!groupId) return null;
    await (ctx as any).runMutation(api.ingest.setGroupStatus, { group: id, status, ...(restore ? { restore } : {}) });
    // A group mirrored from Sentry follows Sentry's status on the next poll,
    // so the gesture is also made there, as the person, on their grant: the
    // same route `cast events` takes (sources/sentry.ts setEventGroupStatus).
    const group = await ctx.db.get(groupId as Id<"event_groups">);
    const sentryStatus = group ? sentryStatusFor(group, status as any) : null;
    if (sentryStatus) await (ctx as any).scheduler.runAfter(0, internal.sources.sentry.setIssueStatusFor, { user_id: userId as Id<"users">, group: id, status: sentryStatus });
    return null;
  },
  // The fix session started from an issue's page, recorded on the group
  // (ingest.setGroupFix). The web sends it once the session has its real id.
  setOpsGroupFix: async (ctx, _userId, [id, conversationId]: [string, string]) => {
    if (!opsRowId(ctx, "event_groups", id) || !opsRowId(ctx, "conversations", conversationId)) return null;
    await (ctx as any).runMutation(api.ingest.setGroupFix, { group: id, conversation_id: conversationId });
    return null;
  },
  // A group re-pointed at its real problem task, or unlinked from a misfiled
  // one (ingest.setGroupTask). The task is named by the id the store holds.
  setOpsGroupTask: async (ctx, _userId, [id, taskId]: [string, string | null]) => {
    if (!opsRowId(ctx, "event_groups", id)) return null;
    await (ctx as any).runMutation(api.ingest.setGroupTask, { group: id, task: taskId });
    return null;
  },
  setOpsSourceStatus: async (ctx, _userId, [id, status]: [string, "active" | "paused"]) => {
    if (!opsRowId(ctx, "event_sources", id)) return null;
    await (ctx as any).runMutation(api.ingest.updateSource, { source: id, status });
    return null;
  },
  // The project a source belongs to; an empty ref detaches it (updateSource resolves it inside the source's workspace).
  setOpsSourceProject: async (ctx, _userId, [id, projectId]: [string, string | null]) => {
    if (!opsRowId(ctx, "event_sources", id)) return null;
    await (ctx as any).runMutation(api.ingest.updateSource, { source: id, project: projectId ?? "" });
    return null;
  },
  // The bulk import of a vendor source's recordings (sources/replayBackfill.ts):
  // the same start and stop `cast replay import` calls.
  startOpsReplayImport: async (ctx, _userId, [id, window]: [string, string | undefined]) => {
    if (!opsRowId(ctx, "event_sources", id)) return null;
    await (ctx as any).runMutation(api.sources.replayBackfill.start, { source: id, ...(window ? { window } : {}) });
    return null;
  },
  stopOpsReplayImport: async (ctx, _userId, [id]: [string]) => {
    if (!opsRowId(ctx, "event_sources", id)) return null;
    await (ctx as any).runMutation(api.sources.replayBackfill.stop, { source: id });
    return null;
  },
  // A watch's past values from its source (metrics.loadHistory): the same call `cast metrics backfill` makes.
  loadOpsWatchHistory: async (ctx, _userId, [id]: [string]) => {
    if (!opsRowId(ctx, "metric_watches", id)) return null;
    await (ctx as any).runMutation(api.metrics.loadHistory, { watch: id });
    return null;
  },
  // Poll watches now rather than at their next check (metrics.readNow): Read now on a failing watch.
  readOpsWatchesNow: async (ctx, _userId, [ids]: [string[]]) => {
    const refs = (Array.isArray(ids) ? ids : []).filter((id) => typeof id === "string" && opsRowId(ctx, "metric_watches", id));
    if (refs.length) await (ctx as any).runMutation(api.metrics.readNow, { watches: refs });
    return null;
  },
  // A watch's line, direction, unit, interval, name or pause (metrics.updateWatch), and its removal.
  updateOpsWatch: async (ctx, _userId, [id, patch]: [string, { name?: string; query?: string; threshold?: number | null; direction?: "above" | "below"; unit?: string | null; interval_ms?: number; status?: "active" | "paused"; eval_reads?: number | null; warn?: number | null; no_data_after?: number | null; muted_until?: number | null; on_alert?: "task" | "timeline" | null; notify?: { users?: string[]; roles?: string[]; channel?: string; fix?: boolean; renotify_ms?: number; recovery?: boolean } | null }]) => {
    if (!opsRowId(ctx, "metric_watches", id)) return null;
    const p = patch ?? {};
    await (ctx as any).runMutation(api.metrics.updateWatch, {
      watch: id,
      ...(typeof p.name === "string" ? { name: p.name } : {}),
      ...(typeof p.query === "string" ? { query: p.query } : {}),
      ...(p.threshold === null || typeof p.threshold === "number" ? { threshold: p.threshold } : {}),
      ...(p.direction === "above" || p.direction === "below" ? { direction: p.direction } : {}),
      ...(p.unit === null || typeof p.unit === "string" ? { unit: p.unit } : {}),
      ...(typeof p.interval_ms === "number" ? { interval_ms: p.interval_ms } : {}),
      ...(p.status === "active" || p.status === "paused" ? { status: p.status } : {}),
      // The monitor (contracts/metricMonitor.ts): null takes a setting off.
      ...Object.fromEntries((["eval_reads", "warn", "no_data_after", "muted_until"] as const).filter((k) => p[k] === null || typeof p[k] === "number").map((k) => [k, p[k]])),
      ...(p.on_alert === null || p.on_alert === "task" || p.on_alert === "timeline" ? { on_alert: p.on_alert } : {}),
      // Who else the alert reaches (metricAlerts.ts); null clears it. Only the stored fields pass, without `by`, which is the caller.
      ...(p.notify === null ? { notify: null } : p.notify && typeof p.notify === "object" ? {
        notify: {
          ...(Array.isArray(p.notify.users) ? { users: p.notify.users } : {}),
          ...(Array.isArray(p.notify.roles) ? { roles: p.notify.roles } : {}),
          ...(typeof p.notify.channel === "string" ? { channel: p.notify.channel } : {}),
          ...(typeof p.notify.fix === "boolean" ? { fix: p.notify.fix } : {}),
          ...(typeof p.notify.renotify_ms === "number" ? { renotify_ms: p.notify.renotify_ms } : {}),
          ...(typeof p.notify.recovery === "boolean" ? { recovery: p.notify.recovery } : {}),
        },
      } : {}),
    });
    return null;
  },
  removeOpsWatch: async (ctx, _userId, [id]: [string]) => {
    if (!opsRowId(ctx, "metric_watches", id)) return null;
    await (ctx as any).runMutation(api.metrics.removeWatch, { watch: id });
    return null;
  },
  // A new watch on a source, in the source's own workspace: the id is the server's to mint.
  createOpsWatch: async (ctx, _userId, [input]: [{ source: string; name: string; query_kind: "hogql" | "insight" | "reader" | "volume"; query: string; threshold?: number; direction?: "above" | "below"; unit?: string; interval_ms?: number; eval_reads?: number; warn?: number; no_data_after?: number }]) => {
    if (!opsRowId(ctx, "event_sources", input?.source)) return null;
    const source = await ctx.db.get(input.source as Id<"event_sources">);
    if (!source) return null;
    const key = String(source.workspace ?? "");
    const scope = key.startsWith("team:") ? { workspace: "team", team_id: key.slice(5) } : { workspace: "personal" };
    const res = await (ctx as any).runMutation(api.metrics.createWatch, {
      ...scope,
      source: input.source,
      name: input.name,
      query_kind: input.query_kind,
      query: input.query,
      ...(typeof input.threshold === "number" ? { threshold: input.threshold } : {}),
      ...(input.direction === "above" || input.direction === "below" ? { direction: input.direction } : {}),
      ...(typeof input.unit === "string" && input.unit.trim() ? { unit: input.unit } : {}),
      ...(typeof input.interval_ms === "number" ? { interval_ms: input.interval_ms } : {}),
      ...Object.fromEntries((["eval_reads", "warn", "no_data_after"] as const).filter((k) => typeof input[k] === "number").map((k) => [k, input[k]])),
    });
    return { watch_id: res.watch._id, short_id: res.watch.short_id };
  },
  removeOpsSource: async (ctx, _userId, [id]: [string]) => {
    if (!opsRowId(ctx, "event_sources", id)) return null;
    await (ctx as any).runMutation(api.ingest.removeSource, { source: id });
    return null;
  },
  grantOpsAction: async (ctx, _userId, [sourceId, action]: [string, string]) => {
    if (!opsRowId(ctx, "event_sources", sourceId)) return null;
    await (ctx as any).runMutation(api.sources.app.grant, { source: sourceId, action });
    return null;
  },
  // An app watch paused or resumed, or polled now (sources/app.ts setWatchPaused, pollWatchNow).
  setOpsAppWatchPaused: async (ctx, _userId, [sourceId, watch, paused]: [string, string, boolean]) => {
    if (!opsRowId(ctx, "event_sources", sourceId) || typeof watch !== "string") return null;
    await (ctx as any).runMutation(api.sources.app.setWatchPaused, { source: sourceId, watch, paused: !!paused });
    return null;
  },
  pollOpsAppWatch: async (ctx, _userId, [sourceId, watch]: [string, string]) => {
    if (!opsRowId(ctx, "event_sources", sourceId) || typeof watch !== "string") return null;
    await (ctx as any).runMutation(api.sources.app.pollWatchNow, { source: sourceId, watch });
    return null;
  },
  revokeOpsAction: async (ctx, _userId, [sourceId, action]: [string, string]) => {
    if (!opsRowId(ctx, "event_sources", sourceId)) return null;
    await (ctx as any).runMutation(api.sources.app.revoke, { source: sourceId, action });
    return null;
  },
  // The two writes whose answer is shown once: the ingest key leaves the
  // backend only here, and only to the person who asked.
  createOpsSource: async (ctx, _userId, [input]: [{ name: string; provider: "sdk" | "http" | "sentry" | "posthog" | "app"; workspace: "personal" | "team"; team_id?: string; config?: { projects?: string[] }; base_url?: string }]) => {
    const projects = Array.isArray(input.config?.projects) ? input.config.projects.filter((p) => typeof p === "string") : undefined;
    const res = await (ctx as any).runMutation(api.ingest.createSource, {
      name: input.name,
      provider: input.provider,
      workspace: input.workspace,
      team_id: input.workspace === "team" && input.team_id && opsRowId(ctx, "teams", input.team_id) ? input.team_id : undefined,
      ...(projects?.length ? { config: { projects } } : {}),
      ...(input.provider === "app" && typeof input.base_url === "string" && input.base_url.trim() ? { base_url: input.base_url.trim() } : {}),
    });
    return { source_id: res.source._id, short_id: res.source.short_id, name: res.source.name, workspace: res.source.workspace, ingest_key: res.ingest_key ?? null };
  },
  rotateOpsSourceKey: async (ctx, _userId, [id, endOld]: [string, boolean?]) => {
    if (!opsRowId(ctx, "event_sources", id)) return null;
    const res = await (ctx as any).runMutation(api.ingest.rotateKey, { source: id, ...(endOld === true ? { end_old: true } : {}) });
    return { ingest_key: res.ingest_key, key_prefix: res.source.key_prefix ?? null };
  },
  endOpsSourceOldKey: async (ctx, _userId, [id]: [string]) => {
    if (!opsRowId(ctx, "event_sources", id)) return null;
    await (ctx as any).runMutation(api.ingest.endOldKey, { source: id });
    return null;
  },

  // Saved views. Creates carry a client_key so a retry returns the same row
  // rather than a second copy of the view (savedViews.webCreate is idempotent
  // on that key), and the optimistic stub supersedes onto it.
  // Local-first team create (inboxStore.createTeam). The mutation writes the
  // canonical users.active_team_id; the ui mirror patched above carried the
  // client's stub id, so rewrite it with the real id in the same transaction.
  // The stub id doubles as the idempotency key: a replayed dispatch returns
  // the team the first run made instead of minting a duplicate.
  dispatchCreateTeam: async (ctx, userId, [stubId, opts]: [string, { name: string; icon?: string; icon_color?: string; discoverable?: boolean }]) => {
    const teamId = await (ctx as any).runMutation(api.teams.createTeam, {
      name: opts.name,
      icon: opts.icon,
      icon_color: opts.icon_color,
      client_key: stubId,
      ...(opts.discoverable ? { discoverable: true } : {}),
    });
    await applyPatches(ctx, userId, {
      client_state: { _: { ui: { active_team_id: teamId } } },
    });
    return teamId;
  },
  // Local-first team delete (inboxStore.deleteTeam). The mutation repoints the
  // canonical users.active_team_id when it named the team; the ui mirror
  // already moved to the client's fallback, so re-stamp it with the server's
  // answer in the same transaction. Both apply the oldest-membership rule.
  // `permanent`: a regulated team's data destroyed for good (regulatedDeletion.destroyTeam).
  dispatchDeleteTeam: async (ctx, userId, [teamId, confirmName, , permanent]: [string, string, string | undefined, boolean?]) => {
    const result = await (ctx as any).runMutation(permanent ? api.regulatedDeletion.destroyTeam : api.teams.deleteTeam, {
      team_id: teamId,
      confirm_name: confirmName,
    });
    await applyPatches(ctx, userId, {
      client_state: { _: { ui: { active_team_id: result?.active_team_id ?? undefined } } },
    });
    return result;
  },
  // Team settings and membership (inboxStore renameTeam and the rest): each
  // runs the teams mutation the settings pages used to call themselves.
  renameTeam: async (ctx, _userId, [teamId, name]: [string, string]) => {
    return await ctx.runMutation!((api as any).teams.renameTeam, { team_id: teamId as Id<"teams">, name });
  },
  updateTeamIcon: async (ctx, _userId, [teamId, fields]: [string, { icon?: string; icon_color?: string }]) => {
    return await ctx.runMutation!((api as any).teams.updateTeamIcon, { team_id: teamId as Id<"teams">, icon: fields.icon, icon_color: fields.icon_color });
  },
  updateTeamTaskStatuses: async (ctx, _userId, [teamId, statuses]: [string, { id: string; name: string; category: string; color?: string }[]]) => {
    return await ctx.runMutation!((api as any).teams.updateTaskStatuses, { team_id: teamId as Id<"teams">, statuses });
  },
  setTeamDefaultFlow: async (ctx, _userId, [teamId, slug]: [string, string | null]) => {
    return await ctx.runMutation!((api as any).teams.setDefaultFlow, { team_id: teamId as Id<"teams">, slug });
  },
  setTeamAppsPolicy: async (ctx, _userId, [teamId, fields]: [string, { install?: boolean; full_access?: boolean }]) => {
    return await ctx.runMutation!((api as any).teams.setAppsPolicy, { team_id: teamId as Id<"teams">, install: fields.install, full_access: fields.full_access });
  },
  setTeamRecordHuddles: async (ctx, _userId, [teamId, on]: [string, boolean]) => {
    return await ctx.runMutation!((api as any).teams.setRecordHuddles, { team_id: teamId as Id<"teams">, on });
  },

  setTeamWorkspaceAgent: async (ctx, _userId, [teamId, roleId]: [string, string | null]) => {
    return await ctx.runMutation!((api as any).anchors.setWorkspaceAgent, { team_id: teamId as Id<"teams">, role_id: roleId as Id<"org_roles"> | null });
  },
  setTeamMemberRole: async (ctx, _userId, [teamId, userId, role]: [string, string, "member" | "admin"]) => {
    return await ctx.runMutation!((api as any).teams.setMemberRole, { team_id: teamId as Id<"teams">, member_user_id: userId as Id<"users">, role });
  },
  setTeamMemberWorkingDays: async (ctx, _userId, [teamId, userId, days]: [string, string, number[] | null]) => {
    return await ctx.runMutation!((api as any).decisionAreas.setWorkingDays, { team_id: teamId as Id<"teams">, member_user_id: userId as Id<"users">, days });
  },
  // Local-first leave (inboxStore.leaveTeam): the viewer ends their own
  // membership. Like dispatchDeleteTeam, endMembership repoints the canonical
  // active team when it named this one, so the ui mirror takes the server's answer.
  dispatchLeaveTeam: async (ctx, userId, [teamId]: [string, string | undefined]) => {
    const result = await ctx.runMutation!((api as any).teams.leaveTeam, { team_id: teamId as Id<"teams"> });
    await applyPatches(ctx, userId, {
      client_state: { _: { ui: { active_team_id: result?.active_team_id ?? undefined } } },
    });
    return result;
  },
  removeTeamMember: async (ctx, _userId, [teamId, userId]: [string, string]) => {
    return await ctx.runMutation!((api as any).teams.removeMember, { team_id: teamId as Id<"teams">, member_user_id: userId as Id<"users"> });
  },
  createSavedView: async (ctx, userId, [opts]: [any]) => {
    return await (ctx as any).runMutation(api.savedViews.webCreate, opts);
  },
  updateSavedView: async (ctx, userId, [id, fields]: [string, Record<string, any>]) => {
    await (ctx as any).runMutation(api.savedViews.webUpdate, { id, ...fields });
  },
  deleteSavedView: async (ctx, userId, [id]: [string]) => {
    await (ctx as any).runMutation(api.savedViews.webDelete, { id });
  },
  setModEnabled: async (ctx, _userId, [id, enabled]: [string, boolean]) => {
    await (ctx as any).runMutation((api as any).mods.webSetEnabled, { id, enabled });
  },
  setModLocalDevice: async (ctx, _userId, [id, device, on]: [string, string, boolean]) => {
    await (ctx as any).runMutation((api as any).mods.webSetLocalDevice, { id, device, on });
  },
  createModObject: async (ctx, _userId, [opts]: [any]) => {
    return await (ctx as any).runMutation((api as any).modObjects.webCreate, opts);
  },
  updateModObject: async (ctx, _userId, [id, patch]: [string, Record<string, unknown>]) => {
    await (ctx as any).runMutation((api as any).modObjects.webUpdate, { id, ...patch });
  },

  linkEntityConversation: async (ctx, userId, [opts]: [any]) => {
    return await (ctx as any).runMutation(api.conversationLinks.webLinkConversation, opts);
  },
  unlinkEntityConversation: async (ctx, userId, [id]: [string]) => {
    await (ctx as any).runMutation(api.conversationLinks.webUnlinkConversation, { id });
  },

  // The client already removed the permission card (store resolvePermission).
  resolvePermission: async (ctx, _userId, [permissionId, status, opts]: [string, "approved" | "denied", { message?: string; remember?: boolean }?]) => {
    return await (ctx as any).runMutation(api.permissions.updatePermissionStatus, {
      permission_id: permissionId as Id<"pending_permissions">,
      status,
      ...(opts?.message ? { message: opts.message } : {}),
      ...(opts?.remember ? { remember: true } : {}),
    });
  },
  // The client already shows the stub (store addPermissionRule).
  addPermissionRule: async (ctx, _userId, [rule]: [{ project: string; scope: string; permission: string; pattern: string; action: "allow" | "deny" }]) => {
    await (ctx as any).runMutation(api.permissionRules.add, {
      project: rule.project, scope: rule.scope, permission: rule.permission, pattern: rule.pattern, action: rule.action,
    });
  },
  // The client already removed the row (store removePermissionRule).
  // A stub's add rides the outbox ahead of this, so its row exists by now and
  // is found by its fields.
  removePermissionRule: async (ctx, _userId, [ruleId, rule]: [string, { project: string; scope: string; permission: string; pattern: string; action: "allow" | "deny" }?]) => {
    if (isServerId(ruleId)) {
      await (ctx as any).runMutation(api.permissionRules.remove, { rule_id: ruleId as Id<"permission_rules"> });
    } else if (rule) {
      await (ctx as any).runMutation(api.permissionRules.remove, { match: { project: rule.project, scope: rule.scope, permission: rule.permission, pattern: rule.pattern, action: rule.action } });
    }
  },
  // The client already shows the run as running (store respondToGate).
  respondToGate: async (ctx, _userId, [runId, response]: [string, string], result?: { agent?: boolean }) => {
    await (ctx as any).runMutation(api.workflow_runs.respondToGate, {
      id: runId as Id<"workflow_runs">,
      response, ...(result?.agent ? { agent_tab: true } : {}),
    });
  },

  toggleBookmark: async (ctx, userId, [conversationId, messageId]: [string, string]) => {
    return await (ctx as any).runMutation(api.bookmarks.toggleBookmark, {
      conversation_id: conversationId,
      message_id: messageId,
    });
  },

  // Manual presence status from the avatar-bar hover card. The client already
  // flipped its local roster row (store setMyStatus); this is the
  // authoritative write.
  setMyStatus: async (ctx, userId, [status]: ["available" | "busy" | "away"]) => {
    await (ctx as any).runMutation(api.users.updateProfile, { status });
  },

  // Profile fields from settings (store updateMyProfile), the same shape as
  // the status above.
  updateMyProfile: async (ctx, userId, [patch]: [Record<string, string>]) => {
    await (ctx as any).runMutation(api.users.updateProfile, patch);
  },

  // The canonical workspace pointer (store setActiveTeamPointer, through
  // useSwitchWorkspace). The client already re-scoped; this is the
  // authoritative write, membership-checked by the mutation.
  setActiveTeamPointer: async (ctx, userId, [teamId]: [string | null]) => {
    await (ctx as any).runMutation(api.teams.setActiveTeam, { team_id: teamId ?? undefined });
  },

  // The walkie door, from settings (store setWalkiePref). Same shape as the
  // status above: the client already closed or opened its own door, this is the
  // authoritative write.
  setWalkiePref: async (ctx, userId, [pref]: ["team" | "off"]) => {
    await (ctx as any).runMutation(api.users.updateProfile, { walkie_pref: pref });
  },

  // A device's timezone for a profile that has none (store adoptTimezone).
  adoptTimezone: async (ctx, userId, [timezone]: [string]) => {
    await (ctx as any).runMutation(api.users.adoptTimezone, { timezone });
  },

  // Cloud session sync (Claude Code, Cursor Cloud), from the sync settings
  // page (store setCloudSessionSync). The client already flipped its own copy; this is the
  // authoritative write, and every daemon picks it up on its next heartbeat.
  setCloudSessionSync: async (ctx, userId, [source, enabled]: [CloudSessionSource, boolean]) => {
    const spec = CLOUD_SESSION_SOURCES[source];
    if (!spec) throw new Error(`Unknown cloud session source: ${source}`);
    await (ctx as any).runMutation(api.users.updateSyncSettings, { [spec.field]: enabled });
  },
  // One folder into the person's sync (store syncFolder).
  syncFolder: async (ctx, userId, [folder]: [string]) => {
    await (ctx as any).runMutation(api.users.syncFolder, { folder });
  },
  // Web builds from before setCloudSessionSync still send this.
  setClaudeCloudSync: async (ctx, userId, [enabled]: [boolean]) => {
    await (ctx as any).runMutation(api.users.updateSyncSettings, { claude_cloud_sync: enabled });
  },

  // Snooze, from the receiver strip (store snoozeWalkie). On the user doc
  // rather than in the client prefs bag because "leave me alone" is a
  // statement about the person: it has to hold on every device they are
  // signed in on, and the door is decided per client.
  snoozeWalkie: async (ctx, userId, [until]: [number]) => {
    await (ctx as any).runMutation(api.users.updateProfile, { walkie_snoozed_until: until });
  },

  // Trigger verbs (store triggerAction / deleteTrigger). The client flipped
  // the agent_tasks row on its draft; these run the real mutations, which own
  // leases, rescheduling and the run-now kick.
  // runNow may carry a focus for that one run (orgReview.ts); the other verbs ignore it.
  triggerAction: async (
    ctx,
    userId,
    [taskId, verb, focus]: [string, "pause" | "resume" | "runNow" | "cancel" | "reactivate", string?],
  ) => {
    const fn = {
      pause: api.agentTasks.webPause,
      resume: api.agentTasks.webResume,
      runNow: api.agentTasks.webRunNow,
      cancel: api.agentTasks.webCancel,
      reactivate: api.agentTasks.webReactivate,
    }[verb];
    if (!fn) throw new Error(`Unknown trigger verb: ${verb}`);
    return await (ctx as any).runMutation(fn, { task_id: taskId, ...(verb === "runNow" && focus ? { focus } : {}) });
  },
  deleteTrigger: async (ctx, userId, [taskId]: [string]) => {
    await (ctx as any).runMutation(api.agentTasks.webDelete, { task_id: taskId });
  },
  // A project's new source (store addProjectSource); the row carries the stub's key.
  addProjectSource: async (ctx, userId, [projectId, source, clientKey]: [string, { channel_id?: string; event?: string }, string]) => {
    return await (ctx as any).runMutation(api.projectSources.webAddSource, {
      project_id: projectId,
      ...(source.channel_id ? { channel_id: source.channel_id } : { event: source.event }),
      client_key: clientKey,
    });
  },
  // A hosted conversation's Stop (store stopHostedTurn): the client settled
  // the row on its draft; the engine ends the running turn
  // (assistant/turns.ts stopRunningTurn).
  stopHostedTurn: async (ctx, userId, [conversationId]: [string]) => {
    return await (ctx as any).runMutation(api.assistant.entry.stop, { conversation_id: conversationId });
  },
  setTriggerInterval: async (ctx, userId, [taskId, intervalMs]: [string, number]) => {
    return await (ctx as any).runMutation(api.agentTasks.webUpdate, { task_id: taskId, interval_ms: intervalMs });
  },
  // The triggers page's edit form, and its undo with the prior values. A
  // trigger that ran or ended in the meantime refuses the edit; throwing makes
  // the refusal permanent, so the client takes its optimistic edit back.
  editTrigger: async (ctx, userId, [taskId, fields]: [string, Record<string, unknown>]) => {
    const ok = await (ctx as any).runMutation(api.agentTasks.webUpdate, { ...fields, task_id: taskId });
    if (ok === false) throw new Error("This trigger can no longer be edited: it is running or finished");
    return ok;
  },

  markNotificationRead: async (ctx, _userId, [id]: [string]) => await (ctx as any).runMutation(api.notifications.markAsRead, { notificationId: id }),
  markNotificationsRead: async (ctx, _userId, [ids]: [string[]]) => await (ctx as any).runMutation(api.notifications.markManyAsRead, { notificationIds: ids }),
  markAllNotificationsRead: async (ctx) => await (ctx as any).runMutation(api.notifications.markAllAsRead, {}),

  // Result-dependent creates carry a client-minted command id in their durable
  // outbox result. Exact replay returns the stored receipt instead of inserting
  // a duplicate, and the receipt's canonical id resumes navigation/assignment.
  createBucket: async (ctx, userId, [opts]: [{ name: string; color?: string }], result) => {
    // Backward compatibility for an outbox entry persisted by an older client,
    // before receiptActionVersion existed. New calls always take the V2 path.
    if (!hasReceiptCommandId(result)) {
      return await createBucketForUser(ctx as any, userId, opts);
    }
    const continuation = validatedCreateContinuation("createBucket", result);
    if (continuation?.kind === "assignBucket") {
      return await createBucketWithAssignmentsV2ForUser(
        ctx as any,
        userId,
        {
          commandId: receiptCommandId("createBucket", result),
          name: opts.name,
          color: opts.color,
          conversationIds: continuation.conversationIds as Id<"conversations">[],
        },
      );
    }
    return await ctx.runMutation!(api.buckets.webCreateV2, {
      command_id: receiptCommandId("createBucket", result),
      name: opts.name,
      ...(opts.color ? { color: opts.color } : {}),
    });
  },

  updateBucket: async (
    ctx,
    _userId,
    [bucketId, fields]: [
      string,
      {
        name?: string;
        color?: string;
        sort_order?: number;
        archived_at?: number | null;
      },
    ],
    result,
  ) => {
    // Rollback mode has already applied the ordinary compatibility patches.
    if (!hasReceiptCommandId(result)) return;
    // An edit against a still-optimistic label stub (created, then renamed /
    // archived / reordered before its server row landed) can never land: the
    // args froze the stub id, which no server row will ever carry. Reject it
    // as data — the store rolls the field back — instead of letting the v.id
    // validator throw a permanent error on a must-deliver receipt entry that
    // would then re-fire on every boot forever.
    const realBucketId = ctx.db.normalizeId("inbox_buckets", bucketId);
    if (!realBucketId) {
      return await runLocalCommand(ctx as any, {
        principalId: _userId,
        commandId: receiptCommandId("updateBucket", result),
        commandName: "buckets.update/v2",
        arguments: { bucketId, fields },
      }, async () => ({
        status: "rejected",
        code: "NOT_FOUND",
        message: "Label not found",
      }));
    }
    return await ctx.runMutation!(api.buckets.webUpdateV2, {
      command_id: receiptCommandId("updateBucket", result),
      bucket_id: realBucketId,
      ...(fields.name !== undefined ? { name: fields.name } : {}),
      ...(fields.color !== undefined
        ? { color: fields.color === null ? null : fields.color }
        : {}),
      ...(fields.sort_order !== undefined ? { sort_order: fields.sort_order } : {}),
      ...(fields.archived_at !== undefined
        ? { archived: fields.archived_at !== null }
        : {}),
    });
  },

  // Teammate comment writes delegate to receipt-backed public mutations (which
  // carry notification / mention / fork and complete-view revision logic). The
  // store has already painted the optimistic state.
  addComment: async (ctx, _userId, _args, result) => {
    const r = receiptLocalResult<{
      conversationId: string;
      content: string;
      messageId?: string;
      parentCommentId?: string;
      filePath?: string;
      lineNumber?: number;
      anchorLines?: CodeAnchorText;
      clientId: string;
      commandId?: string;
    }>(result);
    return ctx.runMutation!(api.comments.addCommentV2, {
      command_id: receiptOrLegacyCommandId(
        "addComment",
        result,
        `legacy-comments-create:${r.clientId}`,
      ),
      conversation_id: r.conversationId as Id<"conversations">,
      content: r.content,
      message_id: r.messageId ? (r.messageId as Id<"messages">) : undefined,
      parent_comment_id: r.parentCommentId ? (r.parentCommentId as CommentId) : undefined,
      file_path: r.filePath || undefined,
      line_number: typeof r.lineNumber === "number" ? r.lineNumber : undefined,
      anchor_lines: r.anchorLines,
      client_id: r.clientId,
    });
  },
  editComment: async (ctx, _userId, args, result) => {
    // Backward compatibility for a generic editComment entry persisted before
    // this action became receipt-aware. It has no rollback snapshot or
    // conversation/client identity, so use the original authoritative mutation.
    if (!hasReceiptCommandId(result)) {
      const [commentId, content] = args as [string, string];
      if (!commentId || commentId.startsWith("commentstub")) return;
      return ctx.runMutation!(api.comments.updateComment, {
        comment_id: commentId as CommentId,
        content,
      });
    }
    const r = receiptLocalResult<{
      commentId?: string;
      conversationId?: string;
      clientId?: string;
      content: string;
      previousContent: string;
      commandId?: string;
    }>(result);
    if (!r?.conversationId || (!r.commentId && !r.clientId)) {
      return {
        receiptVersion: 1,
        commandId: receiptCommandId("editComment", result),
        commandName: "comments.update/v2",
        status: "rejected",
        rejection: {
          code: "MISSING_LOCAL_CONTEXT",
          message: "The comment is no longer available to edit",
        },
        coverage: [],
        retryUntil: null,
      };
    }
    return ctx.runMutation!(api.comments.updateCommentV2, {
      command_id: receiptCommandId("editComment", result),
      conversation_id: r.conversationId as Id<"conversations">,
      ...(r.commentId ? { comment_id: r.commentId as CommentId } : {}),
      ...(r.clientId ? { client_id: r.clientId } : {}),
      content: r.content,
    });
  },
  deleteComment: async (ctx, _userId, _args, result) => {
    const r = receiptLocalResult<{
      commentId?: string;
      conversationId?: string;
      clientId?: string;
      commandId?: string;
    }>(result);
    // New optimistic deletes retain the conversation/client identity, allowing
    // an add→delete pair parked in one outbox to delete the real row after the
    // idempotent add lands. Legacy cached rows without that context still use
    // the original id-based mutation.
    if (r.conversationId && (r.commentId || r.clientId)) {
      return ctx.runMutation!(api.comments.deleteCommentV2, {
        command_id: receiptOrLegacyCommandId(
          "deleteComment",
          result,
          `legacy-comments-delete:${r.clientId || r.commentId}`,
        ),
        conversation_id: r.conversationId as Id<"conversations">,
        ...(r.commentId ? { comment_id: r.commentId as CommentId } : {}),
        ...(r.clientId ? { client_id: r.clientId } : {}),
      });
    }
    if (!r.commentId || r.commentId.startsWith("commentstub")) return;
    return ctx.runMutation!(api.comments.deleteComment, {
      comment_id: r.commentId as CommentId,
    });
  },
  // Thread resolution is idempotent (stamp/clear the same fields), so the
  // plain optimistic-action path is enough — no receipt machinery needed.
  resolveCommentThread: async (
    ctx,
    _userId,
    [conversationId, anchor, resolved]: [string, { messageId?: string; filePath?: string; lineNumber?: number } | undefined, boolean],
  ) => {
    if (!isServerId(conversationId)) return;
    return ctx.runMutation!(api.comments.resolveThread, {
      conversation_id: conversationId as Id<"conversations">,
      message_id: anchor?.messageId && isServerId(anchor.messageId)
        ? (anchor.messageId as Id<"messages">)
        : undefined,
      file_path: anchor?.filePath || undefined,
      line_number: typeof anchor?.lineNumber === "number" ? anchor.lineNumber : undefined,
      resolved: !!resolved,
    });
  },

  // Code review threads (review_comments). The server settles a whole thread
  // from any one comment in it, so one call per gesture is enough; a stub
  // (no server row yet) has nothing to resolve.
  // One Ship control (ship.ts): the store paints the press on shipTargets,
  // this starts it. A press on a target that is not a server row yet waits.
  startShip: async (ctx, userId, [target, clientKey, decisionId]: [{ kind: "task" | "conversation" | "pull_request"; id: string }, string, string | undefined], result?: { agent?: boolean }) => {
    if (!isServerId(target?.id)) throw new Error("Nothing to ship yet");
    return await startShipCore(ctx as any, userId, target, { clientKey, decisionId, agentTab: !!result?.agent, signed_in: true });
  },
  setPrShepherd: async (ctx, _userId, [prId, conversationId, enabled]: [string, string | undefined, boolean]) => {
    return await ctx.runMutation!((api as any).prShepherd.setShepherd, { pr_id: prId, ...(conversationId ? { conversation_id: conversationId } : {}), enabled });
  },
  assignTaskToAgent: async (ctx, _userId, [shortId, agentType, initialMessage]: [string, string, string | undefined]) => {
    return await ctx.runMutation!((api as any).tasks.assignToAgent, { short_id: shortId, agent_type: agentType, ...(initialMessage !== undefined ? { initial_message: initialMessage } : {}) });
  },
  // Project updates (the project page's Updates tab). The store paints each
  // gesture on projectUpdates first; these run the web mutations. A post's
  // stub is keyed by its client_key, which the row carries, so the echo
  // supersedes it; a write against a stub not yet created waits (null).
  postProjectUpdate: async (ctx, _userId, [projectId, update]: [string, { client_key: string; body: string; title?: string }]) => {
    return ctx.runMutation!(api.projectUpdates.webPost, {
      project_id: projectId as Id<"projects">,
      body: update.body,
      client_key: update.client_key,
      ...(update.title ? { title: update.title } : {}),
    });
  },
  commentProjectUpdate: async (ctx, _userId, [updateId, text]: [string, string]) => {
    if (!isServerId(updateId)) throw new Error("Update not created yet");
    return ctx.runMutation!(api.projectUpdates.webComment, { update_id: updateId as Id<"project_updates">, text });
  },
  editProjectUpdate: async (ctx, _userId, [updateId, body]: [string, string]) => {
    if (!isServerId(updateId)) throw new Error("Update not created yet");
    return ctx.runMutation!(api.projectUpdates.webEdit, { id: updateId as Id<"project_updates">, body });
  },
  deleteProjectUpdate: async (ctx, _userId, [updateId]: [string]) => {
    if (!isServerId(updateId)) return null;
    return ctx.runMutation!(api.projectUpdates.webDelete, { id: updateId as Id<"project_updates"> });
  },
  resolveCodeCommentThread: async (ctx, _userId, [commentIds, resolved]: [string[], boolean]) => {
    const id = (commentIds ?? []).find((c) => isServerId(c));
    if (!id) return;
    return ctx.runMutation!(resolved ? api.codeComments.resolve : api.codeComments.unresolve, {
      comment_id: id as Id<"review_comments">,
    });
  },
  editCodeComment: async (ctx, _userId, [commentId, content]: [string, string]) => {
    if (!isServerId(commentId)) return;
    return ctx.runMutation!(api.codeComments.update, {
      comment_id: commentId as Id<"review_comments">,
      content,
    });
  },
  deleteCodeComment: async (ctx, _userId, [commentId]: [string]) => {
    if (!isServerId(commentId)) return;
    return ctx.runMutation!(api.codeComments.remove, {
      comment_id: commentId as Id<"review_comments">,
    });
  },
  askAgentInThread: async (ctx, _userId, _args, result) => {
    const r = receiptLocalResult<{
      conversationId: string;
      messageId?: string;
      filePath?: string;
      lineNumber?: number;
      clientId: string;
      commandId?: string;
    }>(result);
    return ctx.runMutation!(api.comments.askAgentInThreadV2, {
      command_id: receiptOrLegacyCommandId(
        "askAgentInThread",
        result,
        `legacy-comments-ask:${r.clientId}`,
      ),
      conversation_id: r.conversationId as Id<"conversations">,
      message_id: r.messageId ? (r.messageId as Id<"messages">) : undefined,
      file_path: r.filePath || undefined,
      line_number: typeof r.lineNumber === "number" ? r.lineNumber : undefined,
      client_id: r.clientId,
    });
  },

  // Exclusive per-user filing: upsert the single (user, conversation) row.
  // bucketId null = unassign (tombstone row, never deleted — delta sync).
  // Returns the gate it stopped at (or "ok") so a silent no-op is debuggable
  // from the client (`await store.assignSessionToBucket(...)`).
  assignSessionToBucket: async (
    ctx,
    userId,
    [convId, bucketId]: [string, string | null],
    result,
  ) => {
    if (hasReceiptCommandId(result)) {
      // Client stub ids reach this dispatch by design (fork label inheritance
      // sends the local fork id; the server files the fork itself via
      // inheritLabelAssignment). They must not hit webAssignV2's v.id
      // validators: an ArgumentValidationError is permanent AND receipt
      // entries are must-deliver, so the outbox would re-fire the refusal —
      // and its error toast — on every boot forever. Acknowledge the no-op
      // with a durable receipt instead, mirroring the legacy gate results.
      const realConvId = ctx.db.normalizeId("conversations", convId);
      const realBucketId = bucketId ? ctx.db.normalizeId("inbox_buckets", bucketId) : null;
      if (!realConvId || (bucketId && !realBucketId)) {
        return await runLocalCommand(ctx as any, {
          principalId: userId,
          commandId: receiptCommandId("assignSessionToBucket", result),
          commandName: "buckets.assign/v2",
          arguments: { conversationId: convId, bucketId: bucketId ?? undefined },
        }, async () => ({
          status: "acknowledged",
          result: { gate: !realConvId ? "conv_not_found" : "bucket_not_owned" },
          coverageViews: [],
        }));
      }
      return await ctx.runMutation!(api.buckets.webAssignV2, {
        command_id: receiptCommandId("assignSessionToBucket", result),
        conversation_id: realConvId,
        ...(realBucketId ? { bucket_id: realBucketId } : {}),
      });
    }
    let conv: any = null;
    let convErr: string | null = null;
    try {
      conv = await ctx.db.get(convId as Id<"conversations">);
    } catch (e: any) {
      convErr = String(e?.message || e);
    }
    if (!conv) return { gate: "conv_not_found", convErr };
    if (!(await canFileConversation(ctx as any, userId, conv))) return { gate: "conv_not_owned" };
    if (bucketId) {
      const bucket = await ctx.db.get(bucketId as Id<"inbox_buckets">).catch(() => null);
      if (!bucket || String((bucket as any).user_id) !== String(userId)) return { gate: "bucket_not_owned" };
    }
    // Shared with the CLI's `cast label set/clear` — see buckets.assignConversationToBucketForUser.
    await assignConversationToBucketForUser(
      ctx as any,
      userId,
      convId as Id<"conversations">,
      (bucketId ?? null) as Id<"inbox_buckets"> | null
    );
    return { gate: "ok" };
  },

  createDoc: async (ctx, userId, [opts]: [any], result) => {
    if (!hasReceiptCommandId(result)) {
      return await ctx.runMutation!(api.docs.webCreate, opts);
    }
    validatedCreateContinuation("createDoc", result);
    return await runReceiptBackedCreate(ctx, userId, {
      action: "createDoc",
      commandName: "docs.create/v2",
      arguments: opts,
      result,
      create: () => ctx.runMutation!(api.docs.webCreate, opts),
    });
  },
  createPlan: async (ctx, userId, [opts]: [any], result) => {
    if (!hasReceiptCommandId(result)) {
      return await ctx.runMutation!(api.plans.webCreate, opts);
    }
    validatedCreateContinuation("createPlan", result);
    return await runReceiptBackedCreate(ctx, userId, {
      action: "createPlan",
      commandName: "plans.create/v2",
      arguments: opts,
      result,
      create: () => ctx.runMutation!(api.plans.webCreate, opts),
    });
  },
  createProject: async (ctx, userId, [opts]: [any], result) => {
    if (!hasReceiptCommandId(result)) {
      return await ctx.runMutation!(api.projects.webCreate, opts);
    }
    const continuation = validatedCreateContinuation("createProject", result);
    return await runReceiptBackedCreate(ctx, userId, {
      action: "createProject",
      commandName: "projects.create/v2",
      arguments: opts,
      result,
      create: async () => {
        const created = await ctx.runMutation!(api.projects.webCreate, opts);
        if (continuation?.kind === "attachToInitiative") {
          await ctx.runMutation!(api.initiatives.addProject, { id: continuation.initiativeId, project_id: String(created.id) });
        }
        return created;
      },
    });
  },
  promoteDocToPlan: async (ctx, userId, [docId]: [string]) => {
    return await (ctx as any).runMutation(api.docs.webPromoteToPlan, { doc_id: docId });
  },
  ensurePlanDoc: async (ctx, userId, [planId]: [string]) => {
    return await (ctx as any).runMutation(api.plans.ensureDoc, { plan_id: planId });
  },
  // Opening a long conversation written before the navigator's prompt index
  // existed: flag its history once (the mutation no-ops when indexed or running).
  requestNavPromptIndex: async (ctx, userId, [conversationId, shareToken]: [string, string?]) => {
    await (ctx as any).runMutation(api.conversations.backfillNavPrompts, { conversation_id: conversationId, ...(shareToken ? { share_token: shareToken } : {}) });
  },
  // A replay's capture ran past its stored length (the Ops player): the server
  // re-reads the capture and keeps the longer length, so the list agrees.
  checkReplayCaptureLength: async (ctx, userId, [replayId]: [string]) => {
    await (ctx as any).runMutation(api.replays.checkCaptureLength, { replay: replayId });
  },
  publishToDirectory: async (ctx, userId, [opts]: [any]) => {
    return await (ctx as any).runMutation(api.conversations.publishToDirectory, opts);
  },
  moveDoc: async (ctx, userId, [id, parentId, sortOrder]: [string, string?, number?]) => {
    return await (ctx as any).runMutation(api.docs.webMoveDoc, {
      id,
      parent_id: parentId ?? undefined,
      sort_order: sortOrder ?? undefined,
    });
  },

  // ── Team chat ─────────────────────────────────────────────────────────────
  //
  // The store paints every one of these locally and hands delivery to the
  // outbox; here they delegate to the chat mutations, which own authorization,
  // rate limits, mention resolution and the anchor wake. Nothing is re-derived.
  //
  // Every handler refuses a stub id. The store's optimistic rows are keyed by a
  // local `chat…stub-` id until the server row supersedes them, and a gesture
  // that names one (reacting to a message still in flight) has no server row to
  // act on — passing it through would only turn a harmless local race into an
  // argument validation error the outbox then re-drives forever.
  dispatchChatSend: async (
    ctx,
    _userId,
    [channelId, content, clientId, opts]: [
      string,
      string,
      string,
      { threadRootId?: string; broadcast?: boolean; attachments?: any[]; origin?: "agent"; syncLocalOnly?: boolean; contextSessionId?: string }?,
    ],
  ) => {
    if (!isServerId(channelId)) return;
    return await ctx.runMutation!(api.chat.sendMessage, {
      channel_id: channelId as Id<"chat_channels">,
      content,
      ...(opts?.syncLocalOnly ? { sync_local_only: true } : {}),
      // The dedupe key: a re-driven delivery returns the existing row instead of
      // inserting a twin, and does not wake the anchor a second time.
      client_id: clientId,
      ...(opts?.threadRootId && isServerId(opts.threadRootId)
        ? {
          thread_root_id: opts.threadRootId as Id<"chat_messages">,
          ...(opts?.broadcast ? { broadcast: true } : {}),
        }
        : {}),
      ...(opts?.attachments?.length ? { attachments: opts.attachments } : {}),
      ...(opts?.origin ? { origin: opts.origin } : {}),
      ...(opts?.contextSessionId && isServerId(opts.contextSessionId)
        ? { context_session_id: opts.contextSessionId as Id<"conversations"> }
        : {}),
    });
  },
  dispatchChatEdit: async (ctx, _userId, [messageId, content]: [string, string]) => {
    if (!isServerId(messageId)) return;
    return await ctx.runMutation!(api.chat.editMessage, {
      message_id: messageId as Id<"chat_messages">,
      content,
    });
  },
  dispatchChatDelete: async (ctx, _userId, [messageId]: [string]) => {
    if (!isServerId(messageId)) return;
    return await ctx.runMutation!(api.chat.deleteMessage, {
      message_id: messageId as Id<"chat_messages">,
    });
  },
  // An intent, not a state: the mutation splices the caller's own id in or out,
  // so a replayed toggle can never forge or wipe a teammate's reaction.
  toggleChatReaction: async (ctx, _userId, [messageId, emoji]: [string, string]) => {
    if (!isServerId(messageId)) return;
    return await ctx.runMutation!(api.chat.toggleReaction, {
      message_id: messageId as Id<"chat_messages">,
      emoji,
    });
  },
  markChannelRead: async (ctx, _userId, [channelId, lastMessageId]: [string, string?]) => {
    if (!isServerId(channelId)) return;
    return await ctx.runMutation!(api.chat.markRead, {
      channel_id: channelId as Id<"chat_channels">,
      ...(lastMessageId && isServerId(lastMessageId)
        ? { last_read_message_id: lastMessageId as Id<"chat_messages"> }
        : {}),
    });
  },
  // The viewer is looking at this session right now. `at` is the conversation's
  // own updated_at, so the mark the client already rendered is exactly what
  // lands and the card cannot flicker back to unread on the echo.
  writeSessionAck: async (ctx, userId, [conversationId, at]: [string, number?]) => {
    if (!isServerId(conversationId)) return;
    return await acknowledgeIfReadable(ctx as any, userId, conversationId, typeof at === "number" && at > 0 ? at : undefined);
  },
  // The manual "leave it lit" gesture. Cleared by the next presence ack.
  writeSessionUnread: async (ctx, userId, [conversationId]: [string]) => {
    if (!isServerId(conversationId)) return;
    return await markUnreadIfReadable(ctx as any, userId, conversationId);
  },
  // Two arg shapes: the legacy [rootId] (old bundles and persisted outbox
  // entries, always a chat thread) and [kind, rootKey]. A comment key is
  // `${conversation_id}:${anchor}` and a decision's `decision:${id}`: the id is part of it.
  markThreadRead: async (ctx, _userId, args: [string] | [ThreadKind, string]) => {
    const [kind, rootKey] = args.length >= 2
      ? [args[0] as ThreadKind, String(args[1])]
      : ["chat" as ThreadKind, String(args[0])];
    if (!threadKeyForwardable(kind, rootKey)) return;
    return await ctx.runMutation!(api.threads.markRead, { kind, root_key: rootKey });
  },
  // One thread card's "done": archive the caller's own follow (threads.dismiss
  // deletes their thread_reads row). Same key rules as markThreadRead.
  dismissThread: async (ctx, _userId, args: [ThreadKind, string]) => {
    const [kind, rootKey] = [args[0] as ThreadKind, String(args[1])];
    if (!threadKeyForwardable(kind, rootKey)) return;
    return await ctx.runMutation!(api.threads.dismiss, { kind, root_key: rootKey });
  },
  // Threads' "Mark all read": every workspace, one kind unless "all"; a kind this deployment does not know sweeps nothing.
  markEveryThreadRead: async (ctx, _userId, args: [(ThreadKind | "all")?]) => {
    const kind = args[0] ?? "all";
    if (kind !== "all" && !(THREAD_KIND_NAMES as readonly string[]).includes(kind)) return;
    return await ctx.runMutation!(api.threads.markAllRead, { every_workspace: true, ...(kind === "all" ? {} : { kind }) });
  },
  // The web's optimistic page reply: one comment onto a published page's
  // discussion, deduped server-side on (artifact, client_id) so an outbox
  // retry cannot double-post. Identity resolves from the caller's session.
  addPageComment: async (
    ctx,
    _userId,
    [o]: [{ slug?: string; artifactId?: string; text: string; parentId?: string; clientId: string }],
  ) => {
    if (!o?.text || (!o.slug && !(o.artifactId && isServerId(o.artifactId)))) return;
    return await ctx.runMutation!(api.artifacts.submitComments, {
      ...(o.slug ? { slug: o.slug } : { artifact_id: o.artifactId as Id<"artifacts"> }),
      author_name: "",
      deliver: false,
      from_app: true,
      ...(o.parentId && isServerId(o.parentId) ? { parent_id: o.parentId } : {}),
      client_id: o.clientId,
      comments: [{ text: o.text }],
    });
  },
  // The owner resolving or reopening one comment on a published page (the
  // phone's page screen). Idempotent, so the plain optimistic path is enough.
  resolvePageComment: async (ctx, _userId, [, commentId, resolved]: [string, string, boolean]) => {
    if (!isServerId(commentId)) return;
    return await ctx.runMutation!(api.artifacts.setCommentStatusForApp, {
      comment_id: commentId as Id<"artifact_comments">,
      resolved: !!resolved,
    });
  },
  setChannelNotifyLevel: async (
    ctx,
    _userId,
    [channelId, level]: [string, "all" | "mentions" | "none"],
  ) => {
    if (!isServerId(channelId)) return;
    return await ctx.runMutation!(api.chat.setNotifyLevel, {
      channel_id: channelId as Id<"chat_channels">,
      notify_level: level,
    });
  },
  ...CHAT_THREAD_SIDE_EFFECTS,
  updateChatChannel: async (
    ctx,
    _userId,
    [channelId, fields]: [string, { name?: string; topic?: string }],
  ) => {
    if (!isServerId(channelId)) return;
    return await ctx.runMutation!(api.chat.updateChannel, {
      channel_id: channelId as Id<"chat_channels">,
      ...(fields?.name !== undefined ? { name: fields.name } : {}),
      ...(fields?.topic !== undefined ? { topic: fields.topic } : {}),
    });
  },
  // Slack mirror controls (slackSync). The link row is server-owned; the
  // store patches its copy and this carries the same patch.
  updateChatSlackLink: async (
    ctx,
    _userId,
    [linkId, patch]: [string, { direction?: any; options?: Record<string, boolean>; paused?: boolean; reimport?: boolean }],
  ) => {
    if (!isServerId(linkId)) return;
    return await ctx.runMutation!(api.slackSync.updateLink, {
      link_id: linkId as Id<"slack_channel_links">,
      ...(patch?.direction ? { direction: patch.direction } : {}),
      ...(patch?.options ? { options: patch.options } : {}),
      ...(typeof patch?.paused === "boolean" ? { paused: patch.paused } : {}),
      ...(patch?.reimport ? { reimport: true } : {}),
    });
  },
  unlinkChatSlack: async (ctx, _userId, [linkId]: [string]) => {
    if (!isServerId(linkId)) return;
    return await ctx.runMutation!(api.slackSync.unlinkChannel, { link_id: linkId as Id<"slack_channel_links"> });
  },
  // A team's opt-in feature switch (store setTeamFeature paints the teams row).
  setTeamFeature: async (ctx, _userId, [teamId, feature, enabled]: [string, string, boolean]) => {
    if (!isServerId(teamId)) return;
    return await ctx.runMutation!(api.teamFeatures.setTeamFeature, { team_id: teamId as Id<"teams">, feature: feature as any, enabled: !!enabled });
  },
  // A team's managed policy (store setTeamPolicy paints the teams row).
  setTeamPolicy: async (ctx, _userId, [teamId, policy]: [string, unknown]) => {
    if (!isServerId(teamId)) return;
    return await ctx.runMutation!(api.managedDevices.setTeamPolicy, { team_id: teamId as Id<"teams">, policy });
  },
  // Revoke a managed-devices enrollment token or a device enrollment (store
  // actions paint the settings row).
  revokeEnrollmentToken: async (ctx, _userId, [, tokenId]: [string, string]) => {
    if (!isServerId(tokenId)) return;
    return await ctx.runMutation!(api.managedDevices.revokeEnrollmentToken, { token_id: tokenId as Id<"team_enrollment_tokens"> });
  },
  revokeDeviceEnrollment: async (ctx, _userId, [, enrollmentId]: [string, string]) => {
    if (!isServerId(enrollmentId)) return;
    return await ctx.runMutation!(api.managedDevices.revokeDeviceEnrollment, { enrollment_id: enrollmentId as Id<"device_enrollments"> });
  },
  restoreDeviceEnrollment: async (ctx, _userId, [, enrollmentId]: [string, string]) => {
    if (!isServerId(enrollmentId)) return;
    return await ctx.runMutation!(api.managedDevices.restoreDeviceEnrollment, { enrollment_id: enrollmentId as Id<"device_enrollments"> });
  },
  // Revoke a team read key (store revokeTeamReadKey paints the settings row).
  revokeTeamReadKey: async (ctx, _userId, [teamId, keyId]: [string, string]) => {
    if (!isServerId(teamId) || !isServerId(keyId)) return;
    return await ctx.runMutation!(api.teamReadKeys.revoke, { team_id: teamId as Id<"teams">, key_id: keyId as Id<"team_read_keys"> });
  },
  // A team's monthly model budget (store setTeamBudget paints the settings row).
  setTeamBudget: async (ctx, _userId, [teamId, capUsd]: [string, number]) => {
    if (!isServerId(teamId)) return;
    return await ctx.runMutation!(api.modelCalls.setTeamBudget, { team_id: teamId as Id<"teams">, cap_usd: capUsd });
  },
  // The viewer's default model for one agent client (store setDefaultModel
  // paints currentUser.default_models).
  setDefaultModel: async (ctx, _userId, [agent, model]: [string, string | null]) => {
    return await ctx.runMutation!(api.users.updateDefaultModel, { agent, model: model ?? null });
  },
  // The agents the viewer's pickers show (store setPinnedAgents paints
  // currentUser.pinned_agents).
  setPinnedAgents: async (ctx, _userId, [agents]: [string[]]) => {
    return await ctx.runMutation!(api.users.setPinnedAgents, { agents });
  },
  // "Only my top priorities" (store setPriorityFocus paints currentUser.priority_focus first).
  setPriorityFocus: async (ctx, _userId, [workspace, top]: [string, number | null]) => {
    return await ctx.runMutation!(api.priorityFocus.set, { workspace, top });
  },
  setSessionNotify: async (ctx, _userId, [conversation_id, level]: [string, any]) => ctx.runMutation!(api.sessionWatch.setLevel, { conversation_id, level }),
  setAgentPermissionModes: async (ctx, _userId, [modes]: [Record<string, any>]) => {
    return await ctx.runMutation!(api.users.updateAgentPermissionModes, modes as any);
  },
  setClaudeBackend: async (ctx, _userId, [backend]: ["sdk" | "tmux"]) => {
    return await ctx.runMutation!(api.users.setClaudeBackend, { backend });
  },
  setAgentDefaultParams: async (ctx, _userId, [agent, params]: [string, Record<string, string>]) => {
    return await ctx.runMutation!(api.users.updateAgentDefaultParams, { agent: agent as any, params });
  },
  // A huddle's flags, flipped from inside it (store setRoomLocked /
  // setRoomTranscribeOff paint the callRooms row first).
  setRoomLocked: async (ctx, _userId, [roomKey, locked]: [string, boolean]) => {
    return await ctx.runMutation!(api.calls.setRoomLocked, { room_key: roomKey, locked: !!locked });
  },
  // The huddle's stage (store pinToStage / unpinFromStage paint the callStagePins row first).
  pinToStage: async (ctx, _userId, [roomKey, ref]: [string, string]) => {
    return await ctx.runMutation!(api.callStage.pin, { room_key: roomKey, ref });
  },
  unpinFromStage: async (ctx, _userId, [roomKey, ref]: [string, string]) => {
    return await ctx.runMutation!(api.callStage.unpin, { room_key: roomKey, ref });
  },
  pinCallBoard: async (ctx, _userId, [roomKey]: [string]) => {
    return await ctx.runMutation!(api.callStage.pinCallBoard, { room_key: roomKey });
  },
  openCallBoard: async (ctx, _userId, [roomKey]: [string]) => {
    return await ctx.runMutation!(api.callStage.openCallBoard, { room_key: roomKey });
  },
  // The call's Scribe (web useScribe): the claim answer goes back to the
  // inviter, who spawns the agent only when it claimed the slot.
  inviteScribe: async (ctx, _userId, [roomKey, auto]: [string, boolean?]) => {
    return await ctx.runMutation!(api.transcriptsScribe.inviteScribe, { room_key: roomKey, ...(auto ? { auto: true } : {}) });
  },
  removeScribe: async (ctx, _userId, [roomKey, which]: [string, { target: string } | { claim: number } | { give_back: number }]) => {
    return await ctx.runMutation!(api.transcriptsScribe.removeScribe, { room_key: roomKey, ...which });
  },
  // Point a live call's words at a session, doc or Slack thread (web useCallFeed),
  // or seat the Scribe session a claimer spawned (lib/calls/scribeInvite).
  addLiveRoute: async (
    ctx,
    _userId,
    [transcriptId, route]: [string, { kind: "session" | "doc" | "slack"; target: string; mode: "live" | "after"; face?: boolean; role?: "scribe"; claim?: number }],
  ) => {
    return await ctx.runMutation!(api.transcripts.addRoute, { transcript_id: transcriptId as any, ...route });
  },
  setRoomTranscribeOff: async (ctx, _userId, [roomKey, off]: [string, boolean]) => {
    return await ctx.runMutation!(api.calls.setRoomTranscribeOff, { room_key: roomKey, off: !!off });
  },
  // Record and Stop (store setRoomRecording paints the callRooms mark first).
  // A press is a moment, and this write rides a durable outbox: one that
  // arrives long after it was made (parked through an outage, replayed when
  // the tab reloads) is refused, so a room is never filmed, or a run ended,
  // by a press nobody is still making (shared recordingPressStale). Thrown,
  // so the client reads it as final and drops the row. A Stop carries the
  // run its mark showed (`runId`), so one landing late never ends a run
  // somebody started after it was pressed.
  setRoomRecording: async (ctx, _userId, [roomKey, on, pressedAt, runId]: [string, boolean, number | undefined, string | undefined]) => {
    if (recordingPressStale(pressedAt, Date.now())) throw new Error(recordingPressStaleWords(!!on));
    return on
      ? await ctx.runMutation!(api.callRecordings.startRecording, { room_key: roomKey })
      : await ctx.runMutation!(api.callRecordings.stopRecording, { room_key: roomKey, ...(runId ? { run_id: runId } : {}) });
  },
  // The room's answers to a guest (store admitGuestKnock / denyGuestKnock
  // drop the knock from roomKnocks, removeCallGuest drops the guest from the
  // live room, all on the draft first). Each is the public mutation the
  // door's rules live in (callGuests.ts), so a refusal (the guest changed
  // their name, the link closed) comes back as this dispatch's failure and
  // the row returns.
  admitGuestKnock: async (ctx, _userId, [guestId, name]: [string, string]) => {
    return await ctx.runMutation!(api.callGuests.admitGuest, { guest_id: guestId, name });
  },
  denyGuestKnock: async (ctx, _userId, [guestId, revokeLink]: [string, boolean | undefined]) => {
    return await ctx.runMutation!(api.callGuests.denyGuest, { guest_id: guestId, ...(revokeLink ? { revoke_link: true } : {}) });
  },
  removeCallGuest: async (ctx, _userId, [, guestId, revokeLink]: [string, string, boolean | undefined]) => {
    return await ctx.runMutation!(api.callGuests.removeGuest, { guest_id: guestId, ...(revokeLink ? { revoke_link: true } : {}) });
  },
  // A call's video, from the call page (store deleteCallRecording drops the
  // run's rows first; setCallShareVideo moves the share switch first).
  //
  // The delete is receipt-backed: a refusal is the command's recorded
  // outcome, so the client rolls the run back from its own receipt handler
  // even when the refusal arrives on a replay after a reload, and a retry
  // whose first answer was lost reads the stored receipt instead of running
  // again. A run already gone (deleted from another window, or a call this
  // caller can no longer read) is acknowledged: the rows the client dropped
  // are gone either way, and putting them back would show dead files.
  // A regulated team's call deleted for good by a team admin (store deleteCall).
  deleteCall: async (ctx, _userId, [transcriptId]: [string]) => {
    return await ctx.runMutation!(api.regulatedDeletion.deleteCall, { transcript_id: transcriptId as Id<"transcripts"> });
  },
  deleteCallRecording: async (ctx, userId, [recordingId]: [string], result) => {
    if (!hasReceiptCommandId(result)) {
      return await ctx.runMutation!(api.callRecordings.deleteRecording, { recording_id: recordingId });
    }
    return await runLocalCommand(ctx as any, {
      principalId: userId,
      commandId: receiptCommandId("deleteCallRecording", result),
      commandName: "callRecordings.delete/v1",
      arguments: { recordingId },
    }, async () => {
      const out = await deleteRecordingRun(ctx, userId, recordingId);
      if (out.ok) return { status: "acknowledged", result: { deleted: out.deleted }, coverageViews: [] };
      if (out.code === "NOT_FOUND") return { status: "acknowledged", result: { deleted: 0 }, coverageViews: [] };
      return { status: "rejected", code: out.code, message: out.message };
    });
  },
  setCallShareVideo: async (ctx, _userId, [transcriptId, include]: [string, boolean]) => {
    return await ctx.runMutation!(api.callRecordings.setCallShareVideo, { call: transcriptId, include: !!include });
  },
  // An agent's video avatar in a live call (store setCallAgentFace moves the toggle first).
  setCallAgentFace: async (ctx, _userId, [transcriptId, target, face]: [string, string, boolean]) => {
    return await ctx.runMutation!(api.transcripts.setAgentFace, { transcript_id: transcriptId as Id<"transcripts">, target, face: !!face });
  },
  // A voice note's speaker corrections (store assignCallSpeaker,
  // confirmCallSpeaker, moveCallLineSpeaker paint them first).
  assignCallSpeaker: async (
    ctx,
    _userId,
    [transcriptId, key, assignment]: [string, string, { user_id?: string; name?: string; clear?: boolean }],
  ) => {
    return await ctx.runMutation!(api.transcripts.assignSpeaker, {
      transcript_id: transcriptId as Id<"transcripts">,
      key,
      ...(assignment.user_id ? { user_id: assignment.user_id as Id<"users"> } : {}),
      ...(assignment.name !== undefined ? { name: assignment.name } : {}),
      ...(assignment.clear ? { clear: true } : {}),
    });
  },
  confirmCallSpeaker: async (ctx, _userId, [transcriptId, key]: [string, string]) => {
    return await ctx.runMutation!(api.transcripts.confirmSpeaker, { transcript_id: transcriptId as Id<"transcripts">, key });
  },
  moveCallLineSpeaker: async (ctx, _userId, [transcriptId, seq, key]: [string, number, string]) => {
    return await ctx.runMutation!(api.transcripts.moveLineSpeaker, { transcript_id: transcriptId as Id<"transcripts">, seq, key });
  },
  // Settings › Voice, dictation and Phone (dispatchSettings.ts).
  ...SETTINGS_SIDE_EFFECTS,
  ...VAULT_SIDE_EFFECTS, ...CODE_CHANGE_SIDE_EFFECTS,
  ...REPO_LINK_SIDE_EFFECTS,
  setCallAgentMuted: async (ctx, _userId, [roomKey, conversationId, muted]: [string, string, boolean]) => await ctx.runMutation!(api.callFace.setAgentMuted, { room_key: roomKey, conversation_id: conversationId, muted: !!muted }),
  // A picture of the call taken off its public link (store
  // deleteCallFrameShare drops the row first). Already gone is acknowledged.
  deleteCallFrameShare: async (ctx, _userId, [shareId]: [string]) => {
    return await ctx.runMutation!(api.callRecordings.deleteCallFrameShare, { share_id: shareId });
  },
  setChatSlackMember: async (
    ctx,
    _userId,
    [channelId, slackUserId, present]: [string, string, boolean],
  ) => {
    if (!isServerId(channelId)) return;
    return await ctx.runMutation!(api.slackSync.requestSlackMember, {
      chat_channel_id: channelId as Id<"chat_channels">,
      slack_user_id: slackUserId,
      present: !!present,
    });
  },
  shareChatMessageToSlack: async (ctx, _userId, [messageId]: [string]) => {
    if (!isServerId(messageId)) return;
    return await ctx.runMutation!(api.slackSync.shareMessageToSlack, { message_id: messageId as Id<"chat_messages"> });
  },
  archiveChatChannel: async (
    ctx,
    _userId,
    [channelId, archived]: [string, boolean],
  ) => {
    if (!isServerId(channelId)) return;
    return await ctx.runMutation!(api.chat.archiveChannel, {
      channel_id: channelId as Id<"chat_channels">,
      archived: !!archived,
    });
  },
  // Idempotent on client_id, so a replayed create returns the same channel
  // rather than a second one with the same name.
  dispatchCreateChatChannel: async (
    ctx,
    _userId,
    [clientId, name, opts]: [
      string,
      string,
      { topic?: string; teamId?: string; kind?: "private"; memberIds?: string[]; agents?: ChatAgentArg[] }?,
    ],
  ) => {
    const created = await ctx.runMutation!(api.chat.createChannel, {
      name,
      client_id: clientId,
      ...(opts?.topic ? { topic: opts.topic } : {}),
      ...(opts?.teamId && isServerId(opts.teamId) ? { team_id: opts.teamId as Id<"teams"> } : {}),
      ...(opts?.kind === "private"
        ? {
            kind: "private" as const,
            member_ids: (opts.memberIds ?? []).filter(isServerId) as Id<"users">[],
          }
        : {}),
    });
    // The agents it starts with: a second write, idempotent like the first,
    // so a replayed create lands the same room with the same members.
    const refs = (opts?.agents ?? []).map(chatAgentArgId).filter(isServerId);
    if (created?.channel_id && refs.length > 0) {
      await ctx.runMutation!(api.chatAgents.addChannelAgents, { channel_id: created.channel_id, refs });
    }
    return created;
  },

  addChatChannelAgents: async (
    ctx,
    _userId,
    [channelId, agents]: [string, ChatAgentArg[]],
  ) => {
    const refs = agents.map(chatAgentArgId).filter(isServerId);
    if (!isServerId(channelId) || refs.length === 0) return;
    return await ctx.runMutation!(api.chatAgents.addChannelAgents, {
      channel_id: channelId as Id<"chat_channels">,
      refs,
    });
  },
  skipChatRoundFloor: async (ctx, _userId, [rootId]: [string]) => {
    if (!isServerId(rootId)) return;
    return await ctx.runMutation!(api.chatRounds.skipFloor, { root_id: rootId as Id<"chat_messages"> });
  },
  endChatRound: async (ctx, _userId, [rootId]: [string]) => {
    if (!isServerId(rootId)) return;
    return await ctx.runMutation!(api.chatRounds.endRound, { root_id: rootId as Id<"chat_messages"> });
  },
  removeChatChannelAgent: async (
    ctx,
    _userId,
    [channelId, agentId]: [string, string],
  ) => {
    if (!isServerId(channelId) || !isServerId(agentId)) return;
    return await ctx.runMutation!(api.chatAgents.removeChannelAgent, {
      channel_id: channelId as Id<"chat_channels">,
      ref: agentId,
    });
  },

  addChatChannelMembers: async (
    ctx,
    _userId,
    [channelId, memberIds]: [string, string[]],
  ) => {
    if (!isServerId(channelId)) return;
    return await ctx.runMutation!(api.chat.addChannelMembers, {
      channel_id: channelId as Id<"chat_channels">,
      member_ids: memberIds.filter(isServerId) as Id<"users">[],
    });
  },
  removeChatChannelMember: async (
    ctx,
    _userId,
    [channelId, userId]: [string, string],
  ) => {
    if (!isServerId(channelId) || !isServerId(userId)) return;
    return await ctx.runMutation!(api.chat.removeChannelMember, {
      channel_id: channelId as Id<"chat_channels">,
      user_id: userId as Id<"users">,
    });
  },

  // Idempotent twice over: on client_id like every create, and on dm_key by
  // construction — the same member set always resolves to the same room.
  dispatchOpenDm: async (
    ctx,
    _userId,
    [clientId, memberIds, teamId]: [string, string[], string?],
  ) => {
    return await ctx.runMutation!(api.chat.openDm, {
      member_ids: memberIds.filter(isServerId) as Id<"users">[],
      client_id: clientId,
      ...(teamId && isServerId(teamId) ? { team_id: teamId as Id<"teams"> } : {}),
    });
  },

  // Restart (kill + resume ladder) or repair (forced rebuild from history),
  // from the store's restartSession action: the request id rides the resume
  // row, so the row painted on the click settles from the daemon's report.
  restartSession: async (ctx, _userId, [requestId, convId, ghost, repair]: [string, string, Record<string, string | undefined>?, boolean?]) => {
    return await ctx.runMutation!(repair ? api.conversations.repairSession : api.conversations.restartSession, {
      ...(ghost ?? {}), conversation_id: convId as Id<"conversations">, request_id: requestId,
    });
  },

  // A machine account switch or a blocked-session revive, from the store's
  // requestAccountSwitch. args are requestAccountSwitch's own.
  requestAccountSwitch: async (ctx, _userId, [requestId, args]: [string, Record<string, any>]) => {
    return await ctx.runMutation!(api.accountSwitch.requestAccountSwitch, { ...args, request_id: requestId });
  },

  // Generic session daemon-command dispatch: delegates to the existing mutation
  // so all its dedup / pending-reset / multi-command logic is reused verbatim.
  // The store's convCommand action routes every kill/restart/repair/reconfigure/
  // rewind/fork/sendKeys/sendEscape/resume here. Every target takes
  // conversation_id as its first arg; per-command extras ride extraArgs.
  startResourceOffload: async (ctx, _userId, [args], result) => {
    return ctx.runMutation!(api.resourceOffload.start, { ...args, batch_ids: result.batch_ids });
  },
  requestMoveRehearsals: async (ctx, _userId, [args]) => {
    return ctx.runMutation!(api.moveRehearsals.request, args);
  },
  cancelResourceOffload: async (ctx, _userId, [batch_id], result) => {
    return ctx.runMutation!(api.sessionMigrations.cancelBatch, { batch_id, requested_at: result.requested_at });
  },
  moveMigrationNow: async (ctx, _userId, [batch_id, attempt]: [string, number]) => ctx.runMutation!(api.sessionMigrations.moveNow, { batch_id, attempt }),
  startMovedSession: async (ctx, _userId, [, migration_id, attempt]: [string, string, number]) => ctx.runMutation!(api.sessionMigrationResume.startThere, { migration_id: migration_id as Id<"session_migrations">, attempt }),
  retryMigrationBatch: async (ctx, _userId, [batch_id]: [string]) => ctx.runMutation!(api.sessionMigrations.retryFailed, { batch_id }),
  // The work queue on /resources (workQueue.ts): a drag, and Start now.
  moveQueuedStart: async (ctx, _userId, [id, before_id]: [string, string | null]) => ctx.runMutation!(api.workQueue.move, { id: id as Id<"conversations">, before_id: before_id as Id<"conversations"> | null }),
  startQueuedNow: async (ctx, _userId, [id]: [string]) => ctx.runMutation!(api.workQueue.startNow, { id: id as Id<"conversations"> }),
  // A live flow's switch (liveFlows.ts). Dispatch runs only as the signed-in
  // person, so an agent's API token never reaches it.
  setLiveFlowOn: async (ctx, userId, [id, on]: [string, boolean]) => {
    const flowId = ctx.db.normalizeId("live_flows", id);
    await setOnCore(ctx, userId, flowId ? await ctx.db.get(flowId) : null, on);
  },
  startLiveFlow: async (ctx, userId, [team_id, flow, client_key]: [string, LibraryFlowRef, string]) => {
    await startLiveFlowCore(ctx, userId, { team_id, workflow_id: libraryFlowId(flow), client_key });
  },
  // The calls page's meeting link field (meetingBots.ts): the web paints a
  // stub row keyed by client_key, which the server row carries back. Sending
  // a bad link throws the server's own words to the caller.
  sendMeetingBot: async (ctx, userId, [meeting_url, client_key]: [string, string]) =>
    requestBot(ctx, userId, { meeting_url, client_key }),
  cancelMeetingBot: async (ctx, userId, [meet_id]: [string]) => cancelBot(ctx, userId, meet_id),
  // Settings › Connected agents: end an outside agent's MCP grant, or revoke a cast token seen reading through /mcp (mcpAuth.ts).
  disconnectAgent: async (ctx, userId, [kind, id]: ["grant" | "cast_token", string]) => disconnectCore(ctx, userId, kind, id),
  // The calls page's calendar meetings (meetingCalendar.ts): one meeting's
  // switch, and join-all. Both bring the person's bots in line at once.
  setCalendarMeetingChoice: async (ctx, userId, [id, choice]: [string, "on" | "off" | null]) =>
    setMeetingChoiceFor(ctx, userId, id, choice),
  setMeetingBotJoinAll: async (ctx, userId, [join_all]: [boolean]) => setJoinAllFor(ctx, userId, !!join_all),
  moveLiveFlow: async (ctx, userId, [id, to]: [string, LibraryFlowRef]) => { const f = ctx.db.normalizeId("live_flows", id); await moveLiveFlowCore(ctx, userId, f ? await ctx.db.get(f) : null, libraryFlowId(to)); },
  clearLiveFlowHold: async (ctx, userId, [id]: [string]) => {
    const flowId = ctx.db.normalizeId("live_flows", id);
    await clearHoldCore(ctx, userId, flowId ? await ctx.db.get(flowId) : null);
  },
  requestIdlePark: async (ctx, _userId, [device_id]: [string]) => {
    return ctx.runMutation!(api.machineResources.requestIdlePark, { device_id });
  },
  setSessionBackground: async (ctx, _userId, [device_id, session_id, background]: [string, string, boolean]) => {
    return ctx.runMutation!(api.machineResources.setSessionBackground, { device_id, session_id, background });
  },
  switchClaudeBackend: async (ctx, _userId, [requestId, convId, backend, interrupt]: [string, string, "sdk" | "tmux", boolean?]) => {
    return await ctx.runMutation!((api as any).sessionCommands.switchBackend, {
      request_id: requestId, conversation_id: convId as Id<"conversations">, backend, interrupt: interrupt === true,
    });
  },
  rewindFiles: async (ctx, _userId, [requestId, convId, op, opts]: [string, string, string, { message_ts?: number; fingerprint?: string; overwrite?: boolean; path?: string; staged_id?: string; discard_token?: string }?]) => {
    return await ctx.runMutation!((api as any).sessionCommands.rewindFiles, {
      request_id: requestId, conversation_id: convId as Id<"conversations">, op, ...(opts ?? {}),
    });
  },
  hibernateSession: async (ctx, _userId, [requestId, convId, sessionId, ownerDeviceId]: [string, string, string, string]) => {
    return await ctx.runMutation!((api as any).sessionCommands.hibernate, {
      request_id: requestId, conversation_id: convId as Id<"conversations">,
      session_id: sessionId, owner_device_id: ownerDeviceId,
    });
  },

  convCommand: async (ctx, userId, [convId, command, extraArgs]: [string, string, Record<string, any>?]) => {
    const fn = (SESSION_COMMANDS as Record<string, any>)[command];
    if (!fn) throw new Error(`convCommand: unknown command ${command}`);
    try {
      return await (ctx as any).runMutation(fn, {
        conversation_id: convId,
        ...(extraArgs || {}),
      });
    } catch (e: any) {
      // Re-throw with routing context: the bare "Not authorized" from the
      // target mutation is undiagnosable in server logs (no args are logged).
      throw new Error(`convCommand ${command} conv=${convId} user=${userId}: ${e?.message ?? e}`);
    }
  },
};

const SESSION_COMMANDS = {
  killSession: api.conversations.killSession,
  restartSession: api.conversations.restartSession,
  repairSession: api.conversations.repairSession,
  reconfigureSession: api.conversations.reconfigureSession,
  switchSessionAgent: api.conversations.switchSessionAgent,
  rewindSession: api.conversations.rewindSession,
  forkFromMessage: api.conversations.forkFromMessage,
  sendKeysToSession: api.conversations.sendKeysToSession,
  setPermissionMode: api.conversations.setPermissionMode,
  sendEscapeToSession: api.conversations.sendEscapeToSession,
  stopAndSendToSession: api.conversations.stopAndSendToSession,
  resumeSession: api.users.resumeSession,
};

/** Start a session the way the composer does (createSession), for server code with no client to dispatch from:
 *  a project trigger's first run when the project has no main session yet (projectSources.fireProjectTrigger).
 *  Triggers never wait in the work queue, so it starts at once. */
export const startSessionAsComposer = (ctx: HandlerCtx, userId: Id<"users">, opts: Record<string, any>): Promise<Id<"conversations">> =>
  SIDE_EFFECTS.createSession(ctx, userId, [{ ...opts, [START_UNQUEUED]: true }]);
