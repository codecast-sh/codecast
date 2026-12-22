import { endedEscalationPatch, isCompactionSummaryMessage, isHostedAgentType, nextToolBlocker, type ToolBlocker } from "@codecast/shared/contracts";
import { PLAN_MENTION, TASK_MENTION, isExpiredTemporary, makePermanent, reviveForWrite } from "./lib/accessKeys";
import { isTeamOwnedConversation } from "./lib/viewerTriage";
import { recordTeamAnswer } from "./lib/teamSessionAnswer";
import { listSessionPartyIds } from "./sessionOwners";
import { DELIVERED_ECHO_ADOPTION_WINDOW_MS, findEchoedPendingMessage, imageEchoMatchesPending, injectedImageRefs, injectedImageStorageIds, pendingImageStorageIds, resolveEchoImages, verifiedEchoImages } from "./lib/echoMatch";
import { identityFieldsOf } from "./lib/sessionIdentityFields";
import { clipText } from "./lib/wellFormed";
import { claimShareToken } from "./lib/shareToken";
import { policyWorkspaceOf, requireTeamPolicyAllows } from "./lib/teamPolicyGuard";
import { mutation, query, internalMutation, type MutationCtx, type QueryCtx } from "./functions";
import { addRoleTokens } from "./lib/orgCaps";
import { calibrationSlot } from "./usageCalibration";
import { weightedTokens } from "@codecast/shared/contracts";
import { linkLocalCommitToConversation } from "./lib/commitLink";
import {
  deleteFileChange,
  FILE_CHANGE_BODY_KEYS_LIMIT,
  readFileChangeBodies,
  readFileChangeIndex,
  writeFileChange,
} from "./fileChangeBodies";
import { ConvexError, v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { verifyApiToken } from "./apiTokens";
import { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { maybeScheduleTitleGeneration, firstPromptOf, FIRST_PROMPT_STAMP_WINDOW } from "./lib/titleSchedule";
import { checkConversationAccess, isConversationOwner, teamVisibleConvTeam } from "./privacy";
import { computeWorkspaceKey } from "./lib/access";
import { redactSecrets } from "./redact";
import { storeHostedReplay } from "./hostedReplay";
import { canSendProductMessage, markPendingDelivered } from "./pendingMessages";
import { answersAsk, askIdsOf, openAskIds } from "./lib/askAnswer";
import { personTurnAnswersPinPatch, personTurnStampPatch, isPersonCommand, pinTurnKind, scheduleUserSend, sendQueuedBy, turnOpener, turnOpenerPatch, type TurnOpener } from "./lib/userSend";
import { recordUsageDays, type UsageTurn } from "./lib/usageDaily";
import { validateCommandId } from "./localFirstCommands";
import {
  MESSAGES_VIEW_CONTRACT_ID,
  messagesGrantKey,
  messagesViewKey,
} from "./messageViewContracts";
import {
  forbiddenView,
  missingView,
  unauthenticatedView,
} from "./smallViewContracts";
import { onFreshApiErrorPark } from "./lib/apiErrorPark";
import { isCurrentBlock } from "./ccAccountsShared";
import { safetyBlockPatch } from "./conversationSafety";
import { stripContextTags, navPromptField, navPromptPatch } from "./userMessagesFilter";
import { dropMirroredMessage } from "./searchMirror";
import { countMatches, drawnText, parseSearchTerms } from "@codecast/shared/search";
import { listConversationPages, materializeConversationPages } from "./lib/conversationPages";
import { batchHasLoopEvent, deriveLoopState } from "./loopState";
import { nextAgentStatusOnAddMessages, classifyApiErrorBanner, apiErrorBatchAction, nextPendingApiError, parkWalk, liftsPark, isBannerTurn, NEEDS_INPUT_AUQ_CHECK_DELAY_MS } from "./inboxFilters";
import { markAnsweredReviewNotes } from "./lib/reviewAnswered";
import { relayDecisionReplyIfAsked } from "./lib/decisionReplyRelay";
import { extractFileChanges, extractCommitHashFromContent, extractCommitBranchFromContent, hasFileChangeToolCall, type FileChange, type FileChangeBody, type FileChangeRef } from "./fileChanges/extractor";
import { activityLine } from "@codecast/shared/render";
import type { SessionActivity } from "@codecast/shared/contracts";
import { attachmentViews, extractSessionImages, type SessionImageEntry } from "./sessionImages";
import { trustedImageOrigin, latestImagePreviewUrl, listConversationFileChanges } from "./lib/messageReads";
import { noteWatchedActivity } from "./lib/sessionWatchers";
import { publicPersonLabel } from "./lib/personLabel";
import { publicPersonName, publicTranscriptMessages } from "./sendAttribution";
import { limitResetsPatch } from "./lib/spendCaps";
export { latestImagePreviewUrl, listConversationFileChanges };

/** Bound demand-scoped coverage checks independently of transcript size. */
export const MESSAGE_COVERAGE_COMMAND_ID_LIMIT = 64;

export function normalizeMessageCoverageCommandIds(
  commandIds: readonly string[],
): string[] {
  if (commandIds.length > MESSAGE_COVERAGE_COMMAND_ID_LIMIT) {
    throw new ConvexError({
      code: "TOO_MANY_COMMAND_IDS",
      message: `At most ${MESSAGE_COVERAGE_COMMAND_ID_LIMIT} command ids may be checked at once`,
      limit: MESSAGE_COVERAGE_COMMAND_ID_LIMIT,
    });
  }
  return [...new Set(commandIds.map(validateCommandId))].sort();
}

export function buildExistingMessagePatch(
  existing: {
    role: string;
    content?: string;
    thinking?: string;
    tool_calls?: unknown;
    tool_results?: unknown;
    images?: unknown;
    files?: unknown;
    subtype?: string;
    model?: string;
    nav_prompt?: true;
  },
  incoming: {
    role: string;
    content?: string;
    thinking?: string;
    tool_calls?: unknown;
    tool_results?: unknown;
    images?: unknown;
    files?: unknown;
    subtype?: string;
    model?: string;
  },
): Record<string, unknown> | null {
  const patch: Record<string, unknown> = {};

  if (incoming.role === "assistant") {
    if (incoming.content !== undefined && incoming.content !== existing.content) {
      patch.content = incoming.content;
    }
    if (incoming.thinking !== undefined && incoming.thinking !== existing.thinking) {
      patch.thinking = incoming.thinking;
    }
    if (incoming.subtype !== undefined && incoming.subtype !== existing.subtype) {
      patch.subtype = incoming.subtype;
    }
    // Backfills older rows when a transcript re-syncs (resume, fork, new device).
    if (incoming.model !== undefined && incoming.model !== existing.model) {
      patch.model = incoming.model;
    }
    if (incoming.tool_calls !== undefined && JSON.stringify(incoming.tool_calls) !== JSON.stringify(existing.tool_calls ?? null)) {
      patch.tool_calls = incoming.tool_calls;
    }
    if (incoming.tool_results !== undefined && JSON.stringify(incoming.tool_results) !== JSON.stringify(existing.tool_results ?? null)) {
      patch.tool_results = incoming.tool_results;
    }
  }

  if (incoming.images && JSON.stringify(incoming.images) !== JSON.stringify(existing.images ?? null)) {
    patch.images = incoming.images;
  }

  // A re-synced turn carries its sent files again, now with storage ids. The
  // first sync of a live turn can land before the upload finishes, so this is
  // what fills the card in rather than leaving it stuck on "preparing".
  if (incoming.files && JSON.stringify(incoming.files) !== JSON.stringify(existing.files ?? null)) {
    patch.files = incoming.files;
  }

  if (Object.keys(patch).length === 0) return null;
  // The navigator's index flag follows whatever this patch changed.
  return { ...patch, ...navPromptPatch(existing as Parameters<typeof navPromptPatch>[0], patch) };
}

// A /model switch emits a user line `<local-command-stdout>Set model to <Name>`
// and NO assistant line until the next turn, so it must count as a model signal
// or the rollup (and forks, which stamp conversations.model on every line) lag
// one turn behind the switch. Maps the display name ("Fable 5") to the id shape
// stored everywhere else ("claude-fable-5"). "Set model to Default" doesn't name
// a concrete model — not a signal; the next assistant turn records the real one.
const MODEL_SWITCH_RE =
  /<local-command-stdout>Set model to (?:\u001b\[\d+m)*(opus|sonnet|haiku|fable)\s*([\d.]*)/i;
export function modelFromSwitchLine(content: string | undefined): string | null {
  const m = content?.match(MODEL_SWITCH_RE);
  if (!m) return null;
  const version = m[2] ? `-${m[2].replace(/\.$/, "").replace(/\./g, "-")}` : "";
  return `claude-${m[1].toLowerCase()}${version}`;
}

// Newest model signal in a batch — rolled up to conversations.model so list
// surfaces (inbox badge, session pickers) can read it without scanning messages.
// Signals: assistant lines record the model a turn ran on; user /model switch
// lines record where the session is headed. "<synthetic>" marks system-generated
// assistant entries (error banners), never a real model.
export function lastKnownModelFromBatch(
  messages: Array<{ role: string; model?: string; content?: string; timestamp?: number }>,
): string | null {
  let best: { ts: number; model: string } | null = null;
  for (const m of messages) {
    const model =
      m.role === "assistant" && m.model && m.model !== "<synthetic>"
        ? m.model
        : m.role === "user"
          ? modelFromSwitchLine(m.content)
          : null;
    if (!model) continue;
    const ts = m.timestamp || 0;
    if (!best || ts >= best.ts) best = { ts, model };
  }
  return best?.model ?? null;
}

// Effort switch echoes come in two shapes: the /effort command prints
// "Set effort level to high (…)", and the /model picker's session-only commit
// appends "… with max effort" to its "Set model to …" line. Unlike model,
// effort has NO per-message field in the transcript — these echoes are the
// only signal, so the rollup is the sole source for conversations.effort.
const EFFORT_SWITCH_RE =
  /<local-command-stdout>[^<]*?(?:Set effort level to (?:\u001b\[\d+m)*(low|medium|high|xhigh|max|auto)\b|with (?:\u001b\[\d+m)*(low|medium|high|xhigh|max)(?:\u001b\[\d+m)* effort)/i;
export function effortFromSwitchLine(content: string | undefined): string | null {
  const m = content?.match(EFFORT_SWITCH_RE);
  if (!m) return null;
  const level = (m[1] ?? m[2]).toLowerCase();
  // "auto" means "no explicit level" — clearer to keep the previous value.
  return level === "auto" ? null : level;
}

// Newest effort signal in a batch — conversations.effort twin of
// lastKnownModelFromBatch (user switch lines are the only carriers).
export function lastKnownEffortFromBatch(
  messages: Array<{ role: string; content?: string; timestamp?: number }>,
): string | null {
  let best: { ts: number; effort: string } | null = null;
  for (const m of messages) {
    const effort = m.role === "user" ? effortFromSwitchLine(m.content) : null;
    if (!effort) continue;
    const ts = m.timestamp || 0;
    if (!best || ts >= best.ts) best = { ts, effort };
  }
  return best?.effort ?? null;
}

/**
 * Demand-scoped reconciliation proof for durable message sends.
 *
 * This is deliberately not a transcript endpoint: it returns no message rows
 * or payload fields. A command id is covered only after the authoritative
 * transcript has ingested a message with that id for this exact conversation.
 * The returned grant represents current send authority, not broader link-read
 * access, so the same opaque grant may safely retain/dispatch queued intent.
 */
export const getMessageCoverageV2 = query({
  args: {
    conversation_id: v.id("conversations"),
    command_ids: v.array(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = {
      contractId: MESSAGES_VIEW_CONTRACT_ID,
      viewKey: messagesViewKey(args.conversation_id),
    };
    const grantKey = messagesGrantKey(args.conversation_id);
    const userId = await getAuthUserId(ctx);
    if (!userId) return unauthenticatedView(identity);

    const commandIds = normalizeMessageCoverageCommandIds(args.command_ids);
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) return missingView(identity, [grantKey]);
    if (!(await canSendProductMessage(ctx, userId, conversation))) {
      return forbiddenView(identity, [grantKey]);
    }

    const matches = await Promise.all(commandIds.map(async (commandId) =>
      await ctx.db
        .query("messages")
        .withIndex("by_conversation_client_id", (q) =>
          q.eq("conversation_id", args.conversation_id).eq("client_id", commandId))
        .first()));
    const coveredCommandIds = commandIds.filter((_commandId, index) => !!matches[index]);
    const deliveries = await Promise.all(commandIds.filter(id => !coveredCommandIds.includes(id)).map(async commandId => {
      const message = await ctx.db.query("pending_messages")
        .withIndex("by_conversation_client_id", q => q.eq("conversation_id", args.conversation_id).eq("client_id", commandId))
        .first();
      return message ? { commandId, status: message.status, merged: !!message.merged_into } : null;
    }));
    const settled = deliveries.filter(message => message?.status === "delivered" || message?.status === "cancelled")
      .map(message => message!.commandId);
    // Cancelled outright (not folded into another row's turn): no echo will
    // ever come, so the sender's bubble goes rather than waiting for one.
    const cancelled = deliveries.filter(message => message?.status === "cancelled" && !message.merged)
      .map(message => message!.commandId);
    const failed = deliveries.filter(message => message?.status === "failed" || message?.status === "undeliverable")
      .map(message => message!.commandId);
    // Neither a transcript row nor a queue row: the server never received
    // this send. The client decides whether it is still on its way (its
    // outbox holds it) or was lost.
    const unknown = commandIds.filter((id, index) => !matches[index] && !deliveries.some(d => d?.commandId === id));
    // Command-id coverage, not a revision-covered row set — outside grantedView.
    return {
      ...identity,
      access: "granted" as const,
      grantKeys: [grantKey],
      coverage: {
        kind: "command-ids" as const,
        commandIds: coveredCommandIds,
      },
      ...(settled.length || failed.length || unknown.length ? { delivery: { settled, failed, cancelled, unknown } } : {}),
    };
  },
});

export const getMessageTimestamp = query({
  args: {
    conversation_id: v.id("conversations"),
    message_id: v.id("messages"),
    share_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      return null;
    }
    if ((await checkConversationAccess(ctx, authUserId, conversation, args.share_token)) === "denied") {
      return null;
    }

    const message = await ctx.db.get(args.message_id);
    if (!message || message.conversation_id.toString() !== args.conversation_id.toString()) {
      return null;
    }

    return { timestamp: message.timestamp };
  },
});

async function getAuthenticatedUserId(
  ctx: { db: any },
  apiToken?: string
): Promise<Id<"users"> | null> {
  const sessionUserId = await getAuthUserId(ctx as any);
  if (sessionUserId) {
    return sessionUserId;
  }

  if (apiToken) {
    const result = await verifyApiToken(ctx, apiToken);
    if (result) {
      return result.userId;
    }
  }

  return null;
}

/**
 * Fold this message's edited paths into the conversation's recent_files list
 * (newest first, deduped, capped). Returns null when the list is unchanged so
 * callers skip the patch. Commit pseudo-changes carry no meaningful path and
 * are excluded — this list answers "where does this session work", not "what
 * did it commit".
 */
export function mergeRecentFiles(
  existing: string[] | undefined,
  changes: Array<{ filePath: string; changeType: string }>,
): string[] | null {
  const RECENT_FILES_CAP = 8;
  const incoming: string[] = [];
  // Reverse so the message's last edit ranks newest, then dedupe first-wins.
  for (let i = changes.length - 1; i >= 0; i--) {
    const fc = changes[i];
    if (fc.changeType === "commit" || !fc.filePath?.trim()) continue;
    if (!incoming.includes(fc.filePath)) incoming.push(fc.filePath);
  }
  if (incoming.length === 0) return null;
  const merged = [...incoming];
  for (const p of existing ?? []) {
    if (merged.length >= RECENT_FILES_CAP) break;
    if (!merged.includes(p)) merged.push(p);
  }
  const capped = merged.slice(0, RECENT_FILES_CAP);
  const prev = existing ?? [];
  if (capped.length === prev.length && capped.every((p, i) => p === prev[i])) return null;
  return capped;
}

type TallyRow = { tool_results?: Array<{ tool_use_id: string; content: string; is_error?: boolean }> | null };

// The line `git commit` prints when it made a commit, at the start of a line:
// `[<branch> <hash>] <subject>`, `[<branch> (root-commit) <hash>]` or
// `[detached HEAD <hash>]`. A refused commit ("nothing to commit") prints none.
const COMMIT_MADE_LINES = /^\[[^\]\n]+ [a-f0-9]{7,40}\] /gm;

/** A tool result's shell text: Codex stores a command's result as a JSON
 *  envelope (`{"output": "...", "metadata": {...}}`), where git's lines are not
 *  at a line start until the string is decoded. */
function shellOutputOf(content: string): string {
  if (!content.startsWith("{")) return content;
  try {
    const parsed = JSON.parse(content);
    return typeof parsed?.output === "string" ? parsed.output : content;
  } catch {
    return content;
  }
}

const failedResults = (row: TallyRow | undefined) => row?.tool_results?.filter((r) => r.is_error).length ?? 0;
const commitLines = (content: string) => shellOutputOf(content).match(COMMIT_MADE_LINES)?.length ?? 0;
const commitLinesIn = (row: TallyRow | undefined) =>
  (row?.tool_results ?? []).reduce((n, r) => n + commitLines(r.content), 0);

/** Commits a row's results report, counted only for a result whose call the
 *  session recorded as a `git commit` (its commit file_changes row, keyed by
 *  the call id): reading an old log that holds a commit line made no commit.
 *  A result that committed and then failed keeps its commits. */
async function confirmedCommits(ctx: MutationCtx, conversationId: Id<"conversations">, row: TallyRow | undefined): Promise<number> {
  let commits = 0;
  for (const r of row?.tool_results ?? []) {
    const lines = commitLines(r.content);
    if (!lines || !r.tool_use_id) continue;
    const change = await ctx.db
      .query("file_changes")
      .withIndex("by_conversation_change_key", (q) => q.eq("conversation_id", conversationId).eq("change_key", r.tool_use_id))
      .first();
    if (change?.change_type === "commit") commits += lines;
  }
  return commits;
}

/**
 * Keep conversations.session_tallies current as a row changes: tool results
 * that came back as errors (as the harness flags them) and commits the session
 * made. Counts the change between the row's old and new results, so a
 * re-synced or re-streamed row adds nothing, a rewritten row trades its old
 * counts for its new ones, and a deleted row (`after` undefined) takes its
 * counts with it. Call it after the row's file changes are materialized. A
 * session is counted only from its first message: one that already had
 * messages when counting began keeps no tallies, rather than partial ones
 * that read as its totals. `conversation` is the row as the mutation first
 * read it; it spares a read on the common no-op write.
 */
export async function bumpSessionTallies(
  ctx: MutationCtx,
  conversation: Doc<"conversations">,
  before: TallyRow | undefined,
  after: TallyRow | undefined,
): Promise<void> {
  const failed = failedResults(after) - failedResults(before);
  // Commit lines that came or went: only then is a lookup worth making.
  const commitText = commitLinesIn(after) !== commitLinesIn(before);
  const counting = conversation.session_tallies !== undefined;
  if (counting && failed === 0 && !commitText) return;
  if (!counting && conversation.message_count > 0) return;
  const conv = await ctx.db.get(conversation._id);
  if (!conv) return;
  if (conv.session_tallies === undefined && conv.message_count > 0) return;
  const commits = commitText
    ? (await confirmedCommits(ctx, conversation._id, after)) - (await confirmedCommits(ctx, conversation._id, before))
    : 0;
  const was = conv.session_tallies ?? { failed_tools: 0, commits: 0 };
  const next = { failed_tools: Math.max(0, was.failed_tools + failed), commits: Math.max(0, was.commits + commits) };
  if (conv.session_tallies === undefined || next.failed_tools !== was.failed_tools || next.commits !== was.commits) {
    await ctx.db.patch(conversation._id, { session_tallies: next });
  }
}

/**
 * The activity line for a message batch: what the agent is doing now, from
 * the newest assistant tool call in the batch (the last call of the last
 * assistant message that carries any). Present tense through the shared phrase
 * library, secrets scrubbed, newlines gone. Returns null when nothing should
 * be written: no tool call in the batch, a call with no phrase, a batch older
 * than the stamp already on the row (a historical backfill landing after live
 * traffic), or the same stamp again (a re-sync of the same rows).
 */
export function deriveActivity(
  messages: ReadonlyArray<{ role: string; timestamp?: number; tool_calls?: ReadonlyArray<{ name: string; input: string }> }>,
  previous: SessionActivity | undefined,
  now: number,
): SessionActivity | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== "assistant" || !msg.tool_calls?.length) continue;
    const tc = msg.tool_calls[msg.tool_calls.length - 1];
    // One line already: toolSubject collapses whitespace before the phrase is
    // built, and redaction only swaps a match for a fixed token.
    const text = redactSecrets(activityLine(tc));
    if (!text) return null;
    const at = msg.timestamp || now;
    if (previous && previous.at > at) return null;
    if (previous && previous.at === at && previous.text === text && previous.tool === tc.name) return null;
    return { text, tool: tc.name, at };
  }
  return null;
}

/**
 * One-time backfill: seed conversations.recent_files from the already
 * materialized file_changes table, so feed cards show WHERE existing sessions
 * work without waiting for their next edit. Walks conversations newest-created
 * first in small self-scheduled batches; only rows active since the cutoff and
 * still unseeded pay the (content-heavy) file_changes reads. Writes [] to
 * processed rows with no edits so a re-run skips them.
 */
export const backfillRecentFiles = internalMutation({
  args: { cursor_ts: v.optional(v.number()), cutoff_ts: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const cutoff = args.cutoff_ts ?? Date.now() - 14 * 24 * 60 * 60 * 1000;
    // Bound the walk: a conversation CREATED well before the activity cutoff
    // and still active is rare enough to leave to organic maintenance.
    const walkFloor = cutoff - 45 * 24 * 60 * 60 * 1000;
    const batch = await ctx.db
      .query("conversations")
      .withIndex("by_creation_time", (q) =>
        args.cursor_ts !== undefined ? q.lt("_creationTime", args.cursor_ts) : q,
      )
      .order("desc")
      .take(40);
    let seeded = 0;
    for (const conv of batch) {
      if (conv.updated_at < cutoff || conv.recent_files !== undefined) continue;
      const rows = await ctx.db
        .query("file_changes")
        .withIndex("by_conversation_id", (q) => q.eq("conversation_id", conv._id))
        .order("desc")
        .take(12);
      // Rows arrive newest-first; mergeRecentFiles treats the LAST change as
      // newest, so feed it ascending.
      const merged = mergeRecentFiles(
        undefined,
        rows.reverse().map((r) => ({ filePath: r.file_path, changeType: r.change_type })),
      );
      await ctx.db.patch(conv._id, { recent_files: merged ?? [] });
      seeded++;
    }
    const oldest = batch[batch.length - 1];
    if (oldest && oldest._creationTime > walkFloor) {
      await ctx.scheduler.runAfter(0, internal.messages.backfillRecentFiles, {
        cursor_ts: oldest._creationTime,
        cutoff_ts: cutoff,
      });
    }
    return { scanned: batch.length, seeded, done: !oldest || oldest._creationTime <= walkFloor };
  },
});

export async function materializeFileChanges(
  ctx: MutationCtx,
  conversationId: Id<"conversations">,
  messageId: Id<"messages">,
  timestamp: number,
  toolCalls: Array<{ id: string; name: string; input: string }> | undefined,
  toolResults: Array<{ tool_use_id: string; content: string; is_error?: boolean }> | undefined,
  previousChanges: FileChange[] = [],
): Promise<void> {
  // Late-arriving commit hashes: a `git commit` Bash RESULT lands on the next
  // (user) message, after the commit row materialized hash-less. The string
  // test gates the lookup, so only genuine commit outputs cost a point-read
  // (change_key = the Bash call's toolCallId).
  if (toolResults) {
    for (const tr of toolResults) {
      if (tr.is_error || !tr.tool_use_id) continue;
      const hash = extractCommitHashFromContent(tr.content ?? "");
      if (!hash) continue;
      const row = await ctx.db
        .query("file_changes")
        .withIndex("by_conversation_change_key", (q) =>
          q.eq("conversation_id", conversationId).eq("change_key", tr.tool_use_id),
        )
        .first();
      if (row && row.change_type === "commit" && !row.commit_hash) {
        const branch = extractCommitBranchFromContent(tr.content ?? "");
        await ctx.db.patch(row._id, { commit_hash: hash, ...(branch ? { commit_branch: branch } : {}) });
        // The reflog may have reported this commit before this line synced;
        // the commit row and its activity event learn the session now.
        await linkLocalCommitToConversation(ctx, conversationId, hash);
      }
    }
  }

  const msg = { _id: messageId, timestamp, tool_calls: toolCalls, tool_results: toolResults };
  if (!hasFileChangeToolCall(msg) && previousChanges.length === 0) return;
  const extracted = extractFileChanges([msg]);
  const nextIds = new Set(extracted.map((change) => change.id));
  for (const previous of previousChanges) {
    if (!nextIds.has(previous.id)) await deleteFileChange(ctx, conversationId, previous.id);
  }
  // Keep the conversation's "where does it work" list current in the same
  // transaction — feed/search cards render it (see schema.recent_files).
  if (extracted.length > 0) {
    const conv = await ctx.db.get(conversationId);
    const nextRecent = mergeRecentFiles(conv?.recent_files, extracted);
    if (nextRecent) await ctx.db.patch(conversationId, { recent_files: nextRecent });
  }
  for (const fc of extracted) {
    const matches = await ctx.db.query("file_changes")
      .withIndex("by_conversation_change_key", (q) =>
        q.eq("conversation_id", conversationId).eq("change_key", fc.id))
      .collect();
    const [existing, ...duplicates] = matches;
    for (const duplicate of duplicates) await ctx.db.delete(duplicate._id);
    await writeFileChange(ctx, existing ?? null, {
      conversation_id: conversationId,
      change_key: fc.id,
      message_id: messageId,
      tool_call_id: fc.toolCallId,
      seq: fc.sequenceIndex,
      file_path: fc.filePath,
      change_type: fc.changeType,
      commit_message: fc.commitMessage,
      commit_hash: fc.commitHash ?? existing?.commit_hash,
      commit_branch: fc.commitBranch ?? existing?.commit_branch,
      timestamp: fc.timestamp,
    }, { oldContent: fc.oldContent, newContent: fc.newContent });
  }
}

/** The conversation when the viewer may read its messages: owner, team
 *  member, or share-token holder. Private (owner-only) conversations included.
 *  Every reader of a thread's derived rows (file changes, images) gates here. */
async function readableConversation(
  ctx: QueryCtx,
  conversationId: Id<"conversations">,
  shareToken: string | undefined,
): Promise<Doc<"conversations"> | null> {
  const conversation = await ctx.db.get(conversationId);
  if (!conversation) return null;
  const viewerId = await getAuthUserId(ctx);
  if ((await checkConversationAccess(ctx, viewerId, conversation, shareToken)) === "denied") return null;
  return conversation;
}

/** The fold payload for web builds that predate the index/bodies split. */
export const getConversationFileChanges = query({
  args: { conversation_id: v.id("conversations"), share_token: v.optional(v.string()) },
  handler: async (ctx, args): Promise<FileChange[]> => {
    if (!(await readableConversation(ctx, args.conversation_id, args.share_token))) return [];
    return (await listConversationFileChanges(ctx, args.conversation_id)).changes;
  },
});

/** Every change of the conversation without its text, in extractor order,
 *  independent of how many message pages the client holds. Small enough for
 *  any session: the timeline and the file tree render from it. */
export const getConversationFileChangeIndex = query({
  args: { conversation_id: v.id("conversations"), share_token: v.optional(v.string()) },
  handler: async (ctx, args): Promise<FileChangeRef[]> => {
    if (!(await readableConversation(ctx, args.conversation_id, args.share_token))) return [];
    return readFileChangeIndex(ctx, args.conversation_id);
  },
});

/** The text of the named changes, in the order asked, stopping before the
 *  byte budget; `truncated` tells the client to ask for the rest. */
export const getFileChangeBodies = query({
  args: {
    conversation_id: v.id("conversations"),
    share_token: v.optional(v.string()),
    change_keys: v.array(v.string()),
  },
  handler: async (ctx, args): Promise<{ bodies: Array<FileChangeBody & { id: string }>; truncated: boolean }> => {
    if (!(await readableConversation(ctx, args.conversation_id, args.share_token))) return { bodies: [], truncated: false };
    const keys = args.change_keys.slice(0, FILE_CHANGE_BODY_KEYS_LIMIT);
    const { bodies, truncated } = await readFileChangeBodies(ctx, args.conversation_id, keys);
    return {
      bodies: Array.from(bodies, ([id, body]) => ({ id, ...body })),
      truncated: truncated || args.change_keys.length > keys.length,
    };
  },
});

// --- Session image gallery -------------------------------------------------
//
// The header gallery lists every image in the thread, but the client holds only
// the loaded message window (200 messages a page), so scanning there counts the
// tail alone — open a long session and most of its images are missing. Same
// problem the diff viewer had with file changes, same answer: write one small
// row per image at ingest, then read the list back independent of pagination.

/** Server-side trust gate for markdown images in prose: our own storage origin
 *  only, matching latestImagePreviewUrl. The web also trusts its own web origin
 *  — a superset — so an image dropped here is one the client's own window
 *  extraction can still add back through the merge. */
function isTrustedMarkdownImageSrc(src: string): boolean {
  const origin = trustedImageOrigin();
  if (!origin) return false;
  try {
    return new URL(src).origin === origin;
  } catch {
    return false;
  }
}

/**
 * Materialize a message's images into conversation_images, pre-filtered so an
 * ordinary text message costs nothing. Idempotent by
 * (conversation_id, image_key), so a re-synced message can't duplicate a row.
 */
async function materializeConversationImages(
  ctx: MutationCtx,
  conversationId: Id<"conversations">,
  messageId: Id<"messages">,
  timestamp: number,
  content: string | undefined,
  images: Array<{ media_type: string; data?: string; storage_id?: Id<"_storage">; tool_use_id?: string }> | undefined,
): Promise<void> {
  if (!images?.some((i) => i.storage_id) && !content?.includes("![")) return;
  // A tool result's call sits on an earlier assistant row; read the few rows
  // before it so a view of an attachment keys as that attachment.
  const views = images?.some((i) => i.storage_id && i.tool_use_id)
    ? attachmentViews(
        await ctx.db
          .query("messages")
          .withIndex("by_conversation_timestamp", (q) =>
            q.eq("conversation_id", conversationId).lte("timestamp", timestamp),
          )
          .order("desc")
          .take(20),
      )
    : new Map<string, string>();
  for (const entry of extractSessionImages([{ content, timestamp, images }], isTrustedMarkdownImageSrc, views)) {
    // Inline base64 images key on their own payload — the client window
    // extraction surfaces those; an index table is no place for the bytes.
    if (!entry.storage_id && (!entry.src || entry.src.startsWith("data:"))) continue;
    const existing = await ctx.db
      .query("conversation_images")
      .withIndex("by_conversation_image_key", (q) =>
        q.eq("conversation_id", conversationId).eq("image_key", entry.key),
      )
      .first();
    if (existing) continue;
    await ctx.db.insert("conversation_images", {
      conversation_id: conversationId,
      image_key: entry.key,
      storage_id: entry.storage_id as Id<"_storage"> | undefined,
      src: entry.src,
      message_id: messageId,
      seq: entry.seq ?? 0,
      timestamp,
    });
  }
}

// Safety valve, far above any real session: the gallery reads the whole list in
// one query, and an unbounded collect() is how a query starts failing years
// later on a conversation nobody predicted.
const SESSION_GALLERY_ROW_LIMIT = 2000;

/**
 * Complete, pagination-independent list of a conversation's images —
 * the header gallery's source. Entries carry a storage id or a trusted src,
 * never a resolved URL: the clients already batch storage-url resolution
 * (useStorageImageUrls on web, getImageUrl on mobile), and resolving here would
 * cost one storage call per image on every re-run of a reactive query.
 */
export const getConversationImages = query({
  args: { conversation_id: v.id("conversations"), share_token: v.optional(v.string()) },
  handler: async (ctx, args): Promise<SessionImageEntry[]> => {
    if (!(await readableConversation(ctx, args.conversation_id, args.share_token))) return [];
    // Newest-first, so a session past the cap keeps its RECENT images (the
    // gallery opens on the last one) instead of its oldest. Both writers append
    // in transcript order — live ingest as messages arrive, the sweep walking
    // by_conversation_timestamp ascending — so creation order tracks it.
    const rows = await ctx.db
      .query("conversation_images")
      .withIndex("by_conversation_id", (q) => q.eq("conversation_id", args.conversation_id))
      .order("desc")
      .take(SESSION_GALLERY_ROW_LIMIT);
    // Rows land in insertion order, which is transcript order for live ingest
    // but not for a backfilled history (old images inserted after new ones).
    // Sort by transcript position, and dedupe defensively — a concurrent
    // backfill and live insert can race the key check.
    const byKey = new Map<string, (typeof rows)[number]>();
    for (const r of rows) byKey.set(r.image_key, r);
    return Array.from(byKey.values())
      .sort((a, b) => a.timestamp - b.timestamp || a.seq - b.seq)
      .map((r) => ({
        key: r.image_key,
        storage_id: r.storage_id ?? undefined,
        src: r.src,
        timestamp: r.timestamp,
        seq: r.seq,
        message_id: r.message_id,
      }));
  },
});

/** Every published page in this conversation, oldest first: the pages its
 *  session published (`cast publish`) and every page a message in the thread
 *  links to, wherever it was published. The header gallery shows them beside
 *  its images on web and phone. Only the membership and when each joined, as
 *  one row keyed by the conversation; the page itself (title, version, gates,
 *  capture) is artifacts.embedInfo's to say. The web feeds on
 *  conversationPages.list; getConversationPages serves builds from before it. */
export async function conversationPagesOf(ctx: QueryCtx, args: { conversation_id: Id<"conversations">; share_token?: string }): Promise<{ _id: Id<"conversations">; pages: Array<{ slug: string; created_at: number }> }> {
  const out = { _id: args.conversation_id, pages: [] as Array<{ slug: string; created_at: number }> };
  if (!(await readableConversation(ctx, args.conversation_id, args.share_token))) return out;
  out.pages = await listConversationPages(ctx, args.conversation_id, SESSION_GALLERY_ROW_LIMIT);
  return out;
}

export const getConversationPages = query({
  args: { conversation_id: v.id("conversations"), share_token: v.optional(v.string()) },
  handler: (ctx, args) => conversationPagesOf(ctx, args),
});

const IMAGE_BACKFILL_PAGE_SIZE = 300;

/**
 * Sweep a conversation's whole history into conversation_images. Live ingest
 * materializes every new image, so this only catches up the history that
 * predates the feature — once per conversation, on first open, owner-only.
 *
 * No in-flight claim: the completion stamp is the only guard, so a sweep that
 * dies midway simply restarts on the next open. Two concurrent sweeps are
 * harmless — the key check makes every insert idempotent.
 */
export const backfillConversationImages = mutation({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    if (!authUserId) throw new Error("Unauthorized");
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) throw new Error("Conversation not found");
    // The same owner rule that tells the page it owns the session (is_own):
    // the author, or a person the session was assigned to.
    if (!(await isConversationOwner(ctx, authUserId, conversation))) {
      throw new Error("Can only backfill your own conversations");
    }
    // One pass over the history serves both derived lists: images and the
    // published pages its messages link to (conversation_pages).
    const images = conversation.images_backfilled_at === undefined;
    const pages = conversation.pages_backfilled_at === undefined;
    if (!images && !pages) return;
    await ctx.scheduler.runAfter(0, internal.messages.backfillConversationImagesPage, {
      conversation_id: args.conversation_id,
      images,
      pages,
    });
  },
});

