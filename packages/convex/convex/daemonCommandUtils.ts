import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { ACTIVE_AGENT_STATUSES, DAEMON_COMMAND_TTL_MS, MID_TURN_AGENT_STATUSES, START_STILL_ENDING, START_STOPPED, WORK_STARTING_DAEMON_COMMANDS, carryStartArgs, commandsSession, isClosedSession, localAgentTypeOf } from "@codecast/shared/contracts";
import { enqueuePendingMessage, releaseQueuedForUser, resetConversationPendingMessages } from "./pendingMessages";
import { cancelQuietTurn } from "./lib/cancelMessages";
import { liveCloudSpawnFor, resolveCloudDevice } from "./cloudPlacement";
import { personSendContent } from "./teamSuggestions";
import { startOnCloudHost, startQueuedForResume } from "./lib/startQueue";
import { claudeProfileResumeArgs } from "./lib/claudeProfileArgs";
import { codexProfileResumeArgs } from "./codexProfileLaunch";
import { opencodeProfileResumeArgs } from "./opencodeProfileLaunch";
import { poolMasks, type PoolMasks } from "./lib/poolLogins";
import { ConvexError } from "convex/values";
import { BROWSE_RESULT_MAX_BYTES, BROWSE_ROW_TTL_MS, parseBrowseFoldersArgs } from "@codecast/shared/contracts/browseFolders";

/**
 * Just the database handle, which is all the writers below touch. Narrower than
 * MutationCtx on purpose: the store's dispatch handlers run with a reduced
 * context (`{ db, storage?, runMutation? }`), so demanding the full mutation
 * context here would lock them out of these shared writers.
 */
type DbCtx = { db: any };

export type PendingDaemonCommand = {
  command: string;
  args?: string | null;
  _creationTime?: number;
};

export function extractDaemonCommandConversationId(args: string | null | undefined): string | null {
  if (!args) return null;
  try {
    const parsed = JSON.parse(args);
    return typeof parsed?.conversation_id === "string" ? parsed.conversation_id : null;
  } catch {
    return null;
  }
}

function matchesSessionTarget(entry: any, conv: { session_id?: string; owner_device_id?: string }): boolean {
  if (entry.target_device_id !== conv.owner_device_id) return false;
  try {
    return JSON.parse(entry.args || "null")?.session_id === conv.session_id;
  } catch {
    return false;
  }
}

export function validateSessionCommandRequestId(requestId: unknown): asserts requestId is string {
  if (typeof requestId !== "string" || requestId.length === 0 || requestId.length > 128 || /[^A-Za-z0-9_-]/.test(requestId)) {
    throw new Error("Invalid request ID: expected 1-128 letters, digits, underscores or hyphens");
  }
}

export async function findSessionCommandByRequest(ctx: DbCtx, userId: Id<"users">, requestId: string) {
  validateSessionCommandRequestId(requestId);
  return ctx.db.query("daemon_commands")
    .withIndex("by_user_request", (q: any) => q.eq("user_id", userId).eq("request_id", requestId)).unique();
}

/**
 * The commands bound to one request id, for a reader that must not fail as a
 * whole: up to two, so a caller tells "one" from "ambiguous" without the throw
 * findSessionCommandByRequest uses to refuse a write.
 */
export async function sessionCommandsByRequest(ctx: DbCtx, userId: Id<"users">, requestId: string): Promise<Doc<"daemon_commands">[]> {
  validateSessionCommandRequestId(requestId);
  return ctx.db.query("daemon_commands")
    .withIndex("by_user_request", (q: any) => q.eq("user_id", userId).eq("request_id", requestId)).take(2);
}

export const AMBIGUOUS_SESSION_COMMAND_ERROR = "Two commands share this request, so neither result can be trusted";

/**
 * One daemon command as the web's sessionCommands collection holds it. Keyed by
 * the client's request id when the command carries one, so the row a store
 * action painted on the click is the row this settles; otherwise by the
 * command id. Every feed of that collection projects through here.
 */
export function sessionCommandRow(command: Doc<"daemon_commands">, masks?: PoolMasks | null) {
  return {
    _id: command.request_id ?? command._id,
    command_id: command._id,
    conversation_id: extractDaemonCommandConversationId(command.args),
    command: command.command,
    device_id: command.target_device_id ?? null,
    requested_at: command.created_at,
    executed_at: command.executed_at ?? null,
    ...commandAnswer(command, masks),
  };
}

/** The commands whose answer names accounts of the person who sent them: the others (a file read back, git, a terminal)
 *  answer in text the server never touches. the first test of hideEmail.round6.test.ts places every command kind in one list or the other. */
export const ACCOUNT_COMMANDS: ReadonlySet<string> = new Set(["switch_account", "start_login"]);

/** A command's result and error as its sender may read them: an account command's through the masks, any other as it is.
 *  An answer that is not there reads null, or stays absent for the one reader that always left it so. */
