// The subagent fleet (shared/contracts/subagentFleet.ts): how many workers a
// session and a machine run at once, the queue a spawn joins when either is
// full, and the merge of an isolated worker's changes into its parent's
// checkout when it finishes done.
//
// A running worker's slot is a subagent_slots row; a queued one is "queued" on
// the worker's conversation (`subagent_slot`). Three things move it:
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
import { keepRefusedWords, recordsRefusalOn, refuseNewWorkOn, RecordsRefusal } from "./lib/recordsMachine";
import { v } from "convex/values";
import { internalMutation, mutation, query } from "./functions";
import { internal } from "./_generated/api";
import { Id } from "./_generated/dataModel";
import { verifyApiToken } from "./apiTokens";
import { enqueueStartSession } from "./lib/startQueue";
import { enqueuePendingMessage, formatSessionMessage } from "./pendingMessages";
import { seatHearingOf, sentToEarlierSeat, stepDownOf } from "./lib/roleSeats";
import { NEEDS_INPUT_IDLE_CHECK_DELAY_MS } from "./inboxFilters";
import { titleWaitingSession } from "./lib/provisionalTitle";
import { runningSlotOf } from "./lib/fleetSlots";
import { refusedStartPending } from "./lib/workerSettleTrigger";
import { liveRunOfSession } from "./lib/parkedWake";
export { fleetSlotOf, runningSlotOf } from "./lib/fleetSlots";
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
  // Nobody named targetDeviceId (StartQueueOpts.targetUnnamed).
  targetUnnamed?: boolean;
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
  // The machine a live run this worker is a station of ran on when it was filed: found by the server (spawn.ts
  // liveRunMachineOf), never taken from a caller. Read through stationMachineOf, which asks whether the run still goes on.
  stationOfRunOn?: string;
}

/** Start a spawned row: the start_session command and its seeded first turn. */
export async function startSpawnedSession(ctx: any, runnerUserId: Id<"users">, conversationId: Id<"conversations">, start: QueuedStart, opts: { queueable?: boolean; targetIsDefault?: boolean; stationOfRunOn?: string; refusalAsSessionError?: boolean } = {}): Promise<string | null> {
  const refused: { text?: string } = {};
  await enqueueStartSession(ctx, runnerUserId, {
    queueable: opts.queueable,
    targetIsDefault: opts.targetIsDefault,
    ...(opts.stationOfRunOn ? { stationOfRunOn: opts.stationOfRunOn } : {}),
    ...(opts.refusalAsSessionError ? { onRefusal: (r: string) => { refused.text = r; } } : {}),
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
    targetUnnamed: start.targetUnnamed,
    definition: start.definition,
    callerUserId: (start.callerUserId as Id<"users"> | undefined) ?? null,
  });
  // Seed the first turn as a plain user message (raw, not wrapped as a
  // session-message) over the pending-message rail the UI uses for a new
  // session's first message: delivered once the daemon spawns and the agent
  // is ready. Never before the start: a pending message on a row nobody runs
  // yet would bring the session up and walk past the queue.
  const prompt = (start.prompt ?? "").trim();
  // Refused on a machine reserved for its records: nothing starts, and a waiting first message would be any machine's
  // to claim. Its words stay on the row, in the refusal.
  if (refused.text) {
    await keepRefusedWords(ctx, conversationId, { author: (start.briefFromUserId ?? start.callerUserId ?? runnerUserId) as Id<"users">, content: prompt });
    return refused.text;
  }
  if (prompt) {
    const conversation = await ctx.db.get(conversationId);
    const author = (start.briefFromUserId ?? start.callerUserId ?? runnerUserId) as Id<"users">;
    await enqueuePendingMessage(ctx, conversation, author, { content: prompt });
  }
  return null;
}

const SLOT_SCAN = 500;

/** A queued worker as the drain reads it: the fields of its conversation row. */
function queuedSlotRow(doc: any): SlotRow {
  return {
    id: String(doc._id),
    parent: doc.parent_conversation_id ? String(doc.parent_conversation_id) : null,
    device: doc.subagent_slot_device ?? null,
    slot: "queued",
    at: doc.subagent_slot_at ?? doc._creationTime ?? 0,
    caps: normalizeSubagentCaps(doc.subagent_caps),
  };
}