/** One page of the history sweep, then the next: it materializes the derived
 *  rows each caller asks for (images by default, pages with `pages: true`)
 *  and stamps each kind's `*_backfilled_at` when the history is done. The
 *  image and page sweeps share this one pass, started by backfillConversationImages. */
export const backfillConversationImagesPage = internalMutation({
  args: {
    conversation_id: v.id("conversations"),
    cursor: v.optional(v.string()),
    images: v.optional(v.boolean()),
    pages: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const images = args.images ?? true;
    const pages = args.pages ?? false;
    const page = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", args.conversation_id))
      .paginate({ cursor: args.cursor ?? null, numItems: IMAGE_BACKFILL_PAGE_SIZE });

    for (const msg of page.page) {
      if (images) await materializeConversationImages(ctx, args.conversation_id, msg._id, msg.timestamp, msg.content, msg.images);
      if (pages) await materializeConversationPages(ctx, args.conversation_id, msg._id, msg.timestamp, msg.content);
    }

    if (page.isDone) {
      const now = Date.now();
      await ctx.db.patch(args.conversation_id, {
        ...(images ? { images_backfilled_at: now } : {}),
        ...(pages ? { pages_backfilled_at: now } : {}),
      });
    } else {
      await ctx.scheduler.runAfter(0, internal.messages.backfillConversationImagesPage, {
        conversation_id: args.conversation_id,
        cursor: page.continueCursor,
        images,
        pages,
      });
    }
    return { scanned: page.page.length, done: page.isDone };
  },
});