export function commandAnswer(command: { command: string; result?: string | null; error?: string | null }, masks?: PoolMasks | null, absent: null | "absent" = null): { result?: string | null; error?: string | null } {
  const mask = masks && ACCOUNT_COMMANDS.has(command.command) ? masks : null;
  const read = (v: string | null | undefined) => (mask ? mask.text(v) : v) ?? (absent === null ? null : undefined);
  return { result: read(command.result), error: read(command.error) };
}

/** The masks to read an account command's answer through, made once per request and only when one could hold a pooled
 *  copy or a login. A daemon writes what it removed or switched to (`pool-<part before the @>`, the address), whatever
 *  version it is, so the server masks the answer for the reader and never trusts the daemon to. */
export function commandMasksFor(ctx: DbCtx, viewerId: Id<"users">): (commands: Array<{ command: string; result?: string | null; error?: string | null }>) => Promise<PoolMasks | null> {
  let made: Promise<PoolMasks> | undefined;
  return async (commands) => {
    if (!commands.some((c) => ACCOUNT_COMMANDS.has(c.command) && /pool-|@/i.test(`${c.result ?? ""} ${c.error ?? ""}`))) return null;
    return await (made ??= poolMasks(ctx, viewerId));
  };
}

// The commands that narrate a restart or a device move, newest last.
const CONVERSATION_PROGRESS_COMMANDS = new Set(["kill_session", "resume_session", "move_to_device", "start_session"]);

/**
 * The last few kill/resume/move commands for one conversation: the restart
 * ladder and a move's transfer are several rows, and a remote move's resume is
 * enqueued later by the source daemon, so a request id alone cannot follow
 * them. Restart commands are stamped with the RUNNER's user_id
 * (enqueueKillAndResume), so a second-party owner scans the runner's rows;
 * anyone else scans their own and sees nothing for a conversation they cannot
 * command.
 */
export async function recentConversationCommands(ctx: DbCtx, userId: Id<"users">, conversationId: string): Promise<Doc<"daemon_commands">[]> {
  let scanUserId = userId;
  const convId = ctx.db.normalizeId("conversations", conversationId);
  if (convId) {
    const conv = await ctx.db.get(convId);
    if (conv && conv.owner_user_id === userId && conv.user_id !== userId) scanUserId = conv.user_id;
  }
  const pending = await ctx.db.query("daemon_commands")
    .withIndex("by_user_pending", (q: any) => q.eq("user_id", scanUserId).eq("executed_at", undefined))
    .collect();
  const executed = await ctx.db.query("daemon_commands")
    .withIndex("by_user_pending", (q: any) => q.eq("user_id", scanUserId).gt("executed_at", 0))
    .order("desc")
    .take(50);
  return [...pending, ...executed]
    .filter((c: any) => CONVERSATION_PROGRESS_COMMANDS.has(c.command) && extractDaemonCommandConversationId(c.args) === conversationId)
    .sort((a: any, b: any) => a.created_at - b.created_at)
    .slice(-6);
}

/**
 * Ask the session's daemon to bring its agent back up, without killing anything
 * first. The one writer for every resume-only caller: the web's Resume button
 * (users.resumeSession), the store dispatch (dispatch.resumeSession), and
 * `cast resume --tmux`. Kill-then-resume is a different gesture and keeps its
 * own writer (enqueueKillAndResume in conversations.ts).
 *
 * This is idempotent by design at both ends. Here, a resume already queued for
 * this conversation in the last 30s dedups instead of stacking. On the daemon,
 * the resume reuses a pane whose agent is already healthy
 * (resolveLiveTmuxTarget) rather than replacing it — so calling this for a live
 * session costs nothing and returns the pane the session is already in.
 *
 * Always addressed to the RUNNER (conv.user_id), never the caller: daemon
 * commands are polled per user, so a second-party owner's resume has to reach
 * the machine actually running the session.
 */
export async function enqueueResumeSession(
  ctx: DbCtx,
  conv: Doc<"conversations">,
): Promise<{ deduplicated: boolean; command_id?: Id<"daemon_commands"> }> {
  if (conv.register_only) throw new Error("codecast does not resume a registered session");
  // Throws for a hosted conversation: no daemon resumes it.
  const agentType = localAgentTypeOf(conv.agent_type);
  // Still waiting in the work queue: it never ran, so it starts now instead.
  const queued = await startQueuedForResume(ctx, conv._id, { device: conv.owner_device_id });
  if (queued) return { deduplicated: false, command_id: queued.commandId ?? undefined };
  const pendingCommands = await ctx.db
    .query("daemon_commands")
    .withIndex("by_user_pending", (q: any) => q.eq("user_id", conv.user_id).eq("executed_at", undefined))
    .collect();

  const existing = pendingCommands.find((entry: any) => matchesSessionTarget(entry, conv) && hasRecentPendingDaemonCommand([entry], {
    conversationId: conv._id.toString(), command: "resume_session",
  }));
  if (existing) return { deduplicated: true, command_id: existing._id };

  const command_id = await ctx.db.insert("daemon_commands", {
    user_id: conv.user_id,
    command: "resume_session" as const,
    target_device_id: conv.owner_device_id,
    args: JSON.stringify({
      session_id: conv.session_id,
      agent_type: agentType,
      conversation_id: conv._id,
      project_path: conv.project_path || conv.git_root,
      ...claudeProfileResumeArgs(conv, conv.user_id),
      ...codexProfileResumeArgs(conv, conv.user_id),
      ...opencodeProfileResumeArgs(conv, conv.user_id),
    }),
    created_at: Date.now(),
  });
  return { deduplicated: false, command_id };
}

