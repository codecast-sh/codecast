// The subagent fleet (shared/contracts/subagentFleet.ts): how many workers a
// session and a machine run at once, the queue a spawn joins when either is
// full, and the merge of an isolated worker's changes into its parent's
// checkout when it finishes done.
//
// A worker's slot lives on its own row (`subagent_slot`). Three things move it:
//   spawn    spawn.createSessionFromCli files the row queued, then drains the
//            queue, which starts it at once when its limits have room
//   end      a done or blocked declaration (cast state, cast task done,
//            cast task handoff) or a kill frees the slot and drains again;
//            so does a turn that settles without one (atRest), because a
//            stopped worker waiting on its parent runs nothing
//   drain    starts every queued row the limits now admit, first in first out
// The merge rides the same end: a done worker with merge_back_on_done and a
// worktree gets a merge_back command on the machine that holds the worktree,
// which reports back here; blocked and killed workers keep their worktree, and
// the parent is told either way.
import { v } from "convex/values";
import { internalMutation, mutation, query } from "./functions";
import { internal } from "./_generated/api";
import { Id } from "./_generated/dataModel";
import { verifyApiToken } from "./apiTokens";
import { enqueueStartSession } from "./lib/startQueue";
import { enqueuePendingMessage, formatSessionMessage } from "./pendingMessages";
import { NEEDS_INPUT_IDLE_CHECK_DELAY_MS } from "./inboxFilters";
import { titleWaitingSession } from "./lib/provisionalTitle";
import {
  ACTIVE_AGENT_STATUSES,
  admit,
  drainQueue,
  machineLimitOf,
  NO_SUBAGENT_CAP,
  type MachineLimits,
  mergeBackNote,
  normalizeSubagentCaps,
  type AgentClientId,
  type AgentDefinitionSpec,
  type MergeBackStatus,
  type SlotRow,
  type SubagentCaps,
  type SubagentOutcome,
} from "@codecast/shared/contracts";
import { distinctShortRef } from "./conversationSessionLookup";

/** Everything a queued row needs to start later exactly as it would have now. */
export interface QueuedStart {
  agentType: AgentClientId;
  projectPath?: string;
  sessionId: string;
  isolated?: boolean;
  worktreeName?: string;
  model?: string;
  effort?: string;
  ccAccount?: string;
  ccAccountRequired?: boolean;
  targetDeviceId?: string | null;
  definition?: AgentDefinitionSpec;
  // Needs no checkout: started without a folder, it runs in the machine's home, a remote one included (a priority session).
  homeOk?: boolean;
  callerUserId?: string;
  prompt?: string;
  // Who the brief is from, when that is not the caller: the person whose send
  // started the spawning session's turn (actingPersonOf).
  briefFromUserId?: string;
  createdAt: number;
  // A queued fleet row's start may wait in the work queue when its caller's
  // would have (spawnSessionCore's `queueable`: a `cast spawn --subagent`
  // worker). A Ship or a line-chat reply starts as soon as its slot frees.
  queueable?: boolean;
}

/** Start a spawned row: the start_session command and its seeded first turn. */
export async function startSpawnedSession(ctx: any, runnerUserId: Id<"users">, conversationId: Id<"conversations">, start: QueuedStart, opts: { queueable?: boolean; targetIsDefault?: boolean } = {}): Promise<void> {
  await enqueueStartSession(ctx, runnerUserId, {
    queueable: opts.queueable,
    targetIsDefault: opts.targetIsDefault,
    conversationId,
    agentType: start.agentType,
    projectPath: start.projectPath,
    sessionId: start.sessionId,
    isolated: start.isolated,
    worktreeName: start.worktreeName,
    model: start.model,
    effort: start.effort,
    ccAccount: start.ccAccount,
    ccAccountRequired: start.ccAccountRequired,
    homeOk: start.homeOk,
    createdAt: start.createdAt,
    targetDeviceId: start.targetDeviceId ?? null,
    definition: start.definition,
    callerUserId: (start.callerUserId as Id<"users"> | undefined) ?? null,
  });
  // Seed the first turn as a plain user message (raw, not wrapped as a
  // session-message) over the pending-message rail the UI uses for a new
  // session's first message: delivered once the daemon spawns and the agent
  // is ready. Never before the start: a pending message on a row nobody runs
  // yet would bring the session up and walk past the queue.
  const prompt = (start.prompt ?? "").trim();
  if (prompt) {
    const conversation = await ctx.db.get(conversationId);
    const author = (start.briefFromUserId ?? start.callerUserId ?? runnerUserId) as Id<"users">;
    await enqueuePendingMessage(ctx, conversation, author, { content: prompt });
  }
}

