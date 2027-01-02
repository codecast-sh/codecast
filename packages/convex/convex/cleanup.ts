import { getAuthUserId } from "@convex-dev/auth/server";
import { forgetNarrative } from "./lib/sessionNarrativeTrigger";
import { noteWriteCause } from "./lifecycleEvents";
import { internalMutation, mutation } from "./functions";
import { v } from "convex/values";
import { isStaff } from "./lib/staff";
import { internal } from "./_generated/api";
import { hasRecentPendingDaemonCommand, dropHeldStart } from "./daemonCommandUtils";
import { cancelTasksBoundToConversation } from "./lib/agentTaskRows";
import { cancelQueuedMessagesOnKill } from "./pendingMessages";
import { cancelQueuedMachineMessages } from "./lib/cancelMessages";
import { releaseSubagentSlot, subagentEnded } from "./subagentFleet";
import { leaveStartQueue } from "./lib/startQueue";
import { dropMoveWait } from "./lib/moveOrder";
import { classifyHideTransition, cascadeTakesDown, finishedByRow, holdFactsOnServer, nestedGroupOf } from "./lib/closeAside";
import { leadStillInClose, standsApartFromLead, stillHolds } from "@codecast/shared/contracts/closeCascade";
import { keepIdOffTemporaryList, releaseDeadParentChildrenLater } from "./lib/deadParentRelease";
import { scheduleSessionWaiters } from "./lib/workerSettleTrigger";
import { killRetires, priorityOfOwnSession } from "./lib/prioritySessionRow";
import { refuseSeatKill, recordStop, stoppedByValidator, type StoppedBy } from "./lib/seatKill";
export { classifyHideTransition };
import { rideLeadStash } from "./lib/stashRide";
import { endsForGood } from "./pendingMessageWrites";

// ---------------------------------------------------------------------------
// Abandoned empty-conversation GC.
//
// Every quick-create entry point (Ctrl+N, the compose palette, mobile) creates
// the server conversation EAGERLY — before the first message — so the daemon
// can pre-warm the agent while the user types. Abandoning that UI (Escape,
// navigate away) used to strand a contentless "New Session" row forever: the
// inbox's New bucket has no age limit and nothing ever deleted them. The web
// now converges repeated summons onto one blank session per project
// (beginOptimisticSession reuse); this sweep deletes whatever still slips
// through once it's stale.
//
// The cron covers a rolling _creationTime band just past the grace cutoff
// (hourly tick, 2h band → every row is scanned twice; deletes are idempotent).
// The same mutation takes explicit {since, until} for manual backlog drains —
// scan_limit keeps a single run inside Convex read budgets (conversation rows
// carry title embeddings, so unbounded scans are heavy).
// ---------------------------------------------------------------------------

export const EMPTY_CONVERSATION_GRACE_MS = 24 * 60 * 60 * 1000;

// Purge synced "[Codecast import] …" truncation notices — synthetic context-only
// user messages minted by the CLI's jsonlGenerator on truncated imports. New CLIs
// mark them isMeta in the JSONL (never synced) and skip them at parse time; this
// drains the rows older daemons already synced. Uses the content search index, so
// it's a global sweep with no table scan — run repeatedly until matched is 0.
//
// Deliberately does NOT decrement conversation.message_count: reconciliation
// repairs only when backend < local (repairDiscrepancies), so leaving the counter
// alone keeps backend >= local for old AND new CLIs — no position-reset/re-sync
// loop. The +1 display skew on a handful of imported conversations is harmless.
// Run with: packages/convex/run.sh cleanup:deleteImportNoticeMessages '{"dry_run":true}'
export const deleteImportNoticeMessages = internalMutation({
  args: { dry_run: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const PREFIX = "[Codecast import]";
    const candidates = await ctx.db
      .query("messages")
      .withSearchIndex("search_content_v2", (q) => q.search("content", "Codecast import session truncated"))
      .take(64);
    const notices = candidates.filter(
      (m) => m.role === "user" && m.content?.trimStart().startsWith(PREFIX),
    );
    if (!args.dry_run) {
      for (const m of notices) await ctx.db.delete(m._id);
      for (const id of new Set(notices.map((m) => m.conversation_id))) await forgetNarrative(ctx, id);
    }
    return {
      scanned: candidates.length,
      matched: notices.length,
      deleted: args.dry_run ? 0 : notices.length,
      conversations: [...new Set(notices.map((m) => m.conversation_id.toString()))],
    };
  },
});

const EMPTY_GC_BAND_MS = 2 * 60 * 60 * 1000;
// A managed session beating within this window means a real process (terminal,
// pre-warmed agent) is still attached — never sweep those.
const LIVE_HEARTBEAT_MS = 60 * 60 * 1000;