/**
 * Ask the session's daemon to park an idle pane or SDK host. The daemon independently
 * verifies exact ownership and safety and may refuse; enqueueing is no proof
 * of parking. A confirmed park preserves the transcript and resumes on send.
 *
 * There is no matching enqueueWakeSession. Waking IS a resume, and
 * enqueueResumeSession already does every part of it, so `cast wake` routes to
 * the resume mutation instead of earning a second name for one behavior.
 *
 * The daemon that owns the session polls by conv.user_id.
 */
export async function enqueueHibernateSession(
  ctx: DbCtx,
  conv: Pick<Doc<"conversations">, "_id" | "user_id" | "session_id" | "owner_device_id">,
  requestId?: string,
): Promise<{ deduplicated: boolean; command_id: Id<"daemon_commands"> }> {
  if (requestId !== undefined) validateSessionCommandRequestId(requestId);
  if (!conv.session_id || !conv.owner_device_id) throw new Error("Session has no confirmed owning device");
  const managed = await ctx.db.query("managed_sessions")
    .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conv._id)).first();
  if (!managed || managed.session_id !== conv.session_id || managed.user_id !== conv.user_id) {
    throw new Error("Managed session identity changed or is unavailable");
  }
  if (requestId !== undefined) {
    const existing = await findSessionCommandByRequest(ctx, conv.user_id, requestId);
    if (existing) {
      if (existing.command !== "hibernate_session" || !matchesSessionTarget(existing, conv) ||
        extractDaemonCommandConversationId(existing.args) !== conv._id.toString()) {
        throw new Error("Request ID is already bound to a different command or target");
      }
      return { deduplicated: true, command_id: existing._id };
    }
  } else {
    const pending = await ctx.db.query("daemon_commands")
      .withIndex("by_user_pending", (q: any) => q.eq("user_id", conv.user_id).eq("executed_at", undefined)).collect();
    const existing = pending.find((entry: any) => matchesSessionTarget(entry, conv) &&
      hasRecentPendingDaemonCommand([entry], { conversationId: conv._id.toString(), command: "hibernate_session" }));
    if (existing) return { deduplicated: true, command_id: existing._id };
  }
  const command_id = await ctx.db.insert("daemon_commands", {
    user_id: conv.user_id,
    request_id: requestId,
    target_device_id: conv.owner_device_id,
    command: "hibernate_session" as const,
    args: JSON.stringify({ session_id: conv.session_id, conversation_id: conv._id }),
    created_at: Date.now(),
  });
  return { deduplicated: false, command_id };
}

// Authorize a session command and return its live target. A session may be
// commanded by its RUNNER (conv.user_id — the account whose daemon executes
// commands) or its second-party owner (conv.owner_user_id — e.g. a Mr-Bot-run
// session assigned to a human). Callers MUST stamp the resulting
// daemon_commands row with conv.user_id: daemons poll by their own account, so
// an actor-stamped row lands on the actor's machines and fails "No session
// found" (the 2026-07-13 model-switch loop). killSession/restartSession
// keep their own variants — they must proceed on ghost rows this rejects.
// A missing row is its own error: the web resume path escalates
// "Conversation not found" to the ghost-restore restart.
export async function requireSessionCommandTarget(
  ctx: DbCtx,
  userId: Id<"users">,
  conversationId: Id<"conversations">,
): Promise<Doc<"conversations">> {
  const conv = await ctx.db.get(conversationId);
  if (!conv) throw new Error("Conversation not found");
  if (!commandsSession(conv, userId)) {
    throw new Error("Not authorized");
  }
  return conv;
}

// An Escape for the session's daemon (cli/src/escapeInterrupt.ts decides
// whether there is a turn to stop), routed to the owning device and bound to
// the web's sessionCommands row by `request_id`, like sendEscapeToSession.
// `release_queued` marks a "stop and send", whose daemon releases the queued
// row itself when it finds no turn to stop.
export async function insertEscapeCommand(
  ctx: DbCtx,
  conv: Doc<"conversations">,
  args: { pressed_at?: number; request_id?: string; release_queued?: boolean },
): Promise<void> {
  // A replayed press (the web's outbox resends a mutation whose answer it
  // lost) queues nothing: a second row under one request id makes the result
  // feed refuse the whole batch (findSessionCommandByRequest is unique()).
  if (args.request_id !== undefined && await findSessionCommandByRequest(ctx, conv.user_id, args.request_id)) return;
  // Stop and send already supplied a replacement request. A plain Stop
  // wins either order of the race with a classifier reply. The transcript
  // can arrive later and the harness may count the interruption as a turn.
  if (!args.release_queued) {
    await ctx.db.patch(conv._id, { quiet_turn_stopped_at: Date.now() });
    await cancelQuietTurn(ctx, conv);
  }
  await ctx.db.insert("daemon_commands", {
    user_id: conv.user_id,
    command: "escape",
    ...(args.request_id !== undefined ? { request_id: args.request_id } : {}),
    target_device_id: conv.owner_device_id ?? undefined,
    args: JSON.stringify({
      conversation_id: conv._id,
      ...(args.pressed_at !== undefined ? { pressed_at: args.pressed_at } : {}),
      ...(args.release_queued ? { release_queued: true } : {}),
    }),
    created_at: Date.now(),
  });
}