export { DELIVERED_ECHO_ADOPTION_WINDOW_MS, findEchoedPendingMessage, imageEchoMatchesPending, injectedImageRefs, injectedImageStorageIds, pendingImageStorageIds, resolveEchoImages };

// The pending rows a transcript echo can adopt: every send queued for this
// conversation, matched by findEchoedPendingMessage against the redacted echo.
export async function pendingRowsForEcho(ctx: { db: any }, conversationId: Id<"conversations">): Promise<Doc<"pending_messages">[]> {
  return await ctx.db
    .query("pending_messages")
    .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conversationId))
    .collect();
}

// The echo's ack, once findEchoedPendingMessage paired a transcript user turn
// with the send it delivered. The echo is durable proof the agent received it,
// so the row turns "delivered" here, atomic with the message write, so the ack
// cannot be missed by a side channel and the 120s stuck reset stops
// re-injecting it (delivered is terminal). Tying the row to its message keeps
// a later identical send from re-adopting it (the delivered tier of the match
// keys off echo_message_id); a row already tied keeps its first message.
// Every adoption path (addMessage, and addMessages' insert and duplicate row)
// goes through here.
export async function settleEchoedPending(
  ctx: { db: any },
  pending: Doc<"pending_messages">,
  messageId: Id<"messages">,
): Promise<void> {
  await markPendingDelivered(ctx, pending);
  if (!pending.echo_message_id) await ctx.db.patch(pending._id, { echo_message_id: messageId });
}

// The pending rows a stamped turn names, read by id, each taken by one turn
// of the batch. A row of another conversation the same person owns is one
// the daemon delivered here on its behalf (a plan parent's message handed to
// its child): it settles, but its client id and sender stay with its own
// conversation (settleEchoesOn), so only this conversation's rows can be the
// turn's primary.
export async function stampedEchoRows(
  ctx: { db: any },
  conversation: { _id: Id<"conversations">; user_id: Id<"users"> },
  deliveryIds: readonly string[] | undefined,
  consumed: ReadonlySet<Id<"pending_messages">>,
): Promise<Doc<"pending_messages">[]> {
  const rows: Doc<"pending_messages">[] = [];
  for (const raw of deliveryIds ?? []) {
    const id = ctx.db.normalizeId("pending_messages", raw);
    if (!id || consumed.has(id) || rows.some((r) => r._id === id)) continue;
    const row = await ctx.db.get(id);
    if (!row) continue;
    if (String(row.conversation_id) === String(conversation._id)) rows.push(row);
    else if (String(row.owner_user_id ?? row.from_user_id) === String(conversation.user_id)) rows.push(row);
  }
  return rows;
}

/** Whether a stamped row belongs to the conversation its echo landed in. */
const isOwnRow = (row: Doc<"pending_messages">, conversationId: Id<"conversations">) =>
  String(row.conversation_id) === String(conversationId);

// A legacy batch's echo, paired by its words (see MessageBatch.echo_ids).
function legacyEchoRows(
  pendingMsgs: readonly Doc<"pending_messages">[],
  content: string | undefined,
  timestamp: number,
  consumed: ReadonlySet<Id<"pending_messages">>,
): Doc<"pending_messages">[] {
  const row = pendingMsgs.length ? findEchoedPendingMessage(pendingMsgs, content, timestamp, consumed) : undefined;
  return row ? [row] : [];
}

// Settle every delivery a turn echoes on the message that holds it. The
// message takes the sender and client id of the first delivery no other
// message took, only when it has none of its own.
async function settleEchoesOn(
  ctx: { db: any },
  message: Doc<"messages">,
  echoed: readonly Doc<"pending_messages">[],
  primary: Doc<"pending_messages"> | undefined,
): Promise<void> {
  if (primary) {
    const patch: Record<string, unknown> = {};
    if (!message.client_id && primary.client_id) patch.client_id = primary.client_id;
    if (!message.from_user_id && primary.from_user_id) patch.from_user_id = primary.from_user_id;
    if (Object.keys(patch).length) await ctx.db.patch(message._id, patch);
  }
  for (const row of echoed) await settleEchoedPending(ctx, row, message._id);
}

// A person typing into a team session's own terminal answers it too: their
// words arrive here, not through a send, and the rest of the team's alerts
// clear the same way (lib/teamSessionAnswer). Only a turn a person opened
// (lib/userSend.turnOpener), never a session's message, a trigger's wake or a
// summary, and the answerer is that person.
export async function answerTeamSessionFromTranscript(ctx: { db: any }, conversation: Doc<"conversations">, opener: TurnOpener | null) {
  if (opener?.origin !== "person" || !(await isTeamOwnedConversation(ctx, conversation._id, conversation))) return;
  await recordTeamAnswer(ctx, conversation._id, opener.by, await listSessionPartyIds(ctx, conversation._id), conversation.last_message_role === "assistant");
}

// Stamp what the session opened with (see titleGeneration.firstPromptOf),
// once. Only on a young session: an old row with no stamp gets it from the
// backfill, which reads its real opening, where this batch holds its latest turn.
function stampFirstPrompt(
  conversation: Doc<"conversations">,
  rows: ReadonlyArray<{ role: string; content?: string | null; tool_results?: readonly unknown[] | null }>,
  convPatch: Record<string, unknown>,
) {
  if (conversation.first_prompt || (conversation.message_count ?? 0) >= FIRST_PROMPT_STAMP_WINDOW) return;
  const opening = firstPromptOf(rows);
  if (opening) convPatch.first_prompt = redactSecrets(opening);
}

// ── Usage rollup (org-roles-standing.md T4) ──
// Claude's JSONL assistant records carry `message.usage`; the CLI parser
// forwards it per record and this folds it into conversations.usage_totals.
// One assistant turn is several records (one per content block) that share
// `message.id` and repeat the same usage block, so a turn counts once: rows
// are grouped by id inside the batch, and the last id counted is kept on the
// conversation so the next batch does not count the turn again. Only rows
// this call INSERTED count; a resync that patches existing rows carries the
// same usage and must not add it twice. A conversation that is a role's
// standing session or one of its hands also bumps the role's daily token
// counter, which is what the caps read, and every counted turn lands in its
// owner's per-day usage counters (lib/usageDaily) on the turn's own day.
type UsageIn = { input_tokens: number; output_tokens: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number } | undefined;
export type UsageRow = { usage: UsageIn; api_message_id?: string; inserted: boolean; model?: string; timestamp?: number };
export async function rollUpUsage(
  ctx: { db: any; scheduler: any },
  conversation: any,
  rows: UsageRow[],
  convPatch: Record<string, unknown>,
  now: number,
): Promise<void> {
  const prev = conversation.usage_totals ?? { input: 0, output: 0, cache_read: 0, cache_write: 0, updated_at: 0 };
  const seen = new Set<string>(prev.last_api_message_id ? [prev.last_api_message_id] : []);
  let input = 0, output = 0, cacheRead = 0, cacheWrite = 0;
  let lastId: string | undefined = prev.last_api_message_id;
  let contextTokens: number | undefined = prev.context_tokens;
  const turns: UsageTurn[] = [];
  for (const r of rows) {
    if (!r.inserted || !r.usage) continue;
    if (r.api_message_id) {
      if (seen.has(r.api_message_id)) continue;
      seen.add(r.api_message_id);
      lastId = r.api_message_id;
    }
    input += r.usage.input_tokens || 0;
    output += r.usage.output_tokens || 0;
    cacheRead += r.usage.cache_read_input_tokens || 0;
    cacheWrite += r.usage.cache_creation_input_tokens || 0;
    turns.push({ usage: r.usage, model: r.model, timestamp: r.timestamp ?? now });
    // A refused turn (a limit banner) carries an all-zero usage block; it did not
    // shrink the context, so it never overwrites the last real reading.
    const context = (r.usage.input_tokens || 0) + (r.usage.cache_read_input_tokens || 0) + (r.usage.cache_creation_input_tokens || 0);
    if (context > 0) contextTokens = context;
  }
  if (input + output + cacheRead + cacheWrite === 0) return;
  // The calibration's numerator: cost-weighted tokens billed inside the current
  // slot. Carried on the row that is being patched anyway, so measuring what the
  // fleet spends costs no extra write (usageCalibration.ts).
  const slot = calibrationSlot(now);
  const slotWeighted =
    (prev.slot === slot ? prev.slot_weighted ?? 0 : 0) +
    weightedTokens({ input, output, cache_read: cacheRead, cache_write: cacheWrite });
  convPatch.usage_totals = {
    input: prev.input + input,
    output: prev.output + output,
    cache_read: prev.cache_read + cacheRead,
    cache_write: prev.cache_write + cacheWrite,
    updated_at: now,
    slot,
    slot_weighted: slotWeighted,
    ...(contextTokens !== undefined ? { context_tokens: contextTokens } : {}),
    ...(lastId ? { last_api_message_id: lastId } : {}),
  };
  await recordUsageDays(ctx, conversation, turns);
  const roleId = conversation.standing_role_id ?? conversation.org_role_id;
  // On the session's own row, never the role (lib/orgCaps addRoleTokens).
  if (roleId) await addRoleTokens(ctx, roleId, conversation._id, input + output, now);
}