// Row-level qualification, pure so it's unit-testable. Anything that signals
// user intent or attached work disqualifies; the authoritative existence
// checks (messages, pending_messages, managed_sessions, client_state drafts)
// happen in the mutation.
export function isGcableEmptyConversation(c: {
  message_count?: number;
  has_pending_messages?: boolean;
  draft_message?: string;
  active_task_id?: unknown;
  active_plan_id?: unknown;
  plan_ids?: unknown[];
  is_subagent?: boolean;
  parent_conversation_id?: unknown;
  forked_from?: unknown;
  fork_status?: string;
  workflow_run_id?: unknown;
  is_workflow_sub?: boolean;
  is_workflow_primary?: boolean;
  inbox_pinned_at?: number;
  inbox_snoozed_until?: number;
  is_favorite?: boolean;
  share_token?: string;
  title_is_custom?: boolean;
}): boolean {
  if ((c.message_count ?? 0) !== 0) return false;
  if (c.has_pending_messages) return false;
  if (c.draft_message?.trim()) return false;
  if (c.active_task_id || c.active_plan_id || c.plan_ids?.length) return false;
  if (c.is_subagent || c.parent_conversation_id) return false;
  if (c.forked_from || c.fork_status) return false;
  if (c.workflow_run_id || c.is_workflow_sub || c.is_workflow_primary) return false;
  if (c.inbox_pinned_at || c.is_favorite || c.inbox_snoozed_until) return false;
  if (c.share_token) return false;
  if (c.title_is_custom) return false;
  return true;
}

// A client_state drafts entry is live user content when it carries any
// non-empty text or attachments; cleared drafts are nulled, not removed.
export function hasLiveDraft(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  return Object.values(entry as Record<string, unknown>).some((v) =>
    typeof v === "string" ? v.trim().length > 0 : Array.isArray(v) ? v.length > 0 : false
  );
}

// Authoritative "nothing worth keeping" check for ONE conversation — the
// denormalized flags isGcableEmptyConversation reads can lag, so confirm against
// the source tables (messages / pending_messages) and the per-user draft. Used at
// dismiss time (single conv); the batched GC sweep inlines the equivalent checks
// with a per-batch draft cache. Read-only.
export async function conversationHasNoWork(
  ctx: { db: any },
  conv: any,
): Promise<boolean> {
  if (!isGcableEmptyConversation(conv)) return false;
  const hasMsg = await ctx.db
    .query("messages")
    .withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv._id))
    .first();
  if (hasMsg) return false;
  const hasPending = await ctx.db
    .query("pending_messages")
    .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conv._id))
    .first();
  if (hasPending) return false;
  const cs = await ctx.db
    .query("client_state")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", conv.user_id))
    .first();
  const drafts = cs?.drafts && typeof cs.drafts === "object" ? (cs.drafts as Record<string, unknown>) : null;
  if (drafts && hasLiveDraft(drafts[conv._id.toString()])) return false;
  return true;
}

// Reap-vs-protect decision for a GC-eligible empty conversation, given whether a
// managed session is still heartbeating. A live heartbeat (terminal / pre-warmed
// agent) protects the row ONLY while it's still active in the inbox; a DISMISSED
// (or stashed — an empty blank has nothing worth keeping alive) empty pre-warm's
// idle agent is cruft and gets reaped (its tmux torn down via the kill_session
// reapEmptyConversation enqueues). Pure, so it's unit-testable.
export function shouldReapEmpty(
  conv: { inbox_dismissed_at?: number; inbox_stashed_at?: number },
  hasLiveHeartbeat: boolean,
): boolean {
  return !(hasLiveHeartbeat && !conv.inbox_dismissed_at && !conv.inbox_stashed_at);
}

// Reap a contentless pre-warm. Two-phase, because the live agent must die BEFORE
// the conversation does:
//
//  • If an agent is still heartbeating, enqueue a kill_session command for the
//    owning daemon and STOP — do NOT delete the conversation or its
//    managed_sessions row. The daemon resolves conversation_id -> tmux from those
//    records (its startedSessionTmux map / local conversation cache), so deleting
//    them first orphans the tmux process — the exact leak that left idle `claude`
//    agents running for weeks. The daemon unregisters the managed_session when it
//    kills; the next reap pass (now seeing no live agent) deletes the row. Deduped
//    against an already-queued kill so repeated sweeps don't pile up commands.
//    (Broadcast like switchProject's kill_session: whichever daemon owns it acts.)
//
//  • Once no agent is live, delete the conversation + any stale managed rows + the
//    creation-time git-diff blob.
//
// Caller must have confirmed the conversation has no work (conversationHasNoWork,
// or the GC sweep's inline checks).
// Enqueue a broadcast kill_session for the conversation's agent, deduped against
// a still-pending kill so repeated sweeps/dismissals don't pile up commands.
// Returns true if a command was inserted (false = one is already queued).
// `cause` names who asked (KillCause); the daemon logs it with the teardown.
export async function enqueueKillSessionCommand(
  ctx: { db: any },
  conv: { _id: any; user_id: any; session_id?: string },
  now: number = Date.now(),
  cause?: string,
  // keepWorkspace: a close keeps the worktree, the session wakes into its own folder.
  // newStop: the session stood until this stop, so a kill still pending is from before its last wake.
  opts?: { keepWorkspace?: boolean; newStop?: boolean },
): Promise<boolean> {
  const pending = opts?.newStop ? [] : await ctx.db
    .query("daemon_commands")
    .withIndex("by_user_pending", (q: any) => q.eq("user_id", conv.user_id).eq("executed_at", undefined))
    .collect();
  // A kill a machine has started on is no duplicate. It can stop the agent minutes before it reports back, and a
  // wake in between starts another agent, which only a new kill stops.
  for (const command of pending) {
    if (!hasRecentPendingDaemonCommand([command], { conversationId: conv._id.toString(), command: "kill_session", now, dedupeWindowMs: 60 * 60 * 1000 })) continue;
    const started = command.claimed_by || await ctx.db.query("daemon_command_claims")
      .withIndex("by_command_device", (q: any) => q.eq("command_id", command._id)).first();
    if (!started) return false;
  }
  await ctx.db.insert("daemon_commands", {
    user_id: conv.user_id,
    command: "kill_session" as const,
    // session_id rides along (mirrors conversations.killSession) so the daemon
    // can still tear the backend down when its conversation mapping is gone.
    args: JSON.stringify({ conversation_id: conv._id, session_id: conv.session_id, ...(cause ? { cause } : {}), ...(opts?.keepWorkspace ? { keep_workspace: true } : {}) }),
    created_at: now,
  });
  return true;
}