const SLOT_SCAN = 500;

function slotRowOf(doc: any): SlotRow {
  return {
    id: String(doc._id),
    parent: doc.parent_conversation_id ? String(doc.parent_conversation_id) : null,
    device: doc.subagent_slot_device ?? null,
    slot: doc.subagent_slot,
    at: doc.subagent_slot_at ?? doc._creationTime ?? 0,
    caps: normalizeSubagentCaps(doc.subagent_caps),
  };
}

/** Each of the user's machines that reports its own `subagents.per_machine` (device settings, on every heartbeat). */
export async function machineLimitsOf(ctx: { db: any }, userId: Id<"users">): Promise<MachineLimits> {
  const devices = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  const out: Record<string, number> = {};
  for (const d of devices) {
    const n = d.settings?.subagents_per_machine;
    if (typeof n === "number" && Number.isInteger(n) && n >= 0) out[d.device_id] = n;
  }
  return out;
}

/** One user's running and queued workers. */
export async function fleetRowsOf(ctx: { db: any }, userId: Id<"users">): Promise<any[]> {
  const read = (slot: "running" | "queued") =>
    ctx.db.query("conversations")
      .withIndex("by_user_subagent_slot", (q: any) => q.eq("user_id", userId).eq("subagent_slot", slot))
      .take(SLOT_SCAN);
  return [...(await read("running")), ...(await read("queued"))];
}

/**
 * The caller's running and queued workers, for `cast queue`: queued ones in
 * the order the drain will start them, each with the caps it was queued under.
 */
export const queueStatus = query({
  args: { api_token: v.string() },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) throw new Error("Authentication required");
    const docs = await fleetRowsOf(ctx, auth.userId);
    const machines = await machineLimitsOf(ctx, auth.userId);
    const rows = docs.map(slotRowOf);
    const running = rows.filter((r) => r.slot === "running");
    return rows
      .map((row, i) => {
        // What holds a waiting row now: the limit and how many run against it.
        const verdict = row.slot === "queued" ? admit(row, running, machines) : null;
        return {
          ...row,
          machine_limit: machineLimitOf(row, machines),
          held: verdict && !verdict.start ? { full: verdict.full, limit: verdict.limit, running: verdict.running } : null,
          title: typeof docs[i].title === "string" ? docs[i].title : null,
        };
      })
      .sort((a, b) => (a.slot === b.slot ? a.at - b.at : a.slot === "running" ? -1 : 1));
  },
});

/**
 * Whether a running worker's turn has settled for good: its session left the
 * active statuses one idle grace ago, after it took the slot, and it is not
 * parked on a wake of its own (dormant, waiting). A worker that stops without
 * declaring done or blocked costs the machine nothing while it waits, so it
 * gives its slot back; one that wakes again later runs without re-queueing.
 */
/** How long a started worker may take to register its session. */
const WORKER_START_WINDOW_MS = 15 * 60_000;

async function atRest(ctx: any, doc: any, now: number): Promise<boolean> {
  // Still in the work queue (workQueue.ts): it has not started, so its start
  // window has not begun either.
  if (doc.start_queue_key !== undefined) return false;
  const session = await ctx.db
    .query("managed_sessions")
    .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", doc._id))
    .first();
  // No session row once the start window has passed: the daemon reaped it
  // after its heartbeats stopped, so no agent is running there.
  if (!session) return now - (doc.subagent_slot_at ?? 0) >= WORKER_START_WINDOW_MS;
  const status = session.agent_status;
  if (!status || ACTIVE_AGENT_STATUSES.has(status) || status === "dormant" || status === "waiting") return false;
  const since = session.agent_status_updated_at ?? 0;
  return since > (doc.subagent_slot_at ?? 0) && now - since >= NEEDS_INPUT_IDLE_CHECK_DELAY_MS;
}

/** Start every queued worker the limits now admit. Returns the started ids. */
export async function drainFleet(ctx: any, userId: Id<"users">): Promise<string[]> {
  const now = Date.now();
  const docs: any[] = [];
  for (const doc of await fleetRowsOf(ctx, userId)) {
    if (doc.subagent_slot === "running" && (await atRest(ctx, doc, now))) {
      await ctx.db.patch(doc._id, { subagent_slot: undefined });
      continue;
    }
    docs.push(doc);
  }
  const byId = new Map(docs.map((d) => [String(d._id), d]));
  const started = drainQueue(docs.map(slotRowOf), await machineLimitsOf(ctx, userId));
  for (const id of started) {
    const doc = byId.get(id)!;
    const start = doc.subagent_queued_start as QueuedStart | undefined;
    await ctx.db.patch(doc._id, { subagent_slot: "running", subagent_slot_at: Date.now(), subagent_queued_start: undefined });
    // A row queued before this code knew how to start it has nothing to run;
    // it still takes the slot it was given, and its owner sees it idle.
    if (start) await startSpawnedSession(ctx, doc.user_id, doc._id, start, { queueable: !!start.queueable });
  }
  return started;
}