// "Stop and send": the message waits in the session's queue for the end of
// the turn, and the turn is told to stop, in one transaction so the Escape can
// never run ahead of the row. The interrupted turn's settle releases the row
// (managedSessions.applyAgentStatus). A session the server already sees at
// rest has nothing to stop: the row goes now, as a plain send would.
export async function stopAndSendForUser(
  ctx: DbCtx,
  userId: Id<"users">,
  conversationId: Id<"conversations">,
  content: string,
  clientId: string,
  pressedAt: number,
  requestId?: string,
): Promise<{ interrupted: boolean }> {
  const conv = await requireSessionCommandTarget(ctx, userId, conversationId);
  // A replay of a press that already stopped the turn queues neither the message nor a second stop.
  if (requestId !== undefined && await findSessionCommandByRequest(ctx, conv.user_id, requestId)) return { interrupted: true };
  await enqueuePendingMessage(ctx, conv, userId, { content: await personSendContent(ctx, conv, userId, content), client_id: clientId, human: true, until_stopped: true, pressed_at: pressedAt });
  const sessions: Array<{ agent_status?: string }> = await ctx.db.query("managed_sessions")
    .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conversationId)).collect();
  const turnRunning = sessions.some((s) => ACTIVE_AGENT_STATUSES.has(s.agent_status ?? "") || MID_TURN_AGENT_STATUSES.has(s.agent_status ?? ""));
  if (!turnRunning) {
    await releaseQueuedForUser(ctx, userId, conversationId);
    return { interrupted: false };
  }
  await insertEscapeCommand(ctx, conv, { pressed_at: pressedAt, request_id: requestId, release_queued: true });
  return { interrupted: true };
}

/**
 * Whether a person may read a daemon command's row (its verdict): their
 * own, or a session command on the runner's queue for a session they may
 * command (the people requireSessionCommandTarget lets send it).
 */
export async function canReadSessionCommand(ctx: DbCtx, userId: Id<"users">, row: { user_id: Id<"users">; args?: string | null }): Promise<boolean> {
  if (row.user_id === userId) return true;
  const convId = ctx.db.normalizeId("conversations", extractDaemonCommandConversationId(row.args) ?? "");
  const conv = convId ? await ctx.db.get(convId) : null;
  return !!conv && commandsSession(conv, userId);
}

/**
 * A row still parked on a cloud host has no agent to resume or kill, and the daemon is not shown its messages, so an
 * agent opened for it would sit idle. Resume and Restart both come here first: a start that failed, or that nobody is
 * preparing any more, is made again, and one still being prepared goes on. False when the row is not parked.
 * `deviceId` is a host picked for this try: a pick is binding, a plain retry keeps what the row was. `requestId` is
 * the press it answers, recorded as a resume that is already done.
 */
export async function restartCloudPlacement(
  ctx: DbCtx,
  conversationId: Id<"conversations">,
  opts: { leaveOut?: string[]; deviceId?: string; requestId?: string; /** Its folder changed, so a start being prepared is for the old one. */ moved?: boolean } = {},
): Promise<boolean> {
  const conv: Doc<"conversations"> | null = await ctx.db.get(conversationId);
  if (conv?.cloud_placement !== "pending" || !conv.owner_device_id) return false;
  if (conv.cloud_placement_failed_at || opts.moved || !(await liveCloudSpawnFor(ctx, conv.user_id, conv._id))) {
    const picked = opts.deviceId ? await resolveCloudDevice(ctx, conv.user_id, opts.deviceId, conv) : null;
    await startOnCloudHost(ctx, conv.user_id, conv, picked?.device_id ?? conv.owner_device_id, {
      force: true, leaveOut: opts.leaveOut, machineDefault: !picked && conv.cloud_machine_default,
    });
  }
  if (opts.requestId !== undefined) {
    const now = Date.now();
    await ctx.db.insert("daemon_commands", {
      user_id: conv.user_id,
      request_id: opts.requestId,
      command: "resume_session" as const,
      args: JSON.stringify({ session_id: conv.session_id, conversation_id: conv._id }),
      created_at: now,
      executed_at: now,
      result: JSON.stringify({ reparked: true }),
    });
  }
  return true;
}

/**
 * The gentle resume (re-attach + redeliver) — the ONE core behind
 * users.resumeSession, dispatch.resumeSession and convCommand("resumeSession").
 * Runner or second-party owner may call it; the command is runner-addressed.
 */
export async function resumeConversationSession(
  ctx: DbCtx,
  userId: Id<"users">,
  conversationId: Id<"conversations">,
  opts: { leaveOut?: string[]; deviceId?: string } = {},
): Promise<
  | { skipped: true; reason: "fresh_session_no_messages" }
  | { reparked: true }
  | { deduplicated: true }
  | { command_id: Id<"daemon_commands"> }