export async function reapEmptyConversation(
  ctx: { db: any },
  conv: { _id: any; user_id: any; author_user_id?: any; session_id?: string },
  managed?: any[],
): Promise<"kill_enqueued" | "deleted"> {
  const now = Date.now();
  const sessions = managed ?? await ctx.db
    .query("managed_sessions")
    .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conv._id))
    .collect();
  const hasLiveAgent = sessions.some((m: any) => (m.last_heartbeat ?? 0) > now - LIVE_HEARTBEAT_MS);

  if (hasLiveAgent) {
    await enqueueKillSessionCommand(ctx, conv, now, "gc_empty");
    return "kill_enqueued";
  }

  for (const m of sessions) await ctx.db.delete(m._id);
  const diffs = await ctx.db
    .query("conversation_git_diffs")
    .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conv._id))
    .collect();
  for (const d of diffs) await ctx.db.delete(d._id);
  await dropHeldStart(ctx, conv);
  await keepIdOffTemporaryList(ctx, conv); await ctx.db.delete(conv._id);
  return "deleted";
}

// One transaction shares one teardown budget. The patch-row cap and the
// cascade's per-lead batch multiplied (25 rows x 20 children each), so a web
// kill of a few leads ran hundreds of teardowns inline, passed the 3s mutation
// limit, and every retry timed out the same way (~1,800 an hour, 2026-11-11).
// Callers ask hideBudgetLeft and schedule what does not fit. The web patches a
// lead and its children together, so a row the cascade already tore down in
// this transaction is not torn down again.
const HIDE_TEARDOWNS_INLINE = 20;
// `decided`: rows this transaction's own gesture names (applyPatches notes them
// first). A cascade never writes over one, whatever order the rows come in:
// the row's own patch is its decision.
// `adoptions`: rows this gesture names only to adopt (a client's close
// adoption, decided by dispatch.ts after the cascade). The cascade leaves their
// adoption to that decision, but still takes one down that goes down with its
// lead (a teammate the client painted as standing before it knew).
type HideTxnState = { spent: number; done: Set<string>; decided: Set<string>; adoptions: Set<string> };
const hideTxnStates = new WeakMap<object, HideTxnState>();
function hideTxnState(ctx: { db: any }): HideTxnState {
  let state = hideTxnStates.get(ctx);
  if (!state) hideTxnStates.set(ctx, (state = { spent: 0, done: new Set(), decided: new Set(), adoptions: new Set() }));
  return state;
}
export function hideBudgetLeft(ctx: { db: any }): number {
  return Math.max(0, HIDE_TEARDOWNS_INLINE - hideTxnState(ctx).spent);
}
/** The conversation rows a gesture's own patch names, noted before any of them
 *  applies, so no lead's cascade overrides one of them. */
export function noteGestureRows(ctx: { db: any }, ids: Iterable<string>, adoptionIds: Iterable<string> = []): void {
  const txn = hideTxnState(ctx);
  for (const id of ids) txn.decided.add(String(id));
  for (const id of adoptionIds) txn.adoptions.add(String(id));
}

/** Charge `units` of this transaction's hide budget (a unit is about one
 *  teardown's reads; a group scan costs GROUP_SCAN_COST). */
export function spendHideBudget(ctx: { db: any }, units: number): void {
  hideTxnState(ctx).spent += units;
}
/** A lead's group scan (nestedGroupOf: up to two pages of NESTED_GROUP_SCAN
 *  rows) in hide-budget units. */
export const GROUP_SCAN_COST = 8;