/** A machine reported a new limit: judge the user's queue again. */
export const drainAfterLimitChange = internalMutation({
  args: { user_id: v.id("users") },
  handler: async (ctx, { user_id }) => ({ started: await drainFleet(ctx, user_id) }),
});

/**
 * Rows filed before a cross-machine spawn dropped the spawner's machine limit
 * carry it still. A row's machine limit is its own only when it counts against
 * the machine its parent runs on; elsewhere it is cleared, and each user's
 * queue is drained. Idempotent. Run after deploy.sh:
 *   packages/convex/run.sh subagentFleet:rejudgeForeignLimits            (dry run)
 *   packages/convex/run.sh subagentFleet:rejudgeForeignLimits '{"dryRun":false,"auto":true}'
 */
export const rejudgeForeignLimits = internalMutation({
  args: { dryRun: v.optional(v.boolean()), cursor: v.optional(v.string()), numItems: v.optional(v.number()), auto: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const dryRun = args.dryRun ?? true;
    const numItems = args.numItems ?? 100;
    const page = await ctx.db.query("users").paginate({ cursor: args.cursor ?? null, numItems });
    const counts = { cleared: 0, started: 0 };
    for (const user of page.page) {
      const docs = await fleetRowsOf(ctx, user._id);
      let cleared = 0;
      for (const doc of docs) {
        const caps = normalizeSubagentCaps(doc.subagent_caps);
        if (caps.per_machine === NO_SUBAGENT_CAP || !doc.subagent_slot_device) continue;
        const parent = doc.parent_conversation_id ? await ctx.db.get(doc.parent_conversation_id as Id<"conversations">) : null;
        if (!parent?.owner_device_id || parent.owner_device_id === doc.subagent_slot_device) continue;
        cleared++;
        if (!dryRun) await ctx.db.patch(doc._id, { subagent_caps: { ...caps, per_machine: NO_SUBAGENT_CAP } });
      }
      counts.cleared += cleared;
      if (!dryRun && docs.some((d) => d.subagent_slot === "queued")) counts.started += (await drainFleet(ctx, user._id)).length;
    }
    if (args.auto && !page.isDone) {
      await ctx.scheduler.runAfter(0, internal.subagentFleet.rejudgeForeignLimits, { dryRun, cursor: page.continueCursor, numItems, auto: true });
    }
    return { dryRun, ...counts, scanned: page.page.length, done: page.isDone, cursor: page.continueCursor };
  },
});

/**
 * File a new worker in the fleet and start it if its limits allow, else leave
 * it queued. The start runs here or later from drainFleet, never both.
 */
export async function admitSubagent(
  ctx: any,
  conversationId: Id<"conversations">,
  runnerUserId: Id<"users">,
  opts: { device: string | null; caps: SubagentCaps; start: QueuedStart },
): Promise<{ queued: boolean }> {
  await ctx.db.patch(conversationId, {
    subagent_slot: "queued",
    subagent_slot_at: Date.now(),
    subagent_caps: opts.caps,
    ...(opts.device ? { subagent_slot_device: opts.device } : {}),
    subagent_queued_start: opts.start,
  });
  const started = await drainFleet(ctx, runnerUserId);
  const queued = !started.includes(String(conversationId));
  if (queued) await titleWaitingSession(ctx, await ctx.db.get(conversationId));
  return { queued };
}

/**
 * A worker ended: free its slot, start what the queue now admits, and settle
 * its worktree. Idempotent: a second declaration of the same end finds no
 * slot and no pending merge, and does nothing.
 */
export async function subagentEnded(ctx: any, conv: any, outcome: SubagentOutcome): Promise<void> {
  const fresh = await releaseSubagentSlot(ctx, conv);
  if (fresh) await settleWorktree(ctx, fresh, outcome);
}

/** A worker's process stopped without the worker ending (a Close): free its
 *  slot and start what the queue now admits, settling nothing. Returns the
 *  fresh row, or null when it is not a worker. */
export async function releaseSubagentSlot(ctx: any, conv: any): Promise<any | null> {
  if (!conv?.parent_conversation_id) return null;
  const fresh = await ctx.db.get(conv._id);
  if (!fresh) return null;
  if (fresh.subagent_slot) {
    await ctx.db.patch(fresh._id, { subagent_slot: undefined, subagent_queued_start: undefined });
    await drainFleet(ctx, fresh.user_id);
  }
  return fresh;
}