export const addMessage = mutation({
  args: {
    conversation_id: v.id("conversations"),
    message_uuid: v.optional(v.string()),
    role: v.union(
      v.literal("user"),
      v.literal("assistant"),
      v.literal("system"),
      v.literal("tool")
    ),
    content: v.optional(v.string()),
    thinking: v.optional(v.string()),
    tool_calls: v.optional(v.array(v.object({
      id: v.string(),
      name: v.string(),
      input: v.string(),
    }))),
    tool_results: v.optional(v.array(v.object({
      tool_use_id: v.string(),
      content: v.string(),
      is_error: v.optional(v.boolean()),
    }))),
    images: v.optional(v.array(v.object({
      media_type: v.string(),
      data: v.optional(v.string()),
      storage_id: v.optional(v.id("_storage")),
      tool_use_id: v.optional(v.string()),
    }))),
    files: v.optional(v.array(v.object({
      name: v.string(),
      media_type: v.string(),
      size: v.optional(v.number()),
      storage_id: v.optional(v.id("_storage")),
      tool_use_id: v.optional(v.string()),
      caption: v.optional(v.string()),
      display: v.optional(v.string()),
      error: v.optional(v.string()),
    }))),
    subtype: v.optional(v.string()),
    model: v.optional(v.string()),
    timestamp: v.optional(v.number()),
    usage: v.optional(v.object({
      input_tokens: v.number(),
      output_tokens: v.number(),
      cache_creation_input_tokens: v.optional(v.number()),
      cache_read_input_tokens: v.optional(v.number()),
    })),
    // Claude's API message id: one assistant turn spans several JSONL records
    // that share it and repeat the same usage block, so usage counts once
    // per id (rollUpUsage).
    api_message_id: v.optional(v.string()),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    let conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      throw new Error("Conversation not found");
    }

    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication failed: invalid token or session");
    }
    if (conversation.user_id.toString() !== authUserId.toString()) {
      console.warn(
        `[addMessage] cross-user write blocked: auth=${authUserId} conv=${args.conversation_id} owner=${conversation.user_id} session=${conversation.session_id ?? "?"}`,
      );
      throw new Error("Unauthorized: can only add messages to your own conversations");
    }
    refuseHostedTranscriptWrite(conversation);
    // A message newer than the expiry ends the hiding, an older one is stored hidden, none once the delete began.
    conversation = await reviveForWrite(ctx, conversation, args.timestamp || Date.now());

    const msgTimestamp = args.timestamp || Date.now();

    const safeContent = args.content ? redactSecrets(args.content) : args.content;
    const safeThinking = args.thinking ? redactSecrets(args.thinking) : args.thinking;
    const safeToolCalls = args.tool_calls?.map(tc => ({
      ...tc,
      input: redactSecrets(tc.input),
    }));
    const safeToolResults = args.tool_results?.map(tr => ({
      ...tr,
      content: redactSecrets(tr.content),
    }));

    if (args.message_uuid) {
      const existing = await ctx.db
        .query("messages")
        .withIndex("by_conversation_uuid", (q) =>
          q.eq("conversation_id", args.conversation_id).eq("message_uuid", args.message_uuid)
        )
        .first();

      if (existing) {
        const patch = buildExistingMessagePatch(existing, {
          role: args.role,
          content: safeContent,
          thinking: safeThinking,
          tool_calls: safeToolCalls,
          tool_results: safeToolResults,
          images: args.images,
          files: args.files,
          subtype: args.subtype,
          model: args.model,
        });
        if (patch) {
          await ctx.db.patch(existing._id, patch);
          // Same backfill watermark rule as addMessages: an edit far behind
          // the head is invisible to the live tail — bump the revision.
          if (existing.timestamp < conversation.updated_at - OLD_ROW_EDIT_MARGIN_MS) {
            await ctx.db.patch(args.conversation_id, {
              transcript_revision: (conversation.transcript_revision ?? 0) + 1,
            });
          }
        }
        const current = { ...existing, ...patch };
        await materializeConversationImages(ctx, args.conversation_id, existing._id, existing.timestamp,
          current.content, current.images);
        await materializeConversationPages(ctx, args.conversation_id, existing._id, existing.timestamp, current.content);
        if (safeToolCalls !== undefined || safeToolResults !== undefined) {
          await materializeFileChanges(ctx, args.conversation_id, existing._id, existing.timestamp,
            current.tool_calls, current.tool_results, extractFileChanges([existing]));
        }
        await bumpSessionTallies(ctx, conversation, existing, current);
        return existing._id;
      }
    }

    if (args.role === "user") {
      const hasContent = !!safeContent?.trim();
      const hasImages = args.images && args.images.length > 0;
      const hasToolResults = !!args.tool_results && args.tool_results.length > 0;
      if ((hasContent || hasImages) && !hasToolResults) {
        const recentMessages = await ctx.db
          .query("messages")
          .withIndex("by_conversation_timestamp", (q) =>
            q.eq("conversation_id", args.conversation_id)
          )
          .order("desc")
          .take(5);
        const dup = findDuplicateUserRow(
          recentMessages,
          { content: safeContent, timestamp: msgTimestamp, tool_results: args.tool_results, images: args.images },
          redactSecrets,
        );
        if (dup) {
          return dup._id;
        }
      }
    }

    let images = args.images;
    let contentToStore = safeContent;
    let clientIdToStore: string | undefined;
    let fromUserIdToStore: Id<"users"> | undefined;
    let matchingPending: Doc<"pending_messages"> | undefined;
    if (args.role === "user") {
      const pendingMsgs = await pendingRowsForEcho(ctx, args.conversation_id);
      matchingPending = findEchoedPendingMessage(pendingMsgs, safeContent, msgTimestamp);
      if (matchingPending) {
        contentToStore = redactSecrets(matchingPending.content);
        clientIdToStore = matchingPending.client_id;
        // Attribute the stored message to whoever enqueued the send — the
        // transcript echo itself carries no sender identity, so this is the
        // only point where "who typed it" is known.
        fromUserIdToStore = matchingPending.from_user_id;
      }
      const resolved = resolveEchoImages(images, matchingPending, safeContent || "");
      images = (resolved === null
        ? await verifiedEchoImages(ctx, safeContent || "")
        : resolved) as typeof images;
      if (images && images.length === 0) images = undefined;
    }

    const answeredAsk = args.role === "user" && !!args.tool_results?.length && answersAsk(args, await openAskIds(ctx, args.conversation_id));
    const messageId = await ctx.db.insert("messages", {
      conversation_id: args.conversation_id,
      from_user_id: fromUserIdToStore,
      message_uuid: args.message_uuid,
      role: args.role,
      content: contentToStore,
      thinking: safeThinking,
      tool_calls: safeToolCalls,
      tool_results: safeToolResults,
      images,
      files: args.files,
      subtype: args.subtype,
      model: args.model,
      usage: args.usage,
      client_id: clientIdToStore,
      timestamp: msgTimestamp,
      ...navPromptField({ role: args.role, content: contentToStore, tool_results: safeToolResults, images, subtype: args.subtype }),
    });
    if (matchingPending) await settleEchoedPending(ctx, matchingPending, messageId);
    const sendMsg = { _id: messageId, role: args.role, content: contentToStore, tool_results: safeToolResults, from_user_id: fromUserIdToStore, queued: await sendQueuedBy(ctx, args.conversation_id, matchingPending, { role: args.role, tool_results: safeToolResults }, msgTimestamp) };
    await scheduleUserSend(ctx, conversation, sendMsg, msgTimestamp);
    const opener = turnOpener(conversation, sendMsg);
    await materializeFileChanges(ctx, args.conversation_id, messageId, msgTimestamp, safeToolCalls, safeToolResults);
    await bumpSessionTallies(ctx, conversation, undefined, { tool_results: safeToolResults });
    await materializeConversationImages(ctx, args.conversation_id, messageId, msgTimestamp, contentToStore, images);
    await materializeConversationPages(ctx, args.conversation_id, messageId, msgTimestamp, contentToStore);
    if (args.role === "assistant") await markAnsweredReviewNotes(ctx, args.conversation_id, { _id: messageId, content: contentToStore, timestamp: msgTimestamp });
    if (args.role === "assistant") await relayDecisionReplyIfAsked(ctx, args.conversation_id, { _id: messageId, content: contentToStore, timestamp: msgTimestamp, subtype: args.subtype });
    const newMessageCount = conversation.message_count + 1;
    const now = Date.now();

    // Mirror addMessages' API-error banner supersession on the single-message
    // retry path so a banner inserted here is cleared once a real turn lands.
    const msgBannerKind = args.role === "assistant" ? classifyApiErrorBanner(contentToStore) : null;
    const msgIsBanner = msgBannerKind !== null;
    const wasPendingApiError = conversation.pending_api_error === true;
    const msgIsRealTurn = liftsPark({
      role: args.role,
      content: contentToStore,
      tool_calls: safeToolCalls,
      tool_results: safeToolResults,
      images,
    }, wasPendingApiError ? conversation.pending_api_error_kind : undefined);
    let supersededBanners = 0;
    if (
      apiErrorBatchAction({
        batchHasRealTurn: msgIsRealTurn,
        batchHasBanner: msgIsBanner,
        conversationPending: wasPendingApiError,
      }) === "supersede"
    ) {
      supersededBanners = await supersedeApiErrorBanners(ctx, args.conversation_id, msgTimestamp);
    }

    const convPatch: Record<string, unknown> = {
      message_count: newMessageCount - supersededBanners,
      // Activity time is the message's own time, as in writeMessageBatch: a
      // transcript uploaded again weeks later must not sort as fresh.
      updated_at: Math.max(conversation.updated_at, msgTimestamp),
      last_message_role: args.role,
      // An escalated wait ends with the next message (owners model).
      ...endedEscalationPatch(conversation, newMessageCount - supersededBanners),
    };
    noteRowsRemoved(conversation, convPatch, supersededBanners);
    stampFirstPrompt(conversation, [{ role: args.role, content: safeContent, tool_results: args.tool_results }], convPatch);
    await answerTeamSessionFromTranscript(ctx, conversation, opener);
    await rollUpUsage(ctx, conversation, [{ usage: args.usage, api_message_id: args.api_message_id, inserted: true, model: args.model, timestamp: msgTimestamp }], convPatch, now);
    const msgModel = lastKnownModelFromBatch([{ role: args.role, model: args.model, content: contentToStore, timestamp: msgTimestamp }]);
    if (msgModel && msgModel !== conversation.model) {
      convPatch.model = msgModel;
    }
    const msgEffort = lastKnownEffortFromBatch([{ role: args.role, content: contentToStore, timestamp: msgTimestamp }]);
    if (msgEffort && msgEffort !== conversation.effort) {
      convPatch.effort = msgEffort;
    }
    const safetyPatch = safetyBlockPatch(conversation, [{ role: args.role, content: contentToStore, timestamp: msgTimestamp }], now);
    const nextPending = safetyPatch ? true : nextPendingApiError({
      newestIsBanner: msgIsBanner,
      batchHasRealTurn: msgIsRealTurn,
      conversationPending: wasPendingApiError,
    });
    if (nextPending !== wasPendingApiError) {
      convPatch.pending_api_error = nextPending;
    }
    // A kept flag keeps its kind and stamp; only a fresh banner rewrites them.
    const nextBannerKind = safetyPatch?.pending_api_error_kind ?? (msgIsBanner ? msgBannerKind : nextPending ? conversation.pending_api_error_kind ?? undefined : undefined);
    if ((conversation.pending_api_error_kind ?? undefined) !== nextBannerKind) {
      convPatch.pending_api_error_kind = nextBannerKind;
    }
    const nextBannerAt = safetyPatch?.pending_api_error_at ?? (msgIsBanner ? msgTimestamp : nextPending ? conversation.pending_api_error_at ?? undefined : undefined);
    if ((conversation.pending_api_error_at ?? undefined) !== nextBannerAt) {
      convPatch.pending_api_error_at = nextBannerAt;
    }
    Object.assign(convPatch, limitResetsPatch(
      conversation,
      [{ role: args.role, content: contentToStore, timestamp: msgTimestamp }],
      { pending: nextPending, liftedAt: msgIsRealTurn ? msgTimestamp : 0, now },
    ));
    // A fresh park on a blocked-kind banner triggers the debounced reactions:
    // the auto-switch check (limit only) and the aggregated incident
    // notification (any blocked kind). Kind "error" (marked client errors)
    // is informational and never notifies.
    // A banner synced long after it was written (a transcript uploaded
    // again) is history, not an incident: it keeps its flag but wakes nothing.
    if (
      msgIsBanner &&
      nextBannerKind && nextBannerKind !== "error" &&
      (!wasPendingApiError || conversation.pending_api_error_kind !== nextBannerKind) &&
      isCurrentBlock({ pending_api_error_at: nextBannerAt }, now)
    ) {
      await onFreshApiErrorPark(ctx, conversation.user_id, nextBannerKind, args.conversation_id);
    }
    if (safetyPatch) Object.assign(convPatch, safetyPatch);
    const turnKind = pinTurnKind(sendMsg);
    Object.assign(convPatch, turnOpenerPatch(conversation, opener, turnKind ? msgTimestamp : null));
    Object.assign(convPatch, personTurnAnswersPinPatch(conversation, turnKind === "person" ? msgTimestamp : null));
    Object.assign(convPatch, personTurnStampPatch(conversation, turnKind === "person" || answeredAsk || isPersonCommand(sendMsg) ? msgTimestamp : null));
    if (args.role === "user" && contentToStore?.trim() && !isCompactionSummaryMessage(contentToStore)) {
      convPatch.last_message_preview = redactSecrets(contentToStore).replace(/\u001b\[\d+m/g, "").replace(/\[Image[:\s][^\]]*\]/gi, "").trim().slice(0, 200);
      convPatch.last_user_message_at = msgTimestamp;
    } else if (args.role === "user") {
      convPatch.last_user_message_at = msgTimestamp;
    }
    const imagePreview = await latestImagePreviewUrl(ctx, [{ content: contentToStore, images }]);
    if (imagePreview && imagePreview !== conversation.image_preview_url) {
      convPatch.image_preview_url = imagePreview;
    }
    // What the agent is doing now, off this message's newest tool call (the
    // inbox activity line; see schema.activity).
    const nextActivity = deriveActivity([{ role: args.role, timestamp: msgTimestamp, tool_calls: safeToolCalls }], conversation.activity, now);
    if (nextActivity) convPatch.activity = nextActivity;
    const toolBlocker = nextToolBlocker([{ timestamp: msgTimestamp, tool_results: safeToolResults }], conversation.tool_blocker as ToolBlocker | undefined);
    if (toolBlocker) convPatch.tool_blocker = toolBlocker;
    // Fold harness-loop events (ScheduleWakeup / scheduled_task_fire) into the
    // conversation's loop_state so the inbox trigger set sees the armed loop.
    const singleMsg = [{ role: args.role, subtype: args.subtype, timestamp: msgTimestamp, tool_calls: args.tool_calls }];
    if (batchHasLoopEvent(singleMsg)) {
      const nextLoop = deriveLoopState(conversation.loop_state, singleMsg, now);
      if (nextLoop) convPatch.loop_state = nextLoop;
    }
    await ctx.db.patch(args.conversation_id, convPatch);

    const hasToolResultReply = args.role === "user" && !!args.tool_results && args.tool_results.length > 0;
    if (args.role === "assistant" || hasToolResultReply) {
      const session = await ctx.db
        .query("managed_sessions")
        .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", args.conversation_id))
        .first();
      const nextStatus = session
        ? nextAgentStatusOnAddMessages(session.agent_status, args.role === "assistant", hasToolResultReply)
        : null;
      if (session && nextStatus) {
        await ctx.db.patch(session._id, {
          agent_status: nextStatus,
          agent_status_updated_at: Date.now(),
        });
      }
    }

    if (args.role === "assistant" && safeContent?.trim() && !isExpiredTemporary(conversation)) await noteWatchedActivity(ctx, conversation);

    // Same open-poll trigger as addMessages (the retry-queue drain delivers
    // through this singular path).
    if (args.role === "assistant" && !isExpiredTemporary(conversation) && args.tool_calls?.some((tc) => tc.name === "AskUserQuestion")) {
      await ctx.scheduler.runAfter(NEEDS_INPUT_AUQ_CHECK_DELAY_MS, internal.notifications.checkNeedsInput, {
        conversation_id: args.conversation_id,
      });
    }

    await maybeScheduleTitleGeneration(ctx, conversation, newMessageCount - 1, newMessageCount);

    if (args.role === "user" && safeContent) {
      const planMentions = safeContent.match(PLAN_MENTION);
      if (planMentions) {
        const uniquePlanMentions = [...new Set(planMentions.map(m => m.toLowerCase()))];
        for (const mention of uniquePlanMentions) {
          const plan = await ctx.db
            .query("plans")
            .withIndex("by_short_id", (q) => q.eq("short_id", mention))
            .first();
          if (plan) {
            const convPlanIds = (conversation as any).plan_ids || [];
            if (!convPlanIds.some((pid: any) => pid.toString() === plan._id.toString())) {
              convPlanIds.push(plan._id);
              await ctx.db.patch(args.conversation_id, { plan_ids: convPlanIds });
            }
            const planSessionIds = plan.session_ids || [];
            if (!planSessionIds.some((sid: any) => sid.toString() === args.conversation_id.toString())) {
              planSessionIds.push(args.conversation_id);
              await ctx.db.patch(plan._id, { session_ids: planSessionIds, updated_at: Date.now() });
              await makePermanent(ctx, args.conversation_id, "plan");
            }
          }
        }
      }

      const taskMentions = safeContent.match(TASK_MENTION);
      if (taskMentions) {
        const uniqueTaskMentions = [...new Set(taskMentions.map(m => m.toLowerCase()))];
        for (const mention of uniqueTaskMentions) {
          const task = await ctx.db
            .query("tasks")
            .withIndex("by_short_id", (q) => q.eq("short_id", mention))
            .first();
          if (task) {
            const taskConvIds = task.conversation_ids || [];
            if (!taskConvIds.some((cid: any) => cid.toString() === args.conversation_id.toString())) {
              taskConvIds.push(args.conversation_id);
              await ctx.db.patch(task._id, { conversation_ids: taskConvIds });
              await makePermanent(ctx, args.conversation_id, "task");
            }
          }
        }
      }
    }

    return messageId;
  },
});