// Run the lifecycle side effects of a hide patch AFTER it has landed. `doc` is
// the PRE-patch row (classifyHideTransition needs the old flags). Shared by
// every hide path — the web dispatch layer and the CLI visibility mutation
// (cast dismiss/kill) — so a hide always gets the same teardown no matter which
// surface asked for it.
//
// `forceKill` marks the caller as an EXPLICIT kill gesture (cast kill, the web's
// killSession/killSessions actions) rather than a patch that merely happens to
// carry the flag.
//
// `close` marks the web's Close gesture (closeSession/closeSessions): the same
// forced teardown, but "done looking at it", not retirement. It skips the seat
// refusal and both retirement sweeps, so the session's triggers stay armed and
// its queue stays put, and the next one that reaches it brings it back.
export async function applyHideTransition(
  ctx: { db: any },
  doc: any,
  patch: { inbox_dismissed_at?: any; inbox_stashed_at?: any },
  opts?: { cascade?: boolean; forceKill?: boolean; close?: boolean; cause?: string; cascadeVictim?: boolean; by?: StoppedBy; spare?: ReadonlySet<string> },
): Promise<{
  action: "reap" | "kill" | "none";
  canceledSchedules: number;
  canceledMessages: number;
  cascaded: number;
  teardownEnqueued: boolean;
}> {
  // An explicit kill naming a role's own session is refused (lib/seatKill);
  // a cascade from a parent never reaches a seat, and internal reaps carry no forceKill.
  if (opts?.forceKill && !opts.close && opts.cascade !== false && patch.inbox_dismissed_at) await refuseSeatKill(ctx, doc);
  const txn = hideTxnState(ctx);
  const docKey = String(doc?._id);
  if (txn.done.has(docKey)) {
    return { action: "none", canceledSchedules: 0, canceledMessages: 0, cascaded: 0, teardownEnqueued: false };
  }
  txn.done.add(docKey);
  txn.spent++;
  const classified = classifyHideTransition(patch, doc, await conversationHasNoWork(ctx, doc));
  // Kill is a DESIRED STATE, not an event. classifyHideTransition gates on the
  // FLAG's transition, so a quiet re-assert of an already-set inbox_dismissed_at
  // (the web's optimistic re-patch, a stub-rekey field flush) classifies "none"
  // and skips teardown — right for a re-assert, wrong for a deliberate one. A
  // killed session whose worker came back (daemon resurrection) still carried
  // the flag, so `cast kill` reported "already dismissed", never enqueued
  // teardown, and the worker was unkillable through the supported path. An
  // EXPLICIT kill therefore runs the kill branch whatever the flags already
  // say; teardown is idempotent daemon-side (killing a dead pane no-ops).
  const action = classified === "none" && opts?.forceKill && patch.inbox_dismissed_at ? "kill" : classified;
  let canceledSchedules = 0;
  let canceledMessages = 0;
  let teardownEnqueued = false;
  // A closed orchestrator stays closed: a next look, or a note still queued for it, would bring back what its
  // owner closed, mid-turn or not. What a person wrote stays queued, and does bring it back.
  if (opts?.close && doc && (await priorityOfOwnSession(ctx, doc))) {
    canceledSchedules = await cancelTasksBoundToConversation(ctx, doc.user_id, doc._id);
    canceledMessages = await cancelQueuedMachineMessages(ctx, doc);
    // Mid-turn it is only set aside, so no kill below records the stop its owner's next words undo.
    if (canceledSchedules && action !== "kill") await ctx.db.patch(doc._id, { stop_record: recordStop(doc, { at: patch.inbox_stashed_at ?? Date.now(), cause: opts.cause ?? "hide", by: opts.by }) });
  }
  if (action === "reap") {
    // Tear the agent down, but leave the row for gcEmptyConversations' grace
    // window. "No work" here reads only the server: a first message can still
    // be in the client's outbox (an image uploading, send-and-stash, a kill
    // from another window), and deleting the row under it loses that message
    // and strands the client's copy of the session (2026-10-01).
    teardownEnqueued = await enqueueKillSessionCommand(ctx, doc, Date.now(), `${opts?.cause ?? "hide"}:reap`);
    await leaveStartQueue(ctx, doc);
    if (doc) await dropMoveWait(ctx, doc._id);
    if (doc && patch.inbox_dismissed_at) await ctx.db.patch(doc._id, { stop_record: recordStop(doc, { at: patch.inbox_dismissed_at, cause: opts?.cause ?? "hide", by: opts?.by }) });
    await subagentEnded(ctx, doc, "killed");
  } else if (action === "kill") {
    // false = an unexecuted kill_session for this conversation is ALREADY on the
    // daemon's queue (enqueueKillSessionCommand's 1h dedupe). The desired state
    // holds either way, so callers report which it was instead of piling on a
    // duplicate command. A kill the daemon already executed leaves no pending
    // row, so the re-kill that matters — the resurrection case — always inserts.
    teardownEnqueued = await enqueueKillSessionCommand(ctx, doc, Date.now(), opts?.cause ?? "hide", { keepWorkspace: opts?.close, newStop: classified === "kill" });
    // A killed or closed session waiting in the work queue, or for the machine it left, never starts.
    await leaveStartQueue(ctx, doc);
    if (doc) await dropMoveWait(ctx, doc._id);
    // A persistent anchor never auto-completes on a dismiss/kill — it goes
    // dormant, not retired (only decommissionAnchor clears `persistent`).
    // inbox_killed_at records when the session was FIRST killed: a forced
    // re-kill re-runs the teardown but must not rewrite that history, or the
    // row's honest "killed at" jumps forward every time a resurrection is
    // stamped out (and the cascade below claims exactly this for its children).
    //
    // A close stamps neither: inbox_killed_at and status completed are the
    // retirement markers (cast send refuses a retired session, a worker's
    // report skips a retired lead, a role drops a retired seat, the daemon
    // never resumes one). A close stamps inbox_closed_at equal to its
    // dismissed stamp instead (shared isClosedSession), which those readers
    // treat as alive and the daemon reads as "do not bring it back on your
    // own" (getConversationLifecycle `closed`).
    const killPatch: Record<string, any> = {};
    if (opts?.close) {
      killPatch.inbox_closed_at = patch.inbox_dismissed_at;
    } else {
      if (!doc?.inbox_killed_at) killPatch.inbox_killed_at = Date.now();
      if (!doc?.persistent) {
        killPatch.status = "completed";
        // It also covers the workers stopped by this gesture.
        if (endsForGood(opts?.cause)) {
          killPatch.inbox_done_at = doc.inbox_killed_at ?? killPatch.inbox_killed_at;
        }
      }
    }
    if (doc) killPatch.stop_record = recordStop(doc, { at: killPatch.inbox_closed_at ?? killPatch.inbox_killed_at ?? doc.inbox_killed_at, cause: opts?.cause ?? "hide", by: opts?.by, already: !opts?.close && !!doc.inbox_killed_at });
    if (Object.keys(killPatch).length > 0) await ctx.db.patch(doc._id, killPatch);
    // A killed parent owns no child any more: they are released to their people.
    // The root kill does it; a child the cascade took down only when it has
    // children of its own (a subagent's own subagents are not cascaded).
    if (!opts?.close) await releaseDeadParentChildrenLater(ctx as any, doc, { onlyWithChildren: opts?.cascadeVictim });
    // A killed worker frees its fleet slot and keeps its worktree. A closed one
    // only frees its slot: it has not ended, so its lead hears nothing (a
    // settle note would revive the lead the person just closed).
    if (opts?.close) await releaseSubagentSlot(ctx, doc);
    else if (!doc?.persistent) await subagentEnded(ctx, doc, "killed");
    // Sessions waiting on this one (`cast state --on`) hear it stopped.
    if (!opts?.close && !doc?.persistent) await scheduleSessionWaiters(ctx, doc._id);
    // Dismiss retires the session — a standing schedule that injects
    // into it must die with it, or its next fire would silently
    // resurrect a session the user just retired. User gestures only:
    // bulk cleanup sweeps patch inbox_dismissed_at directly (not via
    // dispatch) and deliberately leave standing schedules armed. Task
    // owner = the conversation's runner (a second-party owner may be
    // triaging).
    //
    // Kill is terminal for messages ALREADY queued, or the retry loop delivers
    // one later and revives a session carrying kill metadata (and an exhausted
    // one strands the row as completed + has_pending forever). Re-runs safely on
    // a forced re-kill, taking anything queued since the first kill with it.
    //
    // Both of these are RETIREMENT effects, so a persistent anchor is exempt
    // from both: killing an anchor means dormancy, not death. Its schedules stay
    // armed on purpose — and so its queue must stay too, or the anchor wakes on
    // its next trigger and runs WITHOUT the messages the human queued for it,
    // silently. (The schedule sweep is safe to re-run: it only touches
    // scheduled/running/paused tasks, so a second pass over already-canceled
    // ones is a no-op — and a schedule re-armed since the first kill SHOULD die
    // again with it.)
    //
    // A close is not a retirement either: it keeps both, for every session but
    // a priority's orchestrator, whose schedules and machine messages went above.
    if (!opts?.close && doc && (await killRetires(ctx, doc))) {
      canceledSchedules = await cancelTasksBoundToConversation(ctx, doc.user_id, doc._id);
      canceledMessages = await cancelQueuedMessagesOnKill(ctx, doc._id);
    }
  }
  // The nested group comes down with the card, no matter which surface asked
  // (cascadeHideToNestedChildren says which children a stash takes). Runs on
  // every hide SET (not just fresh transitions) because a stash has action
  // "none" yet must still take its teammates, and the per-child already-hidden
  // guard inside makes re-asserts cheap and race-safe. The cascade's own
  // per-child transition call opts out to stay single-level.
  let cascaded = 0;
  if (opts?.cascade !== false && (patch.inbox_dismissed_at || patch.inbox_stashed_at)) {
    cascaded = await cascadeHideToNestedChildren(ctx, doc, patch, { forceKill: action === "kill" && opts?.forceKill, close: opts?.close, cause: opts?.cause, by: opts?.by, spare: opts?.spare });
  }
  return { action, canceledSchedules, canceledMessages, cascaded, teardownEnqueued };
}