/** A row's fleet facts as the inbox carries them: its slot, what it counts
 *  against (the web derives its place in the queue from these), and what
 *  became of its worktree's changes. */
export function fleetRowFields(conv: any) {
  return {
    subagent_slot: conv.subagent_slot ?? null,
    subagent_slot_at: conv.subagent_slot_at ?? null,
    subagent_slot_device: conv.subagent_slot_device ?? null,
    subagent_caps: conv.subagent_caps ?? null,
    merge_back: conv.merge_back ?? null,
  };
}

/** The thread-state and task statuses that end a worker's turn at its slot. */
export function outcomeOfDeclaration(status: string | null | undefined): SubagentOutcome | null {
  if (status === "done") return "done";
  if (status === "blocked" || status === "needs_context") return "blocked";
  return null;
}

async function settleWorktree(ctx: any, worker: any, outcome: SubagentOutcome): Promise<void> {
  if (!worker.merge_back_on_done || !worker.worktree_path) return;
  // A merge already running or finished for this worktree stays as it is.
  if (worker.merge_back?.state === "pending" || worker.merge_back?.state === "merged") return;
  const parent = await ctx.db.get(worker.parent_conversation_id);
  if (outcome !== "done") {
    await recordMergeBack(ctx, worker, parent, { state: "kept", at: Date.now() }, outcome);
    return;
  }
  const target = parent?.git_root || parent?.project_path;
  const sameMachine = !!parent && !!worker.owner_device_id && parent.owner_device_id === worker.owner_device_id;
  if (!target || !sameMachine) {
    const reason = !target ? "the parent session has no checkout" : "the worktree is on another machine than the parent";
    await recordMergeBack(ctx, worker, parent, { state: "failed", at: Date.now(), reason }, outcome);
    return;
  }
  await ctx.db.patch(worker._id, { merge_back: { state: "pending", at: Date.now() } });
  await ctx.db.insert("daemon_commands", {
    user_id: worker.user_id,
    command: "merge_back",
    args: JSON.stringify({ conversation_id: worker._id, worktree_path: worker.worktree_path, target_path: target }),
    created_at: Date.now(),
    target_device_id: worker.owner_device_id,
  });
}

async function recordMergeBack(ctx: any, worker: any, parent: any, status: MergeBackStatus, outcome: SubagentOutcome): Promise<void> {
  await ctx.db.patch(worker._id, { merge_back: status });
  const note = mergeBackNote({ short_id: worker.short_id ?? String(worker._id).slice(0, 7), worktree_path: worker.worktree_path }, status, outcome);
  // A parent that is gone or killed is not woken to read about its workers:
  // the message would bring back a session someone retired.
  if (!note || !parent || parent.inbox_killed_at || parent.status === "completed") return;
  await enqueuePendingMessage(ctx, parent, parent.user_id, {
    content: formatSessionMessage(await distinctShortRef(ctx, worker), note),
    from_conversation_id: worker._id,
  });
}

// The machine that ran a merge_back command reports what it did.
export async function applyMergeBackReport(
  ctx: any,
  userId: Id<"users">,
  args: { conversation_id: Id<"conversations">; state: "merged" | "empty" | "conflict" | "failed"; files?: string[]; reason?: string },
): Promise<void> {
  const worker = await ctx.db.get(args.conversation_id);
  if (!worker || String(worker.user_id) !== String(userId)) throw new Error("Conversation not found");
  const parent = worker.parent_conversation_id ? await ctx.db.get(worker.parent_conversation_id) : null;
  const status: MergeBackStatus = {
    state: args.state,
    at: Date.now(),
    ...(args.files?.length ? { files: args.files.slice(0, 200) } : {}),
    ...(args.reason ? { reason: args.reason.slice(0, 500) } : {}),
  };
  await recordMergeBack(ctx, worker, parent, status, "done");
}

export const reportMergeBack = mutation({
  args: {
    api_token: v.string(),
    conversation_id: v.id("conversations"),
    state: v.union(v.literal("merged"), v.literal("empty"), v.literal("conflict"), v.literal("failed")),
    files: v.optional(v.array(v.string())),
    reason: v.optional(v.string()),
  },
  handler: async (ctx, { api_token, ...args }) => {
    const auth = await verifyApiToken(ctx, api_token);
    if (!auth) throw new Error("Unauthorized");
    await applyMergeBackReport(ctx, auth.userId, args);
    return { ok: true };
  },
});