> {
  const conversation = await requireSessionCommandTarget(ctx, userId, conversationId);
  // Before the fresh-session skip, since a row that never started has no messages yet.
  if (conversation.cloud_placement_failed_at && await restartCloudPlacement(ctx, conversation._id, opts)) return { reparked: true };

  if (!conversation.session_id) {
    throw new Error("No session ID on this conversation");
  }

  // Skip resume for fresh 0-message sessions. The inline new-session flow
  // (DashboardLayout.handleQuickCreate, ContextChatInput.handleSubmit)
  // stamps a 10-char nanoid as session_id before any Claude process exists,
  // so a `claude --resume <nanoid>` would fail every time. The UI's
  // stuck-banner auto-resume kept firing this for brand-new sessions,
  // triggering kill → repair → reconstitute → start-fresh churn on the
  // daemon. tryStartedTmux on the daemon side already delivers the first
  // message via the pane, so a no-op here is safe.
  if ((conversation.message_count ?? 0) === 0) {
    return { skipped: true, reason: "fresh_session_no_messages" };
  }

  // A person's resume is a wake: a closed session it runs is not closed any
  // more (every machine reader would otherwise treat the live session as torn
  // down). Ending the dismissal ends the close (shared isClosedSession).
  if (isClosedSession(conversation)) await ctx.db.patch(conversation._id, { inbox_dismissed_at: undefined });

  const { deduplicated, command_id } = await enqueueResumeSession(ctx, conversation);

  // Re-queue any stranded messages so the resume actually delivers them. A message that
  // failed to reach a dead session sits as injected/failed/undeliverable; without this it
  // stays stuck and the user has to manually resend. restartSession already does this — the
  // missing call here was the asymmetry that left "Force resume" doing nothing visible.
  // Runs on the dedup path too: the queued resume still needs its messages back.
  await resetConversationPendingMessages(ctx, conversationId);
  return deduplicated ? { deduplicated: true } : { command_id: command_id! };
}

export function hasRecentPendingDaemonCommand(
  commands: PendingDaemonCommand[],
  {
    conversationId,
    command,
    now = Date.now(),
    dedupeWindowMs = 30_000,
  }: {
    conversationId: string;
    command: string;
    now?: number;
    dedupeWindowMs?: number;
  }
): boolean {
  return commands.some((entry) => {
    if (entry.command !== command) return false;
    if (extractDaemonCommandConversationId(entry.args) !== conversationId) return false;
    if (!entry._creationTime) return true;
    return now - entry._creationTime < dedupeWindowMs;
  });
}

// How far back a machine's first beat looks for kills it missed, how many
// finished commands it reads for them, and how many it sends again at once.
const MISSED_KILL_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const MISSED_KILL_SCAN = 2000;
const MISSED_KILL_LIMIT = 200;

/**
 * A kill reaches its machine only as a kill_session row, and a heartbeat from
 * ANY of the user's machines closes a row older than DAEMON_COMMAND_TTL_MS as
 * "expired_ttl". A machine that was away when its sessions were killed (asleep,
 * offline, or a daemon frozen until its watchdog restarted it) never ran those
 * kills, and nothing sent them again, so its agents kept running under killed
 * cards (23 sessions on a Mac host, 2026-12-08). The machine's first beat back
 * sends again each kill that closed unrun while it was away, or is past the TTL
 * and not yet closed, for a session that machine runs, that is still killed, and
 * that nobody started again after the kill: no later work-starting command, no
 * agent process younger than the kill. A kill sent again that expires again is
 * found by the next first beat back. Returns the conversations it sent kills for.
 */
export async function reissueMissedKills(ctx: DbCtx, userId: Id<"users">, deviceId: string, awaySince: number, at: number, now = Date.now()): Promise<string[]> {
  // Newest first. The range ends at the beat that came back, so writes after it never touch this read.
  const finished = await ctx.db.query("daemon_commands")
    .withIndex("by_user_pending", (q: any) => q.eq("user_id", userId).gt("executed_at", Math.max(awaySince, at - MISSED_KILL_LOOKBACK_MS)).lte("executed_at", at))
    .order("desc")
    .take(MISSED_KILL_SCAN);
  const pending = await ctx.db.query("daemon_commands")
    .withIndex("by_user_pending", (q: any) => q.eq("user_id", userId).eq("executed_at", undefined))
    .filter((q: any) => q.neq(q.field("waits_for_device"), true)) // still on their way, however old
    .collect();
  // Per conversation: its newest kill, and when work last started on it.
  const lastKill = new Map<string, Doc<"daemon_commands">>();
  const lastStart = new Map<string, number>();
  for (const command of [...finished, ...pending]) {
    const conversationId = extractDaemonCommandConversationId(command.args);
    if (!conversationId) continue;
    if (command.command === "kill_session" && command._creationTime > (lastKill.get(conversationId)?._creationTime ?? 0)) lastKill.set(conversationId, command);
    if (WORK_STARTING_DAEMON_COMMANDS.has(command.command)) lastStart.set(conversationId, Math.max(lastStart.get(conversationId) ?? 0, command._creationTime));
  }
  const sent: string[] = [];
  for (const [conversationId, kill] of lastKill) {
    if (sent.length >= MISSED_KILL_LIMIT) break;
    const missed = kill.executed_at === undefined ? now - kill._creationTime >= DAEMON_COMMAND_TTL_MS : kill.error === "expired_ttl";
    if (!missed || (lastStart.get(conversationId) ?? 0) > kill._creationTime) continue;
    const id = ctx.db.normalizeId("conversations", conversationId);
    const conversation = id ? await ctx.db.get(id) : null;
    if (!conversation?.inbox_killed_at || conversation.owner_device_id !== deviceId) continue;
    const agents = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", id)).collect();
    if (agents.some((agent: any) => (agent.agent_started_at ?? 0) > kill._creationTime)) continue;
    await ctx.db.insert("daemon_commands", {
      user_id: userId,
      command: "kill_session",
      // The same kill, broadcast as before, so the machine that owns the session runs it.
      args: JSON.stringify({ ...JSON.parse(kill.args!), reissue_of: kill._id }),
      created_at: now,
    });
    sent.push(conversationId);
  }
  return sent;
}