// A hide gesture on a session takes its NESTED group with it — the same set
// the inbox renders beneath the card (nestParentIdOf): Task subagents
// (parent_conversation_id) and agent-team teammates (spawned_by +
// agent_team_name). A dismiss or kill stamps and tears down every child. A
// close takes only the children that go down with the lead (shared
// goesDownWithLead: Task subagents and teammates) and adopts the nested ones
// it leaves up that still hold something, so they stand as their own cards
// while the lead is closed (closeLeavesStanding). A stash stamps no child: its
// own members ride the lead's stash (lib/stashRide), and one that is never its
// own member (isOrphanOrSubagent) takes no mark; every reader files both with
// the lead (placeInboxRows, stashedAtWithRide), so they follow it back out. The web
// store sweeps its own gesture optimistically (hideSessionInDraft); this
// server twin is what makes cast kill/dismiss and every non-web caller behave
// the same. Single level, matching the web sweep: a hidden child's own Task
// subagents become orphans, which the inbox already hides.
//
// Idempotent against the web race: a child already carrying the hide flag is
// skipped, so whichever of the client's per-child patch or this cascade lands
// second sees no transition and never re-kills. cast-spawn lineage
// (spawned_by WITHOUT a team name) and forks stay first-class — the per-child
// nestParentIdOf gate is the same one the renderer uses.
//
// `forceKill` overrides that skip: an EXPLICIT kill of the lead re-tears-down
// already-flagged children too, because the group comes down as ONE unit and a
// resurrected child is exactly the bug forcing exists to fix — a lead whose
// teammate's pane survived is as unkillable as one whose own did. Their hide
// STAMP is left alone (they are already hidden; only teardown re-runs), and the
// per-child `{ cascade: false }` still keeps the sweep single-level.
export async function cascadeHideToNestedChildren(
  ctx: { db: any },
  lead: any,
  patch: { inbox_dismissed_at?: number; inbox_stashed_at?: number },
  // `spare`: children this kill leaves running (killConversation).
  opts?: { forceKill?: boolean; close?: boolean; cause?: string; by?: StoppedBy; spare?: ReadonlySet<string> },
): Promise<number> {
  const field = patch.inbox_dismissed_at ? ("inbox_dismissed_at" as const) : ("inbox_stashed_at" as const);
  const stamp = patch[field];
  if (!stamp) return 0;
  // The same group a close's aside check reads (lib/closeAside nestedGroupOf).
  const childIds: string[] = [];
  const standingIds: string[] = [];
  for (const child of await nestedGroupOf(ctx, lead)) {
    const idStr = child._id.toString();
    if (hideTxnState(ctx).decided.has(idStr)) continue; // its own patch decides it
    if (opts?.spare?.has(idStr)) continue;
    // A close leaves a child with its own process running; one that would
    // only show beneath the closed lead and still holds something stands as
    // its own card instead (shared closeLeavesStanding), judged in the
    // batches below. A finished one (its row says so, no reads) stays nested
    // under the closed lead and comes back with it.
    if (opts?.close && field === "inbox_dismissed_at" && standsApartFromLead(child)) {
      // A client's adoption of it is decided after this (dispatch.ts).
      if (!hideTxnState(ctx).adoptions.has(idStr) && !finishedByRow(child, Date.now())) standingIds.push(idStr);
      continue;
    }
    // The one per-child rule the close's aside check scans by (lib/closeAside).
    if (!cascadeTakesDown(child, field, opts)) continue;
    childIds.push(idStr);
  }
  await hideNestedChildren(ctx, lead._id, field, stamp, childIds, opts, standingIds);
  return childIds.length;
}