const MAX_BATCH_SIZE = 25;

// An in-place patch to a row this far behind the conversation head counts as a
// backfill edit (resync after resume/fork, late attribution), which the live
// tail subscription cannot see — it bumps conversations.transcript_revision so
// the client's watermark triggers a snapshot refetch. Streaming patches target
// the newest row and stay inside the margin, so they bump nothing.
const OLD_ROW_EDIT_MARGIN_MS = 120_000;

// The rule Delete now's message check stands on: at one `transcript_revision` a conversation's `message_count` only ever grows. A press
// names the count and the revision its window saw, so an equal count at an equal revision means no row came and none went. Every write
// that takes a message row away raises the revision in the same patch, because a removal beside as many additions leaves the count where
// it was and, when everything it touched sits outside the tail the press signs, nothing else moves. The writers that remove a row from a
// conversation that lives on are the banner supersession (the single message path and the batch path, through supersedeApiErrorBanners)
// and deleteMessagesByUuid, and each calls this. A reading window already refetches its snapshot when the revision moves
// (hooks/useConversationMessages), so a raised revision costs each open window one page read, which writes nothing.
function noteRowsRemoved(conversation: { transcript_revision?: number }, patch: Record<string, unknown>, removed: number): void {
  if (removed > 0) patch.transcript_revision = (conversation.transcript_revision ?? 0) + 1;
}

// Deletes Claude Code API/auth-error banner messages (see isApiErrorBanner) that
// precede `beforeTs` in a conversation — used to retract a stale banner once a
// genuine turn supersedes it. Bounded to the recent tail (banners only ever sit
// at the end of a conversation) so it stays cheap. Returns how many were removed.
export async function supersedeApiErrorBanners(
  ctx: MutationCtx,
  conversationId: Id<"conversations">,
  beforeTs: number,
): Promise<number> {
  const recent = await ctx.db
    .query("messages")
    .withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", conversationId))
    .order("desc")
    .take(12);
  let deleted = 0;
  for (const r of recent) {
    if (r.timestamp < beforeTs && isBannerTurn(r) && classifyApiErrorBanner(r.content) !== "safety") {
      await ctx.db.delete(r._id);
      await dropMirroredMessage(ctx, r._id);
      deleted++;
    }
  }
  return deleted;
}

export const messageValidator = v.object({
  message_uuid: v.optional(v.string()),
  // Accepted for wire compatibility with daemons that still stamp source
  // ordering; the handler does not use them.
  source_device_id: v.optional(v.string()),
  source_revision: v.optional(v.number()),
  role: v.union(
    v.literal("user"),
    v.literal("assistant"),
    v.literal("system"),
    v.literal("tool")
  ),
  content: v.optional(v.string()),
  thinking: v.optional(v.string()),
  // Kept for hosted writes only, in message_thinking rather than on the row.
  thinking_signature: v.optional(v.string()),
  thinking_redacted: v.optional(v.boolean()),
  tool_calls: v.optional(v.array(v.object({
    id: v.string(),
    name: v.string(),
    input: v.string(),
  }))),
  tool_results: v.optional(v.array(v.object({
    tool_use_id: v.string(),
    content: v.string(),
    is_error: v.optional(v.boolean()),
  }))),
  images: v.optional(v.array(v.object({
    media_type: v.string(),
    data: v.optional(v.string()),
    storage_id: v.optional(v.id("_storage")),
    tool_use_id: v.optional(v.string()),
  }))),
  files: v.optional(v.array(v.object({
    name: v.string(),
    media_type: v.string(),
    size: v.optional(v.number()),
    storage_id: v.optional(v.id("_storage")),
    tool_use_id: v.optional(v.string()),
    caption: v.optional(v.string()),
    display: v.optional(v.string()),
    error: v.optional(v.string()),
  }))),
  subtype: v.optional(v.string()),
  model: v.optional(v.string()),
  timestamp: v.optional(v.number()),
  usage: v.optional(v.object({
    input_tokens: v.number(),
    output_tokens: v.number(),
    cache_creation_input_tokens: v.optional(v.number()),
    cache_read_input_tokens: v.optional(v.number()),
  })),
  api_message_id: v.optional(v.string()),
  // The deliveries this user turn echoes: the pending_messages ids the writer
  // handed to the agent and saw come back as this turn (the daemon's
  // deliveryEchoLedger, the hosted turn engine). The first is the one whose
  // sender, client id and words the turn takes; any others went in with it.
  delivery_ids: v.optional(v.array(v.string())),
});

/** The fields one batch message may carry (the hosted harness's MessageRow is checked against it). */
export const MESSAGE_BATCH_FIELDS = Object.keys(messageValidator.fields);

export type AddMessagesAgentStatusProjection = {
  has_assistant_message: boolean;
  has_tool_result_reply: boolean;
};

export function getAddMessagesAgentStatusProjection(
  messages: Array<{ role: string; tool_results?: unknown[] }>,
): AddMessagesAgentStatusProjection | null {
  const hasAssistantMsg = messages.some((m) => m.role === "assistant");
  const hasToolResultReply = messages.some(
    (m) => m.role === "user" && !!m.tool_results && m.tool_results.length > 0,
  );
  if (!hasAssistantMsg && !hasToolResultReply) return null;
  return {
    has_assistant_message: hasAssistantMsg,
    has_tool_result_reply: hasToolResultReply,
  };
}

/**
 * One pending agent-status check per conversation. Every message batch used to
 * schedule its own check, which made it the scheduler's most frequent job
 * (a third of all runs) while nearly every one found the status already
 * "working". A batch now opens a probe on the conversation row (patched by
 * every batch anyway) and schedules one check for when the window closes;
 * batches inside the window only fold their evidence into the open probe, and
 * the check reads the folded flags. A probe whose check never ran expires with
 * its window, so the next batch opens a new one. A working session's batches
 * land a median 6 s apart (2026-10-05), so the window spans most of them; the
 * daemon's own status writes stay the fast path and this check is the fallback.
 */
export const AGENT_STATUS_PROBE_WINDOW_MS = 10_000;

export type AgentStatusProbe = AddMessagesAgentStatusProjection & {
  /** When the scheduled check runs; a batch after it opens a new probe. */
  due_at: number;
  /** The newest batch folded in: the daemon's own status write after it wins. */
  at: number;
};

export function nextAgentStatusProbe(
  current: AgentStatusProbe | undefined,
  projection: AddMessagesAgentStatusProjection,
  now: number,
): { probe: AgentStatusProbe; schedule: boolean } {
  if (current && current.due_at > now) {
    return {
      schedule: false,
      probe: {
        due_at: current.due_at,
        at: now,
        has_assistant_message: current.has_assistant_message || projection.has_assistant_message,
        has_tool_result_reply: current.has_tool_result_reply || projection.has_tool_result_reply,
      },
    };
  }
  return { schedule: true, probe: { ...projection, due_at: now + AGENT_STATUS_PROBE_WINDOW_MS, at: now } };
}

/**
 * Whether a check could change anything: the projection only moves an idle
 * session (on an assistant turn) or a permission-blocked one (on a tool result)
 * back to working. A working session has neither, so no probe opens and no
 * check is scheduled; nearly every check found exactly that (14,040 of 14,046
 * in an hour, 2026-10-23). A status written after this batch is newer than its
 * evidence, which the check would refuse anyway, and the next batch asks again.
 */
export async function sessionAwaitsAgentStatusProjection(
  ctx: { db: any },
  conversationId: Id<"conversations">,
  projection: AddMessagesAgentStatusProjection,
): Promise<boolean> {
  const inStatus = async (status: string) => !!(await ctx.db
    .query("managed_sessions")
    .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversationId).eq("agent_status", status))
    .first());
  return (projection.has_assistant_message && (await inStatus("idle")))
    || (projection.has_tool_result_reply && (await inStatus("permission_blocked")));
}

export function shouldApplyAddMessagesAgentStatusProjection(
  agentStatusUpdatedAt: number | undefined,
  scheduledAt: number,
): boolean {
  return agentStatusUpdatedAt === undefined || agentStatusUpdatedAt <= scheduledAt;
}

// Content-matched duplicate suppression for USER rows: the same typed message
// (or the same pasted image with no text) can reach the server twice with
// different uuids — a fast text-only sync path and a later image-aware one — so
// a fresh user row within the window is folded into the existing one.
//
// A tool result is not a typed message. Its `content` is empty, so under the
// image branch every screenshot-carrying result matched the previous tool
// result row and was silently dropped (12 of 20 browser_batch results in one
// session). Rows carrying tool_results are excluded on BOTH sides: an incoming
// result is never folded, and an existing result row is never a fold target.
export type UserDedupeRow = {
  role: string;
  content?: string;
  timestamp: number;
  tool_results?: unknown[];
  images?: unknown[];
};

export function findDuplicateUserRow<T extends UserDedupeRow>(
  recent: T[],
  incoming: { content?: string; timestamp: number; tool_results?: unknown[]; images?: unknown[] },
  normalize: (content: string) => string = (c) => c,
): T | undefined {
  if (incoming.tool_results && incoming.tool_results.length > 0) return undefined;
  const content = (incoming.content || "").trim();
  const hasImages = !!incoming.images && incoming.images.length > 0;
  if (!content && !hasImages) return undefined;
  const window = content ? 5 * 60 * 1000 : 30_000;
  return recent.find(
    (r) =>
      r.role === "user" &&
      !(r.tool_results && r.tool_results.length > 0) &&
      normalize(r.content || "").trim() === content &&
      Math.abs(incoming.timestamp - r.timestamp) < window,
  );
}

// An empty batch is a no-op (false); an oversized one is refused before any
// read. Shared by every writer of a message batch.
function batchHasWork(messages: readonly unknown[]): boolean {
  if (messages.length === 0) return false;
  if (messages.length > MAX_BATCH_SIZE) {
    throw new Error(`Batch size ${messages.length} exceeds maximum of ${MAX_BATCH_SIZE}`);
  }
  return true;
}

// A hosted conversation's transcript is written by its turn engine alone
// (writeHostedMessages). Every client writer refuses it, the owner's own token
// included: a local agent holding that token could otherwise plant assistant
// turns or tool results the model replays as its own, settle the owner's
// queued input through the echo match, or report usage.
function refuseHostedTranscriptWrite(conversation: Doc<"conversations">) {
  if (isHostedAgentType(conversation.agent_type)) {
    throw new Error("A hosted conversation's transcript is written by its turn engine");
  }
}

// `echo_ids`: the writer stamps every echo it delivered with delivery_ids, so
// an unstamped user turn is no delivery (someone typed at the terminal) and
// nothing is paired by its words. A batch without it comes from a daemon
// older than delivery ids, whose echoes are still paired by text
// (findEchoedPendingMessage), as is ackInjectedMessages' delivery_acks. Both
// go once the oldest CLI still syncing is the release that carries echo_ids.
export type MessageBatch = { conversation_id: Id<"conversations">; messages: Array<typeof messageValidator.type>; echo_ids?: boolean };