// A start_session refused for its account is saved on the machine that refused it (cli accountStartHold.ts), and so is a
// switch that gave up waiting for that start to stop running again: it takes the refused one's place.
// `conversations.held_start` names that command while the session has not come up. A start built from it for another
// machine `waits_for_device`: it does not expire, so it reaches a machine that was away. `held_on` in its args names the
// other machines that still hold a copy.

/** `saved`: the start_session ids whose copy that machine may hold. */
type Holder = { device_id: string; user_id: any; saved?: string[] };

function oneEach(holders: Holder[]): Holder[] {
  const byDevice = new Map<string, Holder>();
  for (const holder of holders) {
    const saved = [...new Set([...(byDevice.get(holder.device_id)?.saved ?? []), ...(holder.saved ?? [])])];
    byDevice.set(holder.device_id, { ...holder, saved });
  }
  return [...byDevice.values()];
}

/** Every machine that may hold a copy of the start `command` carries, with the queue each one polls. */
function holdersOf(command: any, ownerDeviceId: string | undefined): Holder[] {
  const args = JSON.parse(command.args || "{}");
  // Its own machine counts before it has reported: it may have saved the start and not yet said so.
  const own = command.target_device_id ?? ownerDeviceId;
  return oneEach([...(args.held_on ?? []), ...(own ? [{ device_id: own, user_id: command.user_id, saved: [command._id] }] : [])]);
}

/** The session is up on `deviceId`: every other machine forgets the starts it saved, however late it hears. */
async function releaseHolders(ctx: any, conv: any, holders: Holder[], deviceId: string): Promise<void> {
  for (const holder of holders) {
    if (holder.device_id === deviceId) continue;
    await ctx.db.insert("daemon_commands", {
      user_id: holder.user_id,
      command: "drop_start" as const,
      args: JSON.stringify({ conversation_id: conv._id, ids: holder.saved ?? [] }),
      created_at: Date.now(),
      target_device_id: holder.device_id,
      waits_for_device: true,
    });
  }
}

/** Close a waiting command that no machine must run any more. */
async function closeWaiting(ctx: any, command: any, error: string | undefined): Promise<void> {
  if (command?.waits_for_device && !command.executed_at) await ctx.db.patch(command._id, { executed_at: Date.now(), error });
}

/**
 * Read a start_session's answer from the machine that owns the session: refused, or saved in a refused one's place, the row
 * keeps the command; up, it keeps none and the other machines drop their copies. A report with neither a result nor an
 * error opened nothing.
 */
export async function noteHeldStart(
  ctx: any,
  command: { _id: any; user_id: any; args?: string; target_device_id?: string },
  error: string | undefined,
  result: string | undefined,
): Promise<void> {
  const args = JSON.parse(command.args || "{}");
  const id = args.conversation_id ? ctx.db.normalizeId("conversations", args.conversation_id) : null;
  const conv = id ? await ctx.db.get(id) : null;
  if (!conv) return;
  const target = command.target_device_id;
  if (target && conv.owner_device_id && target !== conv.owner_device_id) return;
  const up = result !== undefined && !error;
  const refused = !!args.cc_account_required && !!error?.startsWith("Not started:");
  // Saved by the machine it was sent to. With no target there is no telling whether that machine still owns the session.
  const saved = !!target && (error === START_STILL_ENDING || error === START_STOPPED);
  const kept = refused || saved;
  if (!up && !kept) return;
  const device = target ?? conv.owner_device_id;
  // A fresh start takes the place of one still held: what held that one is still to be told.
  const prior = conv.held_start && conv.held_start !== command._id ? await ctx.db.get(conv.held_start) : null;
  await closeWaiting(ctx, prior, "superseded");
  const holders = oneEach([...(args.held_on ?? []), ...(prior ? holdersOf(prior, conv.owner_device_id) : [])]);
  if (kept) {
    // As the machine saved it: with what the start it takes the place of says and it does not.
    const start = prior ? carryStartArgs(args, JSON.parse(prior.args || "{}")) : args;
    const held_on = oneEach([...holders, ...(device ? [{ device_id: device, user_id: command.user_id, saved: [command._id] }] : [])]);
    await ctx.db.patch(command._id, { args: JSON.stringify({ ...start, held_on }) });
  }
  const held = kept ? command._id : undefined;
  if (held !== conv.held_start) await ctx.db.patch(conv._id, { held_start: held });
  if (up) await releaseHolders(ctx, conv, holders, device);
}