/** Whether the close stamped `stamp` adopts this child, by the cascade's own
 *  tests: the lead is still in that close, the child stands apart from it,
 *  sits in the window the cascade reads, and still holds something. A
 *  client's adoption of a child is decided here (dispatch.ts), so it lands as
 *  the cascade's would. The caller charges the decision; a group scan read
 *  here charges GROUP_SCAN_COST. */
export async function closeAdoptionHolds(ctx: { db: any }, child: any, stamp: number, windows: Map<string, Set<string>>): Promise<boolean> {
  if (!child?.parent_conversation_id || !standsApartFromLead(child)) return false;
  const lead = await ctx.db.get(child.parent_conversation_id);
  if (!lead || !leadStillInClose(lead, stamp)) return false;
  const key = String(lead._id);
  let win = windows.get(key);
  if (!win) {
    spendHideBudget(ctx, GROUP_SCAN_COST);
    windows.set(key, (win = new Set((await nestedGroupOf(ctx, lead)).map((c: any) => String(c._id)))));
  }
  if (!win.has(String(child._id)) || finishedByRow(child, Date.now())) return false;
  return stillHolds(await holdFactsOnServer(ctx, child, Date.now()));
}

// Each child's teardown costs tens of reads, so a lead with 175 subagents
// passed Convex's 4096-read cap inside the gesture's own transaction and the
// lead could not be hidden at all (2026-10-08). The first batch goes now; the
// rest follow in scheduled batches, which stop if the lead was un-hidden since.
const CASCADE_BATCH = 20;