export const addMessages = mutation({
  args: {
    conversation_id: v.id("conversations"),
    messages: v.array(messageValidator),
    api_token: v.optional(v.string()),
    echo_ids: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    if (!batchHasWork(args.messages)) {
      return { inserted: 0, ids: [] };
    }

    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      throw new Error("Conversation not found");
    }

    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication failed: invalid token or session");
    }
    if (conversation.user_id.toString() !== authUserId.toString()) {
      console.warn(
        `[addMessages] cross-user write blocked: auth=${authUserId} conv=${args.conversation_id} owner=${conversation.user_id} session=${conversation.session_id ?? "?"} batch=${args.messages.length}`,
      );
      throw new Error("Unauthorized: can only add messages to your own conversations");
    }
    refuseHostedTranscriptWrite(conversation);

    return await writeMessageBatch(ctx, conversation, args);
  },
});

// The hosted assistant's transcript writer (plan pl-840): the same batch
// write as addMessages, with every side effect, for a conversation whose turns
// run in this backend and so hold no api token. Streaming rewrites one row by
// message_uuid; `usage` rides only the final write of a message, under a
// unique api_message_id, so rollUpUsage counts each model call once.
export const writeHostedMessages = internalMutation({
  args: {
    conversation_id: v.id("conversations"),
    messages: v.array(messageValidator),
  },
  handler: async (ctx, args) => {
    if (!batchHasWork(args.messages)) {
      return { inserted: 0, ids: [] };
    }
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      throw new Error("Conversation not found");
    }
    return await writeMessageBatch(ctx, conversation, args);
  },
});

// Everything addMessages does once the writer is known to own the
// conversation: the device fence, inserts and uuid rewrites, the pending echo
// settle, the conversation patch (counts, previews, usage rollup, banners),
// and the scheduled projections (agent status, title, docs, needs input).
export async function writeMessageBatch(ctx: MutationCtx, conversation: Doc<"conversations">, args: MessageBatch) {
  // As in addMessage: an expired temporary session revives on a newer message, and one being deleted refuses the batch.
  conversation = await reviveForWrite(ctx, conversation, Math.max(0, ...args.messages.map((m) => m.timestamp ?? 0)));
  // Only a hosted conversation's turn engine writes here with thinking
  // signatures and approvable tool calls (client writers refuse hosted rows).
  const hosted = isHostedAgentType(conversation.agent_type);
  const messages = args.messages.filter((msg) =>
    !(
      conversation.owner_device_id &&
      typeof msg.source_device_id === "string" &&
      typeof msg.source_revision === "number" &&
      msg.source_device_id !== conversation.owner_device_id
    )
  );
  if (messages.length === 0) {
    // The session moved to another device. Acknowledge the old daemon's
    // durable retry without letting any transcript-derived side effects
    // (status, loop state, title/doc extraction) leak through.
    return {
      inserted: 0,
      ids: [],
      transcript_revision: conversation.transcript_revision ?? 0,
    };
  }

  const ids: Id<"messages">[] = [];
  let insertedCount = 0;
  // The newest turn opener in this batch (conversations.last_turn_origin/by).
  let lastTurnOpener: TurnOpener | null = null;
  let lastTurnAt: number | null = null;
  let lastPersonTurnAt: number | null = null;
  // The newest answer a person gave the agent's own question (lib/askAnswer), or command they invoked (isPersonCommand): it stamps last_person_turn_at and moves nothing else.
  let lastAskAnswerAt = 0;
  const askedBefore = args.messages.some((m) => m.role === "user" && m.tool_results?.length) ? await openAskIds(ctx, args.conversation_id) : new Set<string>();
  const askedInBatch = askIdsOf(args.messages);
  // Batch positions this call inserted (vs patched an existing uuid), for
  // the usage rollup: a resync must never count a turn twice.
  const insertedIndexes = new Set<number>();
  let oldRowEdits = 0;
  let lastUserContentStored: string | undefined;

  // Collect pending_messages ONCE per batch instead of once per user message.
  // This was the dominant per-message read amplifier on the write hot-path —
  // a 25-message batch with several user turns re-scanned the whole pending set
  // each time. Most batches have no pending rows, so we skip the read entirely
  // unless the batch actually carries a user message. consumedPendingIds keeps a
  // pending row from matching two different user messages in the same batch.
  const batchHasUserMsg = args.messages.some((m) => m.role === "user");
  const pendingMsgs = batchHasUserMsg && !args.echo_ids ? await pendingRowsForEcho(ctx, args.conversation_id) : [];
  const consumedPendingIds = new Set<Id<"pending_messages">>();

  for (const [batchIndex, msg] of args.messages.entries()) {
    const msgTimestamp = msg.timestamp || Date.now();

    const safeContent = msg.content ? redactSecrets(msg.content) : msg.content;
    const safeThinking = msg.thinking ? redactSecrets(msg.thinking) : msg.thinking;
    // A hosted conversation's raw tool call arguments, which an approved call
    // runs with, are kept server side by storeHostedReplay; the row keeps the
    // redacted form like every other transcript.
    const safeToolCalls = msg.tool_calls?.map(tc => ({
      ...tc,
      input: redactSecrets(tc.input),
    }));
    const safeToolResults = msg.tool_results?.map(tr => ({
      ...tr,
      content: redactSecrets(tr.content),
    }));
    // Resolve the exact pending intent before duplicate suppression. Two
    // identical user sends with different client ids are distinct durable
    // commands and need distinct transcript relations for v2 coverage.
    const echoed = msg.role !== "user" ? []
      : args.echo_ids ? await stampedEchoRows(ctx, conversation, msg.delivery_ids, consumedPendingIds)
      : legacyEchoRows(pendingMsgs, safeContent, msgTimestamp, consumedPendingIds);
    // The delivery the turn takes its sender, client id and words from: one
    // no other message took first, so a client id never lands on two rows.
    const matchingPending = echoed.find((row) => !row.echo_message_id && isOwnRow(row, args.conversation_id));
    const consumeEchoed = () => { for (const row of echoed) consumedPendingIds.add(row._id); };

    if (msg.message_uuid) {
      const existing = await ctx.db
        .query("messages")
        .withIndex("by_conversation_uuid", (q) =>
          q.eq("conversation_id", args.conversation_id).eq("message_uuid", msg.message_uuid)
        )
        .first();

      if (existing) {
        const patch = buildExistingMessagePatch(existing, {
          role: msg.role,
          content: safeContent,
          thinking: safeThinking,
          tool_calls: safeToolCalls,
          tool_results: safeToolResults,
          images: msg.images,
          files: msg.files,
          subtype: msg.subtype,
          model: msg.model,
        });
        // A hosted turn streams a model message into one row and sends its
        // usage only on the final write, which lands here as a rewrite: the
        // first usage a row receives is stored and counted once, like an
        // insert (rollUpUsage, keyed by the message's api_message_id).
        const finalUsage = hosted && msg.usage && !existing.usage ? msg.usage : undefined;
        if (finalUsage) insertedIndexes.add(batchIndex);
        const written = finalUsage ? { ...(patch ?? {}), usage: finalUsage } : patch;
        if (written) {
          await ctx.db.patch(existing._id, written);
          // An edit far behind the conversation head is a backfill (resync
          // after resume/fork), invisible to the client's live tail
          // subscription — count it so the watermark bumps below. The margin
          // keeps ordinary streaming patches (which target the newest row)
          // from bumping the conversation doc on every flush.
          if (existing.timestamp < conversation.updated_at - OLD_ROW_EDIT_MARGIN_MS) {
            oldRowEdits++;
          }
        }
        const current = { ...existing, ...written };
        await materializeConversationImages(ctx, args.conversation_id, existing._id, existing.timestamp,
          current.content, current.images);
        await materializeConversationPages(ctx, args.conversation_id, existing._id, existing.timestamp, current.content);
        if (safeToolCalls !== undefined || safeToolResults !== undefined) {
          await materializeFileChanges(ctx, args.conversation_id, existing._id, existing.timestamp,
            current.tool_calls, current.tool_results, extractFileChanges([existing]));
        }
        await bumpSessionTallies(ctx, conversation, existing, current);
        if (hosted) await storeHostedReplay(ctx, args.conversation_id, existing._id, msg, { thinking: safeThinking, tool_calls: safeToolCalls });
        // A re-upload of a stored turn settles what it echoes: the id makes
        // the retry converge on the one row, whichever upload stamped first.
        if (args.echo_ids && echoed.length) {
          consumeEchoed();
          await settleEchoesOn(ctx, existing, echoed, matchingPending);
        }
        ids.push(existing._id);
        continue;
      }
    }

    if (msg.role === "user") {
      const hasContent = !!safeContent?.trim();
      const hasImages = msg.images && msg.images.length > 0;
      const hasToolResults = !!msg.tool_results && msg.tool_results.length > 0;
      if ((hasContent || hasImages) && !hasToolResults) {
        const recentMessages = await ctx.db
          .query("messages")
          .withIndex("by_conversation_timestamp", (q) =>
            q.eq("conversation_id", args.conversation_id)
          )
          .order("desc")
          .take(5);
        const dup = findDuplicateUserRow(
          recentMessages,
          { content: safeContent, timestamp: msgTimestamp, tool_results: msg.tool_results, images: msg.images },
          redactSecrets,
        );
        if (dup && (!matchingPending?.client_id ||
          dup.client_id === matchingPending.client_id)) {
          // If incoming message has images/tool_results that the existing doesn't, patch them in.
          // This handles the race where a fast sync path stores the message without images,
          // and the image-aware sync arrives later matching by content dedup.
          const patch: Record<string, unknown> = {};
          if (msg.images && msg.images.length > 0 && (!dup.images || dup.images.length === 0)) {
            patch.images = msg.images;
          }
          if (msg.tool_results && msg.tool_results.length > 0 && (!dup.tool_results || dup.tool_results.length === 0)) {
            patch.tool_results = safeToolResults;
          }
          if (Object.keys(patch).length > 0) {
            await ctx.db.patch(dup._id, { ...patch, ...navPromptPatch(dup, patch) });
          }
          consumeEchoed();
          if (echoed.length) await settleEchoesOn(ctx, dup, echoed, matchingPending);
          ids.push(dup._id);
          continue;
        }
      }
    }

    let images = msg.images;
    let contentToStore = safeContent;
    let clientIdToStore: string | undefined;
    consumeEchoed();
    if (matchingPending) {
      // A turn that carried several sends keeps the agent's words, which hold them all.
      if (echoed.length === 1) contentToStore = redactSecrets(matchingPending.content);
      clientIdToStore = matchingPending.client_id;
    }
    if (msg.role === "user") {
      const resolved = resolveEchoImages(images, matchingPending, safeContent || "");
      images = (resolved === null
        ? await verifiedEchoImages(ctx, safeContent || "")
        : resolved) as typeof images;
      if (images && images.length === 0) images = undefined;
    }

    const messageId = await ctx.db.insert("messages", {
      conversation_id: args.conversation_id,
      // Sender identity comes from the echoed pending row (team sends, cast
      // send); owner-typed terminal messages have no pending row and stay
      // unattributed, which the UI reads as "the owner".
      from_user_id: matchingPending?.from_user_id,
      message_uuid: msg.message_uuid,
      role: msg.role,
      content: contentToStore,
      thinking: safeThinking,
      tool_calls: safeToolCalls,
      tool_results: safeToolResults,
      images,
      files: msg.files,
      subtype: msg.subtype,
      model: msg.model,
      usage: msg.usage,
      client_id: clientIdToStore,
      timestamp: msgTimestamp,
      ...navPromptField({ role: msg.role, content: contentToStore, tool_results: safeToolResults, images, subtype: msg.subtype }),
    });
    for (const row of echoed) await settleEchoedPending(ctx, row, messageId);
    if (hosted) await storeHostedReplay(ctx, args.conversation_id, messageId, msg, { thinking: safeThinking, tool_calls: safeToolCalls });
    ids.push(messageId);
    insertedCount++;
    insertedIndexes.add(batchIndex);
    const sendMsg = { _id: messageId, role: msg.role, content: contentToStore, tool_results: safeToolResults, from_user_id: matchingPending?.from_user_id, queued: await sendQueuedBy(ctx, args.conversation_id, matchingPending, { role: msg.role, tool_results: safeToolResults }, msgTimestamp) };
    await scheduleUserSend(ctx, conversation, sendMsg, msgTimestamp);
    const opener = turnOpener(conversation, sendMsg);
    lastTurnOpener = opener ?? lastTurnOpener;
    const turnKind = pinTurnKind(sendMsg);
    if (turnKind) lastTurnAt = Math.max(lastTurnAt ?? 0, msgTimestamp);
    if (turnKind === "person") lastPersonTurnAt = Math.max(lastPersonTurnAt ?? 0, msgTimestamp);
    if (answersAsk(msg, askedBefore) || answersAsk(msg, askedInBatch) || isPersonCommand(sendMsg)) lastAskAnswerAt = Math.max(lastAskAnswerAt, msgTimestamp);
    await materializeFileChanges(ctx, args.conversation_id, messageId, msgTimestamp, safeToolCalls, safeToolResults);
    await bumpSessionTallies(ctx, conversation, undefined, { tool_results: safeToolResults });
    await materializeConversationImages(ctx, args.conversation_id, messageId, msgTimestamp, contentToStore, images);
    await materializeConversationPages(ctx, args.conversation_id, messageId, msgTimestamp, contentToStore);
    if (msg.role === "assistant") await markAnsweredReviewNotes(ctx, args.conversation_id, { _id: messageId, content: contentToStore, timestamp: msgTimestamp });
    if (msg.role === "assistant") await relayDecisionReplyIfAsked(ctx, args.conversation_id, { _id: messageId, content: contentToStore, timestamp: msgTimestamp, subtype: msg.subtype });
    if (msg.role === "user" && !isCompactionSummaryMessage(contentToStore)) lastUserContentStored = contentToStore;
  }

  // Each row's usage, and whether this batch is its first write (inserted, or
  // a hosted streamed row's final write): the one input both rollups below read.
  const usageRows = args.messages.map((m: any, i: number) => ({ usage: m.usage, api_message_id: m.api_message_id, inserted: insertedIndexes.has(i), model: m.model, timestamp: m.timestamp }));
  if (insertedCount > 0) {
    const newMessageCount = conversation.message_count + insertedCount;
    const lastMsg = args.messages[args.messages.length - 1];
    // Use the actual max message timestamp instead of Date.now(): for live
    // sync these match, but for historical backfill (sync_mode=all dredging
    // up months-old JSONLs) Date.now() would falsely mark every old session
    // as just-active and pollute the inbox's "needs input" / "working"
    // buckets. Math.max guards against clock skew or out-of-order batches.
    const maxMsgTs = args.messages.reduce((max, m) => Math.max(max, m.timestamp || 0), 0);

    // --- Supersede transient Claude Code API/auth-error banners ---
    // The CLI rewinds these out of its transcript on a successful retry, but
    // the daemon's append-only sync has already persisted the banner. Once a
    // genuine turn lands, delete the stale banner(s) that precede it; a
    // banner-only batch just flips the gate flag so a later turn can clear it.
    // The deletion scan only runs on the rare recovery batch — ordinary
    // traffic skips it entirely.
    const batchHasBanner = args.messages.some(isBannerTurn);
    const wasPendingApiError = conversation.pending_api_error === true;
    // Lifting is judged against the park in force at each row (parkWalk): a
    // user row queued into a full context lifts nothing.
    const { newest: newestSignificant, liftedAt: maxRealTurnTs } = parkWalk(
      args.messages,
      wasPendingApiError ? conversation.pending_api_error_kind : undefined,
    );
    const batchHasRealTurn = maxRealTurnTs > 0;

    let supersededBanners = 0;
    if (
      apiErrorBatchAction({
        batchHasRealTurn,
        batchHasBanner,
        conversationPending: wasPendingApiError,
      }) === "supersede"
    ) {
      supersededBanners = await supersedeApiErrorBanners(ctx, args.conversation_id, maxRealTurnTs);
    }

    const convPatch: Record<string, unknown> = {
      message_count: newMessageCount - supersededBanners,
      updated_at: Math.max(conversation.updated_at, maxMsgTs || Date.now()),
      last_message_role: lastMsg.role,
      // An escalated wait ends with the next message (owners model).
      ...endedEscalationPatch(conversation, newMessageCount - supersededBanners),
    };
    noteRowsRemoved(conversation, convPatch, supersededBanners);
    stampFirstPrompt(conversation, args.messages, convPatch);
    await answerTeamSessionFromTranscript(ctx, conversation, lastTurnOpener);
    await rollUpUsage(ctx, conversation, usageRows, convPatch, Date.now());
    if (oldRowEdits > 0) {
      convPatch.transcript_revision = (conversation.transcript_revision ?? 0) + 1;
    }
    const batchModel = lastKnownModelFromBatch(args.messages);
    if (batchModel && batchModel !== conversation.model) {
      convPatch.model = batchModel;
    }
    const batchEffort = lastKnownEffortFromBatch(args.messages);
    if (batchEffort && batchEffort !== conversation.effort) {
      convPatch.effort = batchEffort;
    }
    // Keep the gate flag in lockstep with "newest banner-or-turn is a banner".
    const newestIsBanner = newestSignificant != null && isBannerTurn(newestSignificant);
    const safetyPatch = safetyBlockPatch(conversation, args.messages, Date.now());
    const nextPending = safetyPatch ? true : nextPendingApiError({
      newestIsBanner,
      batchHasRealTurn,
      conversationPending: wasPendingApiError,
    });
    if (nextPending !== wasPendingApiError) {
      convPatch.pending_api_error = nextPending;
    }
    // A kept flag keeps its kind and stamp; only a fresh banner rewrites them.
    const nextBannerKind = safetyPatch?.pending_api_error_kind ?? (newestIsBanner
      ? classifyApiErrorBanner(newestSignificant!.content) ?? undefined
      : nextPending ? conversation.pending_api_error_kind ?? undefined : undefined);
    if ((conversation.pending_api_error_kind ?? undefined) !== nextBannerKind) {
      convPatch.pending_api_error_kind = nextBannerKind;
    }
    const nextBannerAt = safetyPatch?.pending_api_error_at ?? (newestIsBanner
      ? newestSignificant!.timestamp || Date.now()
      : nextPending ? conversation.pending_api_error_at ?? undefined : undefined);
    if ((conversation.pending_api_error_at ?? undefined) !== nextBannerAt) {
      convPatch.pending_api_error_at = nextBannerAt;
    }
    Object.assign(convPatch, limitResetsPatch(conversation, args.messages, {
      pending: nextPending,
      liftedAt: maxRealTurnTs,
      now: Date.now(),
    }));
    // A fresh blocked-kind park triggers the debounced reactions (see
    // addMessage): auto-switch check + aggregated incident notification.
    if (
      (newestIsBanner || safetyPatch) &&
      nextBannerKind &&
      nextBannerKind !== "error" &&
      (!wasPendingApiError || conversation.pending_api_error_kind !== nextBannerKind) &&
      isCurrentBlock({ pending_api_error_at: nextBannerAt }, Date.now())
    ) {
      await onFreshApiErrorPark(ctx, conversation.user_id, nextBannerKind, args.conversation_id);
    }
    if (safetyPatch) Object.assign(convPatch, safetyPatch);
    Object.assign(convPatch, turnOpenerPatch(conversation, lastTurnOpener, lastTurnAt));
    Object.assign(convPatch, personTurnAnswersPinPatch(conversation, lastPersonTurnAt));
    Object.assign(convPatch, personTurnStampPatch(conversation, Math.max(lastPersonTurnAt ?? 0, lastAskAnswerAt) || null));
    const userMsgs = args.messages.filter((m) => m.role === "user");
    if (userMsgs.length > 0) {
      // A compaction's summary is no one's message: the card keeps the last
      // real prompt rather than "This session is being continued…".
      const lastUserMsg = userMsgs.filter((m) => !isCompactionSummaryMessage(m.content)).at(-1);
      const lastUserTs = userMsgs.reduce((max, m) => Math.max(max, m.timestamp || 0), 0);
      if (lastUserTs > 0) {
        convPatch.last_user_message_at = lastUserTs;
      }
      const previewSrc = lastUserContentStored || lastUserMsg?.content;
      const preview = clipText(redactSecrets(previewSrc || "").replace(/\u001b\[\d+m/g, "").replace(/\[Image[:\s][^\]]*\]/gi, "").trim(), 200);
      if (preview) {
        convPatch.last_message_preview = preview;
      }
    }
    const imagePreview = await latestImagePreviewUrl(ctx, args.messages);
    if (imagePreview && imagePreview !== conversation.image_preview_url) {
      convPatch.image_preview_url = imagePreview;
    }
    // What the agent is doing now, off the batch's newest tool call (the
    // inbox activity line; see schema.activity).
    const nextActivity = deriveActivity(args.messages, conversation.activity, Date.now());
    if (nextActivity) convPatch.activity = nextActivity;
    const toolBlocker = nextToolBlocker(args.messages, conversation.tool_blocker as ToolBlocker | undefined);
    if (toolBlocker) convPatch.tool_blocker = toolBlocker;
    const agentStatusProjection = getAddMessagesAgentStatusProjection(args.messages);
    let agentStatusProbe = agentStatusProjection
      ? nextAgentStatusProbe(conversation.agent_status_probe, agentStatusProjection, Date.now())
      : null;
    if (agentStatusProbe?.schedule && !(await sessionAwaitsAgentStatusProjection(ctx, args.conversation_id, agentStatusProjection!))) {
      agentStatusProbe = null;
    }
    if (agentStatusProbe) convPatch.agent_status_probe = agentStatusProbe.probe;
    await ctx.db.patch(args.conversation_id, convPatch);

    if (agentStatusProbe?.schedule) {
      await ctx.scheduler.runAfter(AGENT_STATUS_PROBE_WINDOW_MS, internal.messages.projectAgentStatusOnAddMessages, {
        conversation_id: args.conversation_id,
      });
    }

    // Comment-thread agent reply: when this conversation is the hidden fork
    // spawned to answer in a teammate comment thread, mirror its fresh reply
    // back into the placeholder comment. Single cheap field check skips this for
    // all ordinary traffic; the mirror runs off this transaction.
    if (
      (conversation as { comment_fork_comment_id?: unknown }).comment_fork_comment_id &&
      args.messages.some((m) => m.role === "assistant" && !!m.content?.trim())
    ) {
      await ctx.scheduler.runAfter(0, internal.comments.mirrorAgentReply, {
        fork_conversation_id: args.conversation_id,
      });
    }

    await maybeScheduleTitleGeneration(ctx, conversation, conversation.message_count, newMessageCount);

  } else if (oldRowEdits > 0 || insertedIndexes.size > 0) {
    // Backfill-only batch (no inserts): still bump the watermark so tail
    // subscribers learn that rows behind their anchor changed. A hosted
    // message's final write (usage on a streamed row) is counted here.
    const convPatch: Record<string, unknown> = {};
    if (oldRowEdits > 0) convPatch.transcript_revision = (conversation.transcript_revision ?? 0) + 1;
    await rollUpUsage(ctx, conversation, usageRows, convPatch, Date.now());
    if (Object.keys(convPatch).length > 0) await ctx.db.patch(args.conversation_id, convPatch);
  }

  // Fold harness-loop events (ScheduleWakeup / scheduled_task_fire) into
  // conversation.loop_state. Like the AskUserQuestion check below, this must
  // run even when insertedCount is 0: tool_calls usually land as a PATCH to
  // the already-synced streaming message. The batchHasLoopEvent gate keeps
  // ordinary traffic free of the derivation.
  if (batchHasLoopEvent(args.messages)) {
    const nextLoop = deriveLoopState(conversation.loop_state, args.messages, Date.now());
    if (nextLoop) await ctx.db.patch(args.conversation_id, { loop_state: nextLoop });
  }

  // An AskUserQuestion tool_use arriving as the batch's newest message means
  // the agent just blocked on the user — the needs-input verdict flips NOW,
  // on this message write, not on any status write (the daemon races back to
  // "working" while the poll is open, and buffered polls send no status at
  // all). Deliberately OUTSIDE the insertedCount block: the poll's tool_calls
  // usually land as a PATCH to the already-synced streaming message
  // (insertedCount 0), which is exactly the batch that must schedule the
  // check. The check re-reads the messages table at fire time, so a poll
  // answered in the meantime is a no-op. (see notifications.checkNeedsInput)
  // Subscribers to every message hear assistant text in coalesced batches.
  // Outside the insert block for the same reason: streamed text lands as a
  // patch to a row already synced.
  if (args.messages.some((m) => m.role === "assistant" && !!m.content?.trim()) && !isExpiredTemporary(conversation)) {
    await noteWatchedActivity(ctx, conversation);
  }

  const newestBatchMsg = args.messages.reduce((a, b) => ((b.timestamp || 0) >= (a.timestamp || 0) ? b : a));
  if (
    newestBatchMsg.role === "assistant" &&
    !isExpiredTemporary(conversation) &&
    newestBatchMsg.tool_calls?.some((tc) => tc.name === "AskUserQuestion")
  ) {
    await ctx.scheduler.runAfter(NEEDS_INPUT_AUQ_CHECK_DELAY_MS, internal.notifications.checkNeedsInput, {
      conversation_id: args.conversation_id,
    });
  }

  return { inserted: insertedCount, ids };
}