/**
 * A worker holding a slot. `slotId` is its subagent_slots row; a worker that
 * took its slot before that table existed has none and keeps "running" on its
 * conversation row instead.
 */
interface RunningSlot {
  row: SlotRow;
  conversationId: Id<"conversations">;
  slotId: Id<"subagent_slots"> | null;
}

/**
 * Each of the user's machines that reports its own `subagents.per_machine` (device settings, on every heartbeat).
 * With `deviceIds`, only those machines: every device row read is one a heartbeat rewrites, and a spawn that reads
 * it may lose its commit to that heartbeat.
 */
export async function machineLimitsOf(ctx: { db: any }, userId: Id<"users">, deviceIds?: Iterable<string>): Promise<MachineLimits> {
  const devices = deviceIds
    ? await Promise.all([...new Set(deviceIds)].map((id) => ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", id)).first()))
    : await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  const out: Record<string, number> = {};
  for (const d of devices) {
    const n = d?.settings?.subagents_per_machine;
    if (typeof n === "number" && Number.isInteger(n) && n >= 0) out[d.device_id] = n;
  }
  return out;
}

function queuedDocsOf(ctx: { db: any }, userId: Id<"users">): Promise<any[]> {
  return ctx.db.query("conversations")
    .withIndex("by_user_subagent_slot", (q: any) => q.eq("user_id", userId).eq("subagent_slot", "queued"))
    .take(SLOT_SCAN);
}

/** Workers that took their slot before subagent_slots existed: "running" on their conversation row. */
function legacyRunningDocsOf(ctx: { db: any }, userId: Id<"users">): Promise<any[]> {
  return ctx.db.query("conversations")
    .withIndex("by_user_subagent_slot", (q: any) => q.eq("user_id", userId).eq("subagent_slot", "running"))
    .take(SLOT_SCAN);
}

/**
 * One user's running workers. Read from subagent_slots, never from the
 * workers' conversation rows: those change with every transcript sync, so a
 * spawn that read them lost its commit to every running worker's next message.
 */
async function runningSlotsOf(ctx: { db: any }, userId: Id<"users">): Promise<RunningSlot[]> {
  const slots = await ctx.db.query("subagent_slots").withIndex("by_user", (q: any) => q.eq("user_id", userId)).take(SLOT_SCAN);
  const legacy = await legacyRunningDocsOf(ctx, userId);
  return [
    ...slots.map((s: any) => ({
      conversationId: s.conversation_id,
      slotId: s._id,
      row: {
        id: String(s.conversation_id),
        parent: s.parent_conversation_id ? String(s.parent_conversation_id) : null,
        device: s.device ?? null,
        slot: "running" as const,
        at: s.at,
        caps: normalizeSubagentCaps(s.caps),
      },
    })),
    ...legacy.map((doc: any) => ({ conversationId: doc._id, slotId: null, row: { ...queuedSlotRow(doc), slot: "running" as const } })),
  ];
}

/** Give a running worker's slot back. */
async function freeSlot(ctx: { db: any }, slot: Pick<RunningSlot, "slotId" | "conversationId">): Promise<void> {
  if (slot.slotId) await ctx.db.delete(slot.slotId);
  else await ctx.db.patch(slot.conversationId, { subagent_slot: undefined });
}

/** One user's running and queued workers. */
export async function fleetRowsOf(ctx: { db: any }, userId: Id<"users">): Promise<SlotRow[]> {
  return [...(await runningSlotsOf(ctx, userId)).map((s) => s.row), ...(await queuedDocsOf(ctx, userId)).map(queuedSlotRow)];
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
    const rows = await fleetRowsOf(ctx, auth.userId);
    const machines = await machineLimitsOf(ctx, auth.userId);
    const running = rows.filter((r) => r.slot === "running");
    const titled = await Promise.all(rows.map(async (row) => {
      // What holds a waiting row now: the limit and how many run against it.
      const verdict = row.slot === "queued" ? admit(row, running, machines) : null;
      const doc: any = await ctx.db.get(row.id as Id<"conversations">);
      return {
        ...row,
        machine_limit: machineLimitOf(row, machines),
        held: verdict && !verdict.start ? { full: verdict.full, limit: verdict.limit, running: verdict.running } : null,
        title: typeof doc?.title === "string" ? doc.title : null,
      };
    }));
    return titled.sort((a, b) => (a.slot === b.slot ? a.at - b.at : a.slot === "running" ? -1 : 1));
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

async function atRest(ctx: any, slot: RunningSlot, now: number): Promise<boolean> {
  const session = await ctx.db
    .query("managed_sessions")
    .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", slot.conversationId))
    .first();
  if (session) {
    const status = session.agent_status;
    if (!status || ACTIVE_AGENT_STATUSES.has(status) || status === "dormant" || status === "waiting") return false;
    const since = session.agent_status_updated_at ?? 0;
    return since > slot.row.at && now - since >= NEEDS_INPUT_IDLE_CHECK_DELAY_MS;
  }
  // Still in the work queue (workQueue.ts): it has not started, so its start
  // window has not begun either.
  const conv = await ctx.db.get(slot.conversationId);
  if (conv?.start_queue_key !== undefined) return false;
  // Refused by its machine, which may run the start again by itself and asks no
  // one for a slot then: given away, this one would leave two workers running.
  if (conv && refusedStartPending(conv)) return false;
  // No session row once the start window has passed: the daemon reaped it
  // after its heartbeats stopped, so no agent is running there.
  return now - slot.row.at >= WORKER_START_WINDOW_MS;
}

/** The machine a waiting station may start on though it is reserved for its records: its run's, while that run goes on. */
async function stationMachineOf(ctx: { db: any }, doc: any): Promise<string | undefined> {
  const machine = (doc.subagent_queued_start as QueuedStart | undefined)?.stationOfRunOn;
  return machine && await liveRunOfSession(ctx, doc.parent_conversation_id) ? machine : undefined;
}

/**
 * Start every queued worker the limits now admit. Returns the started ids.
 *
 * `reap: "always"` (a worker ended or settled, a limit changed) first gives
 * back the slots of running workers whose turn is over. `"when_blocked"` (a
 * spawn) reads the running workers only when a queued one has a limit, and
 * their sessions only when a queued one cannot start: every session row it
 * reads is one a running worker's heartbeat rewrites, and so a commit the
 * spawn may lose.
 */
export async function drainFleet(ctx: any, userId: Id<"users">, opts: { reap?: "always" | "when_blocked"; again?: boolean } = {}): Promise<string[]> {
  const reap = opts.reap ?? "always";
  const now = Date.now();
  const queuedDocs = await queuedDocsOf(ctx, userId);
  const queued = queuedDocs.map(queuedSlotRow);
  if (reap === "when_blocked" && queued.length === 0) return [];
  const machines = await machineLimitsOf(ctx, userId, queued.flatMap((r) => (r.device ? [r.device] : [])));
  const limited = queued.some((r) => r.caps.per_session > NO_SUBAGENT_CAP || machineLimitOf(r, machines) > NO_SUBAGENT_CAP);
  let running: RunningSlot[] = reap === "always" || limited ? await runningSlotsOf(ctx, userId) : [];
  const reapAtRest = async () => {
    const kept: RunningSlot[] = [];
    for (const slot of running) {
      if (await atRest(ctx, slot, now)) await freeSlot(ctx, slot);
      else kept.push(slot);
    }
    running = kept;
  };
  if (reap === "always") await reapAtRest();
  let started = drainQueue([...running.map((s) => s.row), ...queued], machines);
  if (reap === "when_blocked" && started.length < queued.length) {
    await reapAtRest();
    started = drainQueue([...running.map((s) => s.row), ...queued], machines);
  }
  const byId = new Map(queuedDocs.map((d) => [String(d._id), d]));
  const refusedIds = new Set<string>();
  for (const id of started) {
    const doc = byId.get(id)!;
    const start = doc.subagent_queued_start as QueuedStart | undefined;
    const slotId = await ctx.db.insert("subagent_slots", {
      user_id: doc.user_id,
      conversation_id: doc._id,
      ...(doc.parent_conversation_id ? { parent_conversation_id: doc.parent_conversation_id } : {}),
      ...(doc.subagent_slot_device ? { device: doc.subagent_slot_device } : {}),
      caps: normalizeSubagentCaps(doc.subagent_caps),
      at: Date.now(),
    });
    await ctx.db.patch(doc._id, { subagent_slot: undefined, subagent_queued_start: undefined });
    // A row queued before this code knew how to start it has nothing to run;
    // it still takes the slot it was given, and its owner sees it idle.
    // Started while another session's slot is settled: a refusal costs only this row, and its slot goes back at once.
    if (start && await startSpawnedSession(ctx, doc.user_id, doc._id, start, { queueable: !!start.queueable, stationOfRunOn: await stationMachineOf(ctx, doc), refusalAsSessionError: true })) {
      await freeSlot(ctx, { slotId, conversationId: doc._id });
      refusedIds.add(id);
    }
  }
  if (!refusedIds.size) return started;
  // One refusal turns away every worker waiting for any machine reserved for its records, so a long queue costs one
  // sweep, not a pass per worker, and the one more pass below gives their slots to the workers behind them with none
  // left to refuse. Judged as its start would be (enqueueStartSession): only by the machine it names, since a start
  // that names none is never routed to a reserved one, and not when it already lives there or is a station of a run
  // going on there.
  const refusals = new Map<string, string | null>();
  for (const doc of await queuedDocsOf(ctx, userId)) {
    const start = doc.subagent_queued_start as QueuedStart | undefined;
    const device = start?.targetDeviceId;
    if (!device || device === doc.owner_device_id) continue;
    if (!refusals.has(device)) refusals.set(device, await recordsRefusalOn(ctx, userId, device));
    const refusal = refusals.get(device);
    if (!refusal || device === await stationMachineOf(ctx, doc)) continue;
    await ctx.db.patch(doc._id, { subagent_slot: undefined, subagent_queued_start: undefined, session_error: refusal, updated_at: Date.now() });
    await keepRefusedWords(ctx, doc._id, start.prompt ? { author: (start.briefFromUserId ?? start.callerUserId ?? doc.user_id) as Id<"users">, content: start.prompt } : undefined);
  }
  // Refused workers never started: only the ones that did are returned.
  const ran = started.filter((id) => !refusedIds.has(id));
  return opts.again ? ran : [...ran, ...(await drainFleet(ctx, userId, { reap: "when_blocked", again: true }))];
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
      // Rows filed before the fix are queued, or legacy "running" on their conversation row.
      const docs = [...(await legacyRunningDocsOf(ctx, user._id)), ...(await queuedDocsOf(ctx, user._id))];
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
  // Admission is the caller's request, even when a full fleet would delay the drain.
  // Refuse a known closed destination now; later drains keep failures on their own rows.
  const doc = await ctx.db.get(conversationId);
  const target = opts.start.targetDeviceId;
  const station = target && target === opts.start.stationOfRunOn && await liveRunOfSession(ctx, doc?.parent_conversation_id);
  if (target && target !== doc?.owner_device_id && !station) await refuseNewWorkOn(ctx, runnerUserId, target);
  await ctx.db.patch(conversationId, {
    subagent_slot: "queued",
    subagent_slot_at: Date.now(),
    subagent_caps: opts.caps,
    ...(opts.device ? { subagent_slot_device: opts.device } : {}),
    subagent_queued_start: opts.start,
  });
  const started = await drainFleet(ctx, runnerUserId, { reap: "when_blocked" });
  // Refused on a machine reserved for its records, it is neither started nor waiting.
  const row = await ctx.db.get(conversationId);
  const queued = !started.includes(String(conversationId)) && row?.subagent_slot === "queued";
  if (!queued && !started.includes(String(conversationId)) && row?.session_error) throw new RecordsRefusal(row.session_error);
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
  const slot = await runningSlotOf(ctx, fresh._id);
  if (slot) await ctx.db.delete(slot._id);
  if (fresh.subagent_slot || slot) {
    if (fresh.subagent_slot) await ctx.db.patch(fresh._id, { subagent_slot: undefined, subagent_queued_start: undefined });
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
  // One that was a role's seat and stepped down has the current seat read it.
  const successor = note && parent ? await seatHearingOf(ctx, parent, worker, await stepDownOf(ctx, parent)) : null;
  const reader = successor ?? parent;
  if (!note || !reader || reader.inbox_killed_at || reader.status === "completed") return;
  await enqueuePendingMessage(ctx, reader, parent.user_id, {
    content: formatSessionMessage(await distinctShortRef(ctx, worker), successor ? `${note}\n\n${sentToEarlierSeat(await distinctShortRef(ctx, parent))}` : note),
    from_conversation_id: worker._id,
    moved_from_conversation_id: successor ? parent._id : undefined,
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