async function hideNestedChildren(
  ctx: { db: any; scheduler?: any },
  leadId: any,
  field: "inbox_dismissed_at" | "inbox_stashed_at",
  stamp: number,
  childIds: string[],
  opts?: { forceKill?: boolean; close?: boolean; cause?: string; by?: StoppedBy },
  // Children a close leaves up, to adopt if they still hold something. Each
  // check reads its child's facts, so they share the batch with the teardowns.
  standingIds: string[] = [],
): Promise<void> {
  const budget = ctx.scheduler ? Math.min(CASCADE_BATCH, hideBudgetLeft(ctx)) : Infinity;
  const now = childIds.slice(0, budget);
  const txn = hideTxnState(ctx);
  for (const id of now) {
    // A child this transaction already decided (torn down, or named by the
    // same gesture's own patch: set aside, closed or killed) keeps that
    // decision, whichever of the two rows came first.
    if (txn.done.has(String(id)) || txn.decided.has(String(id))) continue;
    // A copy: applyHideTransition classifies on the PRE-patch row.
    const found = await ctx.db.get(id);
    if (!found) continue;
    const child = { ...found };
    if (field === "inbox_stashed_at") {
      const cause = `cascade<-${opts?.cause ?? "hide"}`;
      if (await rideLeadStash(ctx, child, stamp)) await applyHideTransition(ctx, child, { inbox_stashed_at: stamp }, { cascade: false, cascadeVictim: true, cause });
      continue;
    }
    const alreadyHidden = !!child[field];
    if (alreadyHidden && !opts?.forceKill) continue;
    const childPatch = { [field]: alreadyHidden ? child[field] : stamp };
    if (!alreadyHidden) await ctx.db.patch(child._id, childPatch);
    await applyHideTransition(ctx, child, childPatch, { cascade: false, cascadeVictim: true, forceKill: opts?.forceKill, close: opts?.close, cause: `cascade<-${opts?.cause ?? "hide"}`, by: opts?.by });
  }
  let standNow = standingIds.slice(0, Math.max(0, budget - now.length));
  let standRest = standingIds.slice(standNow.length);
  // Every adoption batch adopts only while the lead is still in this close.
  if (standingIds.length && !leadStillInClose((await ctx.db.get(leadId)) ?? {}, stamp)) standNow = standRest = [];
  for (const id of standNow) {
    if (txn.decided.has(String(id))) continue;
    const child = await ctx.db.get(id);
    if (!child || !standsApartFromLead(child)) continue;
    txn.spent++;
    if (stillHolds(await holdFactsOnServer(ctx, child, Date.now()))) await ctx.db.patch(child._id, { inbox_adopted_at: stamp });
  }
  const rest = childIds.slice(now.length);
  if (rest.length || standRest.length) {
    await ctx.scheduler.runAfter(0, internal.cleanup.continueCascadeHide, {
      lead_id: leadId, field, stamp, child_ids: rest, force_kill: opts?.forceKill, close: opts?.close, cause: opts?.cause, by: opts?.by,
      ...(standRest.length ? { standing_ids: standRest } : {}),
    });
  }
}

export const continueCascadeHide = internalMutation({
  args: {
    lead_id: v.id("conversations"),
    field: v.union(v.literal("inbox_dismissed_at"), v.literal("inbox_stashed_at")),
    stamp: v.number(),
    child_ids: v.array(v.string()),
    standing_ids: v.optional(v.array(v.string())),
    force_kill: v.optional(v.boolean()),
    close: v.optional(v.boolean()),
    cause: v.optional(v.string()),
    by: v.optional(stoppedByValidator),
  },
  handler: async (ctx, { lead_id, field, stamp, child_ids, standing_ids, force_kill, close, cause, by }) => {
    const lead = await ctx.db.get(lead_id);
    if (!lead || !(lead as any)[field]) return;
    if (cause) noteWriteCause(ctx, cause);
    // Adoptions belong to this close only (hideNestedChildren checks the lead).
    await hideNestedChildren(ctx, lead_id, field, stamp, child_ids, { forceKill: force_kill, close, cause, by }, standing_ids ?? []);
  },
});