/** A live session registered on `deviceId`: it owns the conversation, and a start still held for it ends. */
export async function registerOnDevice(ctx: any, conversationId: any, deviceId: string): Promise<void> {
  const conv = await ctx.db.get(conversationId);
  const start = conv?.held_start ? await ctx.db.get(conv.held_start) : null;
  if (start) {
    await closeWaiting(ctx, start, start.target_device_id === deviceId ? undefined : "superseded");
    await releaseHolders(ctx, conv, holdersOf(start, conv.owner_device_id), deviceId);
  }
  await ctx.db.patch(conversationId, { owner_device_id: deviceId, session_error: undefined, held_start: undefined });
}

/** Send the refused start to the machine the session moved to, in place of a resume with nothing to resume. */
export async function sendHeldStart(
  ctx: any,
  conv: { _id: any; held_start?: any; owner_device_id?: string },
  opts: { userId: any; deviceId: string; projectPath?: string; requestId?: string },
): Promise<string | null> {
  const start = conv.held_start ? await ctx.db.get(conv.held_start) : null;
  if (!start?.args) return null;
  const args = JSON.parse(start.args);
  const held_on = holdersOf(start, conv.owner_device_id);
  await closeWaiting(ctx, start, "superseded");
  const id = await ctx.db.insert("daemon_commands", {
    user_id: opts.userId,
    command: "start_session" as const,
    request_id: opts.requestId,
    args: JSON.stringify({ ...args, ...(opts.projectPath ? { project_path: opts.projectPath } : {}), held_on, owner_only: true }),
    created_at: Date.now(),
    target_device_id: opts.deviceId,
    waits_for_device: true,
  });
  await ctx.db.patch(conv._id, { held_start: id });
  return id;
}

/** Whether a waiting command is still wanted: a start only while its session waits for it on that machine, a
 *  release only while the session is on another one, the rest always. */
export async function stillWaitedFor(ctx: any, command: { _id: any; command: string; args?: string; target_device_id?: string }): Promise<boolean> {
  if (command.command !== "start_session" && command.command !== "release_session") return true;
  const conv = await ctx.db.get(JSON.parse(command.args || "{}").conversation_id);
  // A release that waited while its machine was away must not end a session that has come back there.
  if (command.command === "release_session") return conv?.owner_device_id !== command.target_device_id;
  return !!conv && conv.held_start === command._id && conv.owner_device_id === command.target_device_id && !conv.inbox_killed_at;
}

/** Before a held session's row is deleted: a kill has each machine with a copy drop it, prompt and all, however late. */
export async function dropHeldStart(ctx: any, conv: any): Promise<void> {
  if (!conv.held_start) return;
  const start = await ctx.db.get(conv.held_start);
  const holders = start ? holdersOf(start, conv.owner_device_id) : [];
  await closeWaiting(ctx, start, "superseded");
  const owner = conv.owner_device_id;
  if (!holders.some((holder) => holder.device_id === owner)) holders.push({ device_id: owner, user_id: conv.user_id });
  for (const holder of holders) {
    await ctx.db.insert("daemon_commands", {
      user_id: holder.user_id,
      command: "kill_session" as const,
      args: JSON.stringify({ conversation_id: conv._id, session_id: conv.session_id, cause: "delete" }),
      created_at: Date.now(),
      target_device_id: holder.device_id,
      ...(holder.device_id ? { waits_for_device: true } : {}),
    });
  }
}

// ---- `browse_folders`: a folder listing of one of the person's machines, asked by the new-session picker
// (shared/contracts/browseFolders.ts). daemon_commands rows are never deleted, and a folder list never reaches the server
// otherwise, so the row holds the path or text the person typed and the folder names the machine answered only for
// BROWSE_ROW_TTL_MS: users.requestBrowseFolders schedules blankBrowseRow for that moment, answered or not, and an answer
// that arrives after it is not stored. Kept here, in a module users.ts already loads, to hold its entry closure budget.

/** Commands a person may have waiting on one machine at once: a picker keeps one in flight. */
const MAX_WAITING = 8;

type Db = { db: any };