export const projectAgentStatusOnAddMessages = internalMutation({
  args: {
    conversation_id: v.id("conversations"),
    // Jobs scheduled before the probe carried their evidence in their args.
    scheduled_at: v.optional(v.number()),
    has_assistant_message: v.optional(v.boolean()),
    has_tool_result_reply: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const evidence = args.scheduled_at !== undefined
      ? { at: args.scheduled_at, has_assistant_message: !!args.has_assistant_message, has_tool_result_reply: !!args.has_tool_result_reply }
      : (await ctx.db.get(args.conversation_id))?.agent_status_probe;
    if (!evidence) return;
    const session = await ctx.db
      .query("managed_sessions")
      .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", args.conversation_id))
      .first();
    // A hosted conversation's turn engine sets its work state itself, in the
    // mutation that ends each turn; a guess from its rows would undo that.
    if (!session || session.hosted) return;
    if (!shouldApplyAddMessagesAgentStatusProjection(session.agent_status_updated_at, evidence.at)) {
      return;
    }

    const nextStatus = nextAgentStatusOnAddMessages(
      session.agent_status,
      evidence.has_assistant_message,
      evidence.has_tool_result_reply,
    );
    if (!nextStatus) return;

    await ctx.db.patch(session._id, {
      agent_status: nextStatus,
      agent_status_updated_at: Date.now(),
    });
  },
});

export const existingMessageUuids = query({
  args: {
    conversation_id: v.string(),
    message_uuids: v.array(v.string()),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication failed: invalid token or session");
    }

    const conversationId = ctx.db.normalizeId("conversations", args.conversation_id);
    if (!conversationId) {
      return [];
    }

    const conversation = await ctx.db.get(conversationId);
    if (!conversation) {
      throw new Error("Conversation not found");
    }
    if (conversation.user_id.toString() !== authUserId.toString()) {
      throw new Error("Unauthorized: can only read your own conversations");
    }

    const unique = Array.from(new Set(args.message_uuids)).slice(0, MAX_BATCH_SIZE);
    const existing: string[] = [];
    for (const uuid of unique) {
      const found = await ctx.db
        .query("messages")
        .withIndex("by_conversation_uuid", (q) =>
          q.eq("conversation_id", conversationId).eq("message_uuid", uuid)
        )
        .first();
      if (found?.message_uuid) existing.push(found.message_uuid);
    }
    return existing;
  },
});

// Delete specific messages by uuid within a conversation. The daemon's pi
// branch-switch cleanup calls this to drop the abandoned branch's already-synced
// turns so the synced conversation equals the active branch exactly (never a splice).
// Owner-scoped (mirrors addMessages/existingMessageUuids auth) and message_count is
// reconciled on delete, the same discipline supersedeApiErrorBanners uses when it
// retracts banner rows. The daemon chunks larger orphan sets to MAX_BATCH_SIZE.
export const deleteMessagesByUuid = mutation({
  args: {
    conversation_id: v.id("conversations"),
    message_uuids: v.array(v.string()),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    if (args.message_uuids.length === 0) return { deleted: 0 };
    if (args.message_uuids.length > MAX_BATCH_SIZE) {
      throw new Error(`Batch size ${args.message_uuids.length} exceeds maximum of ${MAX_BATCH_SIZE}`);
    }

    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      throw new Error("Conversation not found");
    }

    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication failed: invalid token or session");
    }
    if (conversation.user_id.toString() !== authUserId.toString()) {
      throw new Error("Unauthorized: can only delete messages from your own conversations");
    }
    refuseHostedTranscriptWrite(conversation);

    let deleted = 0;
    for (const uuid of new Set(args.message_uuids)) {
      const existing = await ctx.db
        .query("messages")
        .withIndex("by_conversation_uuid", (q) =>
          q.eq("conversation_id", args.conversation_id).eq("message_uuid", uuid)
        )
        .first();
      if (existing) {
        await ctx.db.delete(existing._id);
        await dropMirroredMessage(ctx, existing._id);
        await bumpSessionTallies(ctx, conversation, existing, undefined);
        deleted++;
      }
    }

    if (deleted > 0) {
      const patch: Record<string, unknown> = { message_count: Math.max(0, conversation.message_count - deleted) };
      noteRowsRemoved(conversation, patch, deleted);
      await ctx.db.patch(args.conversation_id, patch);
    }

    return { deleted };
  },
});

function generateShareToken(): string {
  return crypto.randomUUID();
}

// A message share is a window onto ONE conversation: the anchor's. These
// bound what a share can name, at write and again at read (rows written
// before the bounds existed are read through them too).
const MESSAGE_SHARE_MAX_CONTEXT = 50;
const MESSAGE_SHARE_MAX_IDS = 500;
function clampShareContext(n: number | undefined): number {
  if (typeof n !== "number" || !Number.isFinite(n)) return 0;
  return Math.min(MESSAGE_SHARE_MAX_CONTEXT, Math.max(0, Math.floor(n)));
}