export const gcEmptyConversations = internalMutation({
  args: {
    since: v.optional(v.number()),
    until: v.optional(v.number()),
    scan_limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    noteWriteCause(ctx, "cron:gcEmptyConversations");
    const now = Date.now();
    const until = Math.min(args.until ?? now - EMPTY_CONVERSATION_GRACE_MS, now - EMPTY_CONVERSATION_GRACE_MS);
    const since = args.since ?? until - EMPTY_GC_BAND_MS;
    const limit = Math.min(args.scan_limit ?? 600, 1000);

    const rows = await ctx.db
      .query("conversations")
      .withIndex("by_creation_time", (q) => q.gte("_creationTime", since).lt("_creationTime", until))
      .take(limit);

    // Per-user client_state drafts, fetched once per user seen in this batch.
    const draftsByUser = new Map<string, Record<string, unknown> | null>();
    let deleted = 0;
    let killed = 0;

    for (const c of rows) {
      if (!isGcableEmptyConversation(c)) continue;

      // Authoritative checks — the denormalized flags can lag reality.
      const hasMsg = await ctx.db
        .query("messages")
        .withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", c._id))
        .first();
      if (hasMsg) continue;
      const hasPending = await ctx.db
        .query("pending_messages")
        .withIndex("by_conversation_status", (q) => q.eq("conversation_id", c._id))
        .first();
      if (hasPending) continue;

      const managed = await ctx.db
        .query("managed_sessions")
        .withIndex("by_conversation_id", (q) => q.eq("conversation_id", c._id))
        .collect();
      // A live heartbeat means a process (terminal / pre-warmed agent) is still
      // attached. Keep protecting it WHILE the conversation is still active in the
      // inbox — but once the user has DISMISSED an empty pre-warm, that idle agent
      // is cruft, not a worker: reap it. reapEmptyConversation enqueues the
      // kill_session that tears the tmux down (deleting the managed row alone would
      // orphan it). Undismissed live empties (a fresh pre-warm, an open terminal)
      // stay protected.
      const live = managed.some((m) => m.last_heartbeat > now - LIVE_HEARTBEAT_MS);
      if (!shouldReapEmpty(c, live)) continue;

      const userKey = c.user_id.toString();
      let drafts = draftsByUser.get(userKey);
      if (drafts === undefined) {
        const cs = await ctx.db
          .query("client_state")
          .withIndex("by_user_id", (q) => q.eq("user_id", c.user_id))
          .first();
        drafts = (cs as any)?.drafts && typeof (cs as any).drafts === "object" ? ((cs as any).drafts as Record<string, unknown>) : null;
        draftsByUser.set(userKey, drafts);
      }
      if (drafts && hasLiveDraft(drafts[c._id.toString()])) continue;

      // A live agent → enqueue kill_session and defer deletion to a later pass
      // (deleting now would orphan its tmux). No live agent → delete the
      // conversation + managed rows + the creation-time git-diff blob now.
      const outcome = await reapEmptyConversation(ctx, c, managed);
      if (outcome === "deleted") deleted++; else killed++;
    }

    if (deleted > 0 || killed > 0) {
      console.log(`gcEmptyConversations: deleted ${deleted}, killed ${killed} of ${rows.length} scanned (window ${new Date(since).toISOString()} → ${new Date(until).toISOString()})`);
    }
    return {
      scanned: rows.length,
      deleted,
      killed,
      exhausted: rows.length < limit,
      last_creation_time: rows.length ? rows[rows.length - 1]._creationTime : null,
    };
  },
});

export async function deleteConversationBySessionIdCore(
  ctx: { db: any },
  args: { session_id: string; conversation_id?: string },
) {
  const matches = await ctx.db
    .query("conversations")
    .withIndex("by_session_id", (q: any) => q.eq("session_id", args.session_id))
    .collect();
  const conv = args.conversation_id
    ? matches.find((m: any) => m._id === args.conversation_id)
    : matches.length === 1
      ? matches[0]
      : null;
  if (!conv && matches.length > 1) {
    return {
      found: true,
      ambiguous: true,
      candidates: matches.map((m: any) => ({
        id: m._id,
        title: m.title,
        message_count: m.message_count,
        created_at: m._creationTime,
        updated_at: m.updated_at,
      })),
      deleted: 0,
      done: true,
    };
  }
  if (!conv) return { found: false, deleted: 0, done: true };
  const msgs = await ctx.db
    .query("messages")
    .withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv._id))
    .take(500);
  for (const m of msgs) await ctx.db.delete(m._id);
  await forgetNarrative(ctx, conv._id);
  // Drop the conversation only once its messages are drained, so a caller
  // can loop until done without orphaning rows past the per-call batch.
  const done = msgs.length < 500;
  if (done) {
    await releaseDeadParentChildrenLater(ctx as any, conv);
    await dropHeldStart(ctx, conv);
    await keepIdOffTemporaryList(ctx, conv);
    await ctx.db.delete(conv._id);
  }
  return { found: true, deleted: msgs.length, done };
}

export const deleteConversationBySessionId = internalMutation({
  args: {
    session_id: v.string(),
    // Required when more than one conversation is bound to the session_id.
    // A session with twins is exactly the doppelgänger state — .first() there
    // resolves by creation time and once deleted a LIVE original instead of
    // the stray mint (ct-36973). Refuse to guess; the caller must pick.
    conversation_id: v.optional(v.id("conversations")),
  },
  handler: async (ctx, args) => deleteConversationBySessionIdCore(ctx, args),
});

// Delete all of the caller's Cursor conversations and their messages. Staff only.
export const deleteCursorConversationsWithMessages = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    const user = await ctx.db.get(userId);
    if (!user) throw new Error("User not found");
    // A leftover bulk delete with no caller in the repo: operators only.
    if (!isStaff(user)) throw new Error("Not authorized");
    const convos = await ctx.db
      .query("conversations")
      .withIndex("by_user_id", (q) => q.eq("user_id", user._id))
      .filter((q) => q.eq(q.field("agent_type"), "cursor"))
      .take(100);
    let messagesDeleted = 0;
    for (const conv of convos) {
      const msgs = await ctx.db
        .query("messages")
        .withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", conv._id))
        .take(1000);

      for (const msg of msgs) {
        await ctx.db.delete(msg._id);
        messagesDeleted++;
      }
      await dropHeldStart(ctx, conv);
      await keepIdOffTemporaryList(ctx, conv); await forgetNarrative(ctx, conv._id);
      await ctx.db.delete(conv._id);
    }
    return { conversationsDeleted: convos.length, messagesDeleted };
  },
});