/** Check a listing request for one of the viewer's live machines and return the args to store. Throws for a machine that is not theirs or not live, and for a request that is not one of the two shapes. */
export async function checkBrowseRequest(
  ctx: Db,
  userId: Id<"users">,
  deviceId: string,
  request: unknown,
  now: number,
  deviceOnlineMs: number,
): Promise<{ args: string }> {
  const parsed = parseBrowseFoldersArgs(request);
  if (!parsed) throw new ConvexError("That is not a folder request");
  const device = await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", deviceId)).first();
  if (!device) throw new ConvexError("That machine is not yours: only its owner can list its folders");
  if (!(now - device.last_seen < deviceOnlineMs)) throw new ConvexError("That machine is offline");
  const queued = await ctx.db.query("daemon_commands").withIndex("by_user_pending", (q: any) => q.eq("user_id", userId).eq("executed_at", undefined)).take(200);
  const waiting = queued.filter((c: any) => c.command === "browse_folders" && c.target_device_id === deviceId).length;
  if (waiting >= MAX_WAITING) throw new ConvexError("Too many folder requests are waiting on that machine");
  return { args: JSON.stringify(parsed) };
}

/** Have the row blanked BROWSE_ROW_TTL_MS from now, answered or not (`blank` is users.blankBrowseFolders). */
export async function ensureBrowseRowBlanked(ctx: { scheduler: { runAfter: (ms: number, ref: any, args: any) => Promise<unknown> } }, blank: unknown, commandId: Id<"daemon_commands">): Promise<void> {
  await ctx.scheduler.runAfter(BROWSE_ROW_TTL_MS, blank, { command_id: commandId });
}

/** A command as staff see it: a folder request without what was typed or answered. */
export const withoutFolderNames = <T extends { command: string }>(row: T): T => (row.command === "browse_folders" ? { ...row, args: undefined, result: undefined } : row);

/** Take the typed text and the folder names off a row, and close it when nobody answered. Idempotent. */
export async function blankBrowseRow(ctx: Db, commandId: Id<"daemon_commands">, now: number): Promise<void> {
  const row = await ctx.db.get(commandId);
  if (!row || row.command !== "browse_folders") return;
  await ctx.db.patch(row._id, {
    args: undefined,
    result: undefined,
    error: row.executed_at === undefined ? "expired_ttl" : undefined,
    executed_at: row.executed_at ?? now,
  });
}

/**
 * An answer to a `browse_folders` row, before it is stored. True when it was handled here and must not be stored: it came
 * after the row was closed (blanked, expired or answered already), after the minute was up, or it is larger than any
 * daemon sends. A late answer blanks the row instead of landing on it.
 */
export async function dropBrowseAnswer(ctx: Db, command: { _id: Id<"daemon_commands">; command: string; created_at: number; executed_at?: number }, result: string | undefined, now: number): Promise<boolean> {
  if (command.command !== "browse_folders") return false;
  const late = command.executed_at !== undefined || now - command.created_at >= BROWSE_ROW_TTL_MS;
  const oversize = (result?.length ?? 0) > BROWSE_RESULT_MAX_BYTES;
  if (late || oversize) await blankBrowseRow(ctx, command._id, now);
  return late || oversize;
}

/** Commands whose args are taken off the row when it is closed unanswered (the heartbeat's stale expiry): a sealed key, a typed folder path. */
const BLANKED_WHEN_CLOSED: ReadonlySet<string> = new Set(["set_provider_key", "browse_folders"]);

/**
 * Expire this user's commands that outlived the TTL, on a heartbeat. Only the stale range
 * is read (the index ends in _creationTime): a heartbeat that read every
 * pending command conflicted with each claim and result write on any of
 * the user's machines, and failed on most beats once a user ran dozens.
 * The commands themselves reach the daemon through getMyPendingCommands,
 * a query, which the /cli/heartbeat route attaches to the beat's result.
 */
export async function expireStaleCommands(ctx: Pick<MutationCtx, "db" | "scheduler">, userId: Id<"users">, now: number): Promise<void> {
  const staleCommands = await ctx.db
    .query("daemon_commands")
    .withIndex("by_user_pending", (q) =>
      q.eq("user_id", userId).eq("executed_at", undefined).lt("_creationTime", now - DAEMON_COMMAND_TTL_MS)
    )
    .filter((q) => q.neq(q.field("waits_for_device"), true))
    .take(50);
  const unaskedHosts = new Set<string>();
  for (const stale of staleCommands) {
    if (!(now - stale._creationTime >= DAEMON_COMMAND_TTL_MS)) continue;
    if (stale.command === "cloud_spawn" && stale.claimed_at === undefined) unaskedHosts.add(JSON.parse(stale.args ?? "{}").cloud_device_id);
    await ctx.db.patch(stale._id, {
      executed_at: now,
      error: "expired_ttl",
      // Never leave an unconsumed encrypted key ciphertext lying in the row
      // (pl-207) — even expired, it's decryptable with the device's key file.
      // A folder listing's typed path goes the same way.
      ...(BLANKED_WHEN_CLOSED.has(stale.command) ? { args: undefined } : {}),
    });
  }
  // A laptop that came back with a cloud_spawn still queued can be too slow to pick it up in time, and has no second
  // return to wait for: its start is sent again. While it is away, nothing is sent until it returns (reissueStrandedCloudSpawns).
  for (const device_id of unaskedHosts) await ctx.scheduler.runAfter(0, internal.deviceReservation.startParkedSessions, { user_id: userId, device_id });
}