export const generateMessageShareLink = mutation({
  args: {
    message_id: v.id("messages"),
    context_before: v.optional(v.number()),
    context_after: v.optional(v.number()),
    message_ids: v.optional(v.array(v.id("messages"))),
    note: v.optional(v.string()),
    include_conversation_link: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    if (!authUserId) {
      throw new Error("Unauthorized: must be logged in");
    }

    const message = await ctx.db.get(args.message_id);
    if (!message) {
      throw new Error("Message not found");
    }

    const conversation = await ctx.db.get(message.conversation_id);
    if (!conversation) {
      throw new Error("Conversation not found");
    }

    // Publishing messages to anyone with the link is the owner's consent to
    // give, never a teammate's: reading a session is not leave to publish it.
    const isOwner = await isConversationOwner(ctx, authUserId, conversation);
    if (!isOwner) {
      throw new Error("Only the session's owner can share its messages by link");
    }

    // Linking the full conversation requires a public share_token on it. Only
    // the owner may mint one (making a conversation public is the owner's
    // consent); a team member can link it only if it is already public.
    let includeConversationLink = false;
    if (args.include_conversation_link) {
      if (conversation.share_token) {
        includeConversationLink = true;
      } else if (isOwner) {
        await claimShareToken(ctx, "conversations", conversation, generateShareToken(), authUserId);
        includeConversationLink = true;
      } else {
        throw new Error("Only the conversation owner can make the full conversation public");
      }
    }

    // Every listed message must belong to the anchor's conversation, the one
    // the caller was just admitted to. Without this a share could publish any
    // message id from any tenant.
    if (args.message_ids) {
      if (args.message_ids.length > MESSAGE_SHARE_MAX_IDS) {
        throw new Error(`A share holds at most ${MESSAGE_SHARE_MAX_IDS} messages`);
      }
      for (const id of args.message_ids) {
        const listed = await ctx.db.get(id);
        if (!listed || listed.conversation_id !== message.conversation_id) {
          throw new Error("Unauthorized: shared messages must come from one conversation");
        }
      }
    }

    const shareToken = generateShareToken();
    await requireTeamPolicyAllows(ctx, { workspace: policyWorkspaceOf("conversations", conversation) }, "public_sharing_disabled");
    await makePermanent(ctx, conversation._id, "share");
    await ctx.db.insert("message_shares", {
      share_token: shareToken,
      message_id: args.message_id,
      user_id: authUserId,
      context_before: args.context_before === undefined ? undefined : clampShareContext(args.context_before),
      context_after: args.context_after === undefined ? undefined : clampShareContext(args.context_after),
      message_ids: args.message_ids,
      note: args.note,
      include_conversation_link: includeConversationLink || undefined,
      created_at: Date.now(),
    });

    return shareToken;
  },
});

export const findMessageByContent = query({
  args: {
    conversation_id: v.id("conversations"),
    search_term: v.string(),
    share_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      return null;
    }
    if ((await checkConversationAccess(ctx, authUserId, conversation, args.share_token)) === "denied") {
      return null;
    }

    const searchLower = args.search_term.toLowerCase();
    const messages = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q) =>
        q.eq("conversation_id", args.conversation_id)
      )
      .order("asc")
      .collect();

    for (const msg of messages) {
      if (msg.content && msg.content.toLowerCase().includes(searchLower)) {
        return { message_id: msg._id, timestamp: msg.timestamp };
      }
    }

    return null;
  },
});

/**
 * One page of an in-conversation search. The scan is bounded (`limit` rows
 * per call) because a single query over a whole transcript blows the
 * per-function execution cap on long sessions (a 16k-message conversation
 * timed out at 3s and took the conversation view down with it). The client
 * walks pages with `after_ts` until `next_after_ts` comes back null.
 *
 * Hits are counted on the content the transcript actually renders — context
 * tags (`<system-reminder>` and friends) are stripped first — so the counter
 * does not promise matches nobody can see.
 */
export const SEARCH_PAGE_LIMIT = 1500;

/**
 * Cut a page so it never ends in the middle of a timestamp tie. The next page
 * resumes with `gt(next_after_ts)`, so every row sharing the boundary
 * timestamp must land on one side of the cut: the page keeps rows strictly
 * before the boundary and the next call re-reads the boundary rows.
 * `rows` is `limit + 1` rows (the extra one proves there is more).
 */
export function cutSearchPage<T extends { timestamp: number }>(rows: T[], limit: number): { rows: T[]; next_after_ts: number | null } {
  if (rows.length <= limit) return { rows, next_after_ts: null };
  const boundary = rows[limit - 1].timestamp;
  const kept = rows.filter((r) => r.timestamp < boundary);
  // Every row on the page shares one timestamp: nothing precedes the boundary,
  // so keep the page and skip past it, accepting the (theoretical) tie loss
  // over an infinite loop.
  if (kept.length === 0) return { rows: rows.slice(0, limit), next_after_ts: boundary };
  return { rows: kept, next_after_ts: boundary - 1 };
}

export function searchMessageMatches<T extends { _id: Id<"messages">; timestamp: number; content?: string }>(
  rows: T[],
  terms: string[],
): { message_id: Id<"messages">; timestamp: number; match_count: number }[] {
  const matches: { message_id: Id<"messages">; timestamp: number; match_count: number }[] = [];
  for (const msg of rows) {
    if (!msg.content) continue;
    const count = countMatches(drawnText(stripContextTags(msg.content)), terms);
    if (count > 0) matches.push({ message_id: msg._id, timestamp: msg.timestamp, match_count: count });
  }
  return matches;
}

export const findAllMessagesByContent = query({
  args: {
    conversation_id: v.id("conversations"),
    search_term: v.string(),
    share_token: v.optional(v.string()),
    after_ts: v.optional(v.number()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const empty = { matches: [], next_after_ts: null as number | null };
    const authUserId = await getAuthUserId(ctx);
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) return empty;
    if ((await checkConversationAccess(ctx, authUserId, conversation, args.share_token)) === "denied") return empty;

    const terms = parseSearchTerms(args.search_term);
    if (terms.length === 0) return empty;

    const limit = Math.max(1, Math.min(args.limit ?? SEARCH_PAGE_LIMIT, SEARCH_PAGE_LIMIT));
    const after = args.after_ts;
    const rows = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q) =>
        after === undefined
          ? q.eq("conversation_id", args.conversation_id)
          : q.eq("conversation_id", args.conversation_id).gt("timestamp", after)
      )
      .order("asc")
      .take(limit + 1);

    const page = cutSearchPage(rows, limit);
    return { matches: searchMessageMatches(page.rows, terms), next_after_ts: page.next_after_ts };
  },
});

export const findMessageByContentPublic = query({
  args: {
    conversation_id: v.id("conversations"),
    search_term: v.string(),
    share_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      return null;
    }
    if (await checkConversationAccess(ctx, null, conversation, args.share_token) !== "shared") {
      return null;
    }

    const searchLower = args.search_term.toLowerCase();
    const messages = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q) =>
        q.eq("conversation_id", args.conversation_id)
      )
      .order("asc")
      .collect();

    for (const msg of messages) {
      if (msg.content && msg.content.toLowerCase().includes(searchLower)) {
        return { message_id: msg._id, timestamp: msg.timestamp };
      }
    }

    return null;
  },
});

// A message link serves only while the person who made it still owns the
// session. Links a teammate minted before minting became owner-only stop
// serving, as does a link whose maker has since lost ownership.
async function messageShareHolds(ctx: any, share: { user_id: Id<"users"> }, conversation: Doc<"conversations">): Promise<boolean> {
  return await isConversationOwner(ctx, share.user_id, conversation);
}

export const getSharedMessage = query({
  args: {
    share_token: v.string(),
  },
  handler: async (ctx, args) => {
    const share = await ctx.db
      .query("message_shares")
      .withIndex("by_share_token", (q) => q.eq("share_token", args.share_token))
      .first();

    if (!share) {
      return null;
    }

    const message = await ctx.db.get(share.message_id);
    if (!message) {
      return null;
    }

    const conversation = await ctx.db.get(message.conversation_id);
    if (!conversation || !(await messageShareHolds(ctx, share, conversation))) {
      return null;
    }

    const user = await ctx.db.get(conversation.user_id);

    let sharedMessages: typeof message[] = [];

    if (share.message_ids && share.message_ids.length > 0) {
      const msgs = await Promise.all(share.message_ids.slice(0, MESSAGE_SHARE_MAX_IDS).map(id => ctx.db.get(id)));
      // Only the anchor conversation's messages: a share row written before
      // generateMessageShareLink checked this may list foreign ids.
      sharedMessages = msgs.filter(
        (m): m is NonNullable<typeof m> => m !== null && m.conversation_id === message.conversation_id,
      );
      sharedMessages.sort((a, b) => a.timestamp - b.timestamp);
    } else if (share.context_before || share.context_after) {
      const allMessages = await ctx.db
        .query("messages")
        .withIndex("by_conversation_timestamp", (q) =>
          q.eq("conversation_id", message.conversation_id)
        )
        .collect();

      const sorted = allMessages.sort((a, b) => a.timestamp - b.timestamp);
      const targetIndex = sorted.findIndex((m) => m._id === message._id);

      if (targetIndex !== -1) {
        const startIdx = Math.max(0, targetIndex - clampShareContext(share.context_before));
        const endIdx = Math.min(sorted.length, targetIndex + clampShareContext(share.context_after) + 1);
        sharedMessages = sorted.slice(startIdx, endIdx);
      }
    }

    // A link holder reads sender names as people show themselves today.
    const [shownMessage, ...shownContext] = await publicTranscriptMessages(
      ctx, conversation, "shared", [message, ...(sharedMessages.length > 0 ? sharedMessages : [message])],
    );
    return {
      message: shownMessage,
      contextMessages: sharedMessages.length > 0 ? shownContext : [shownMessage],
      conversation: {
        _id: conversation._id,
        title: conversation.title,
        project_path: conversation.project_path,
        agent_type: conversation.agent_type,
        // Who spoke: a role's standing session is the role (session-characters.md S1).
        ...(await identityFieldsOf(conversation, (id: any) => ctx.db.get(id))),
      },
      // Read live from the conversation (not copied onto the share row) so the
      // link keeps working if the token is minted later, and only when the
      // sharer opted in.
      conversationShareToken: share.include_conversation_link ? (conversation.share_token ?? null) : null,
      user: user ? { name: publicPersonLabel(user), image: user.image } : null,
      note: share.note,
      sharedAt: share.created_at,
    };
  },
});

/** The agent's first message with text after a person's message, within the
 *  same turn: the next typed message from a person ends the search. */
async function firstReplyTo(ctx: QueryCtx, message: Doc<"messages">): Promise<Doc<"messages"> | null> {
  const after = await ctx.db
    .query("messages")
    .withIndex("by_conversation_timestamp", (q) =>
      q.eq("conversation_id", message.conversation_id).gt("timestamp", message.timestamp),
    )
    .take(40);
  for (const m of after) {
    if (m.role === "user" && !m.tool_results?.length && m.content?.trim()) return null;
    if (m.role === "assistant" && m.content?.trim()) return m;
  }
  return null;
}

/**
 * One message by id, for a reference to it (`/conversation/<id>#msg-<id>`
 * shared into chat). Same shape as getSharedMessage so both forms of a
 * message reference render through one card; access is the conversation's
 * own rule, so a teammate who cannot read the session sees no message either.
 */
export const webGet = query({
  // Same admission as listMessages / getUserMessages: owner, team, or a
  // PRESENTED share token, so a guest reading a shared transcript can open
  // the same message the navigator lists for them.
  // `with_reply`: a chat card previews a person's message with the agent's
  // answer under it, so it asks for the first reply with text as well.
  args: { id: v.string(), share_token: v.optional(v.string()), with_reply: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId && !args.share_token) return null;
    let message: Doc<"messages"> | null = null;
    try {
      message = await ctx.db.get(args.id as Id<"messages">);
    } catch {}
    if (!message) return null;
    const conversation = await ctx.db.get(message.conversation_id);
    if (!conversation) return null;
    const level = await checkConversationAccess(ctx, userId, conversation, args.share_token);
    if (level === "denied") return null;
    const user = await ctx.db.get(conversation.user_id);
    // A person's message names its sender (a teammate can type into a shared session).
    const sender = message.role === "user" && message.from_user_id && message.from_user_id !== conversation.user_id
      ? await ctx.db.get(message.from_user_id)
      : user;
    const reply = args.with_reply && message.role === "user" ? await firstReplyTo(ctx, message) : null;
    const [shownMessage] = await publicTranscriptMessages(ctx, conversation, level, [message]);
    return {
      message: shownMessage,
      contextMessages: [shownMessage],
      author: sender ? { name: sender.name, image: sender.image } : null,
      reply,
      conversation: {
        _id: conversation._id,
        title: conversation.title,
        project_path: conversation.project_path,
        agent_type: conversation.agent_type,
        // Who spoke: a role's standing session is the role (session-characters.md S1).
        ...(await identityFieldsOf(conversation, (id: any) => ctx.db.get(id))),
      },
      conversationShareToken: null,
      user: user ? { name: user.name, image: user.image } : null,
      note: null,
      sharedAt: message.timestamp,
    };
  },
});

export const getSharedMessageMeta = query({
  args: {
    share_token: v.string(),
  },
  handler: async (ctx, args) => {
    const share = await ctx.db
      .query("message_shares")
      .withIndex("by_share_token", (q) => q.eq("share_token", args.share_token))
      .first();

    if (!share) return null;

    const message = await ctx.db.get(share.message_id);
    if (!message) return null;

    const conversation = await ctx.db.get(message.conversation_id);
    if (!conversation || !(await messageShareHolds(ctx, share, conversation))) return null;

    const user = await ctx.db.get(conversation.user_id);
    const author = publicPersonName(user);

    // The preview is clipped from text a link holder reads, so the names in it are rewritten first.
    const [shown] = await publicTranscriptMessages(ctx, conversation, "shared", [message]);
    const raw = shown.content?.trim() || "";
    const plain = raw.replace(/[*_`#~\[\]()>]/g, "").replace(/\n{2,}/g, " ").replace(/\n/g, " ").trim();
    const messagePreview = plain.length > 200 ? plain.slice(0, 200) + "..." : plain;

    const title = conversation.title
      || conversation.subtitle
      || "Coding Session";

    const description = share.note
      || messagePreview
      || conversation.subtitle
      || conversation.idle_summary
      || `Shared ${message.role === "user" ? "prompt" : "response"}${author ? ` from ${author}` : ""}`;

    return {
      title,
      description,
      role: message.role,
      author,
      note: share.note || null,
    };
  },
});

/**
 * Compatibility stub for cached web clients that still poll the transcript
 * watermark recovery path. The watermark no longer advances, so this always
 * reports the caller as current.
 */
export const getTranscriptChanges = query({
  args: {
    conversation_id: v.id("conversations"),
    after_revision: v.number(),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) return null;
    if ((await checkConversationAccess(ctx, authUserId, conversation)) === "denied") {
      return null;
    }
    const latestRevision = conversation.transcript_revision ?? 0;
    return {
      messages: [],
      last_revision: latestRevision,
      latest_revision: latestRevision,
      has_more: false,
    };
  },
});
