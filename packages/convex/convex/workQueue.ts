// The work queue (shared/contracts/workQueue.ts holds the pure rules). With
// the `work_queue` feature on, a brand-new session (a composer create, a
// `cast spawn`, a task spawn: the callers that pass `queueable` to
// devices.enqueueStartSession) starts only when one of its runner's machines
// has room for it, else it waits here, ordered by its priority's rank, then by
// arrival. Rows are conversations with `start_queue_key` set:
//
//   join   enqueueStartSession files the row and drains, which starts it at
//          once when a machine has room
//   drain  top of the queue first, each row on the machine with room that
//          has the most free memory; a row with none is skipped. Runs when a
//          session queues and when a machine's resource report is accepted
//   leave  a start clears the row; a kill or close clears it and it never
//          starts
//
// While a row waits, its pending messages are held (pendingMessages
// canDeliverPendingMessage), since a delivery would bring the session up.
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { mutation, query } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { enqueueStartSession } from "./devices";
import { DEVICE_ONLINE_MS } from "./deviceRouting";
import { listResourceSnapshots } from "./machineResources";
import { getAuthenticatedUserId } from "./pendingMessages";
import { workspaceHasFeature } from "./lib/teamFeatureGuard";
import { rankPriorityId, startRank } from "./lib/startQueueRank";
import { positionOf, rankMemo, type RankMemo } from "./lib/priorityGroup";
import { canAccessConversation } from "./lib/access";
import { readerFor, type Reader } from "./lib/priorityAccess";
import {
  deviceDisplayName,
  isClosedSession,
  movedKey,
  placeStart,
  QUEUED_RESUME_REFUSAL,
  queueKey,
  respacedKeys,
  roomOf,
  startNowDevice,
  waitReason,
  type QueueDevice,
  type QueueSample,
  type QueueStart,
  type QueueWait,
  type Room,
} from "@codecast/shared/contracts";

type Ctx = { db: any };
type StartOpts = Parameters<typeof enqueueStartSession>[2];

/** enqueueStartSession's opts that concern the work queue. */
export type StartQueueOpts = {
  // A brand-new session's first start (dispatch.createSession, `cast spawn`
  // through startSpawnedSession, tasks.spawnSessionForTask): with the
  // work_queue feature on it waits in the work queue until a machine has
  // room. Restarts, moves, handoffs and the queue's own starts never pass it.
  queueable?: boolean;
  // targetDeviceId is the person's saved default (`cast spawn` with no
  // --device), not a choice: the queued row is pinned to no machine, and the
  // default is its route only when no machine is eligible (the too-small route).
  targetIsDefault?: boolean;
  // The work queue's own start of a queued row (its drain, Start now).
  // Every other start for a row still in the queue updates what it will
  // start with instead (updateQueuedStart).
  fromStartQueue?: boolean;
};
type Machine = { device: QueueDevice; sample: QueueSample | null; row: Doc<"devices">; report: Doc<"machine_resources">["snapshot"] | null };

/** The most queued rows one drain or list reads. */
const QUEUE_READ = 200;

function queuedRows(ctx: Ctx, userId: Id<"users">): Promise<Doc<"conversations">[]> {
  return ctx.db
    .query("conversations")
    .withIndex("by_user_start_queue", (q: any) => q.eq("user_id", userId).gte("start_queue_key", 0))
    .take(QUEUE_READ);
}

/** The user's machines as the room rule reads them, each with its latest resource sample. */
async function machinesOf(ctx: Ctx, userId: Id<"users">, now: number): Promise<Machine[]> {
  const devices: Doc<"devices">[] = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  const reports = new Map((await listResourceSnapshots(ctx as any, userId)).map((r) => [r.device_id, r.snapshot]));
  return devices.map((d) => ({
    row: d,
    report: reports.get(d.device_id) ?? null,
    sample: reports.get(d.device_id)?.sample ?? null,
    device: {
      device_id: d.device_id,
      online: now - d.last_seen < DEVICE_ONLINE_MS,
      is_remote: d.is_remote,
      reserved_for: d.reserved_for,
      local_project_roots: d.local_project_roots,
      queue_started_at: d.queue_started_at,
    },
  }));
}

function queueStartOf(conv: Doc<"conversations">): QueueStart {
  const start = conv.start_queue?.start ?? {};
  const paths = [start.gitRoot ?? conv.git_root, start.projectPath ?? conv.project_path].filter((p): p is string => !!p);
  return { paths, pinned: conv.start_queue?.device ?? null };
}

/** A killed, closed or completed session never starts from the queue. */
function leftForGood(conv: Doc<"conversations">): boolean {
  return !!conv.inbox_killed_at || conv.status === "completed" || isClosedSession(conv);
}

/** Take a row out of the queue (a start, a kill, a close). */
export async function leaveStartQueue(ctx: Ctx, conv: { _id: Id<"conversations">; start_queue_key?: number } | null | undefined): Promise<void> {
  if (conv?.start_queue_key === undefined) return;
  await ctx.db.patch(conv._id, { start_queue_key: undefined, start_queue: undefined });
}

/**
 * Start one queued row on `device` (null: its normal route, or its pin).
 * The machine is stamped, so its next queued start waits
 * QUEUE_START_SPACING_MS. A start that refuses (the row's runtime moved to
 * another protocol, say) leaves the queue with the refusal as its error, so
 * one bad row never wedges the drain.
 */
async function startQueued(ctx: Ctx, conv: Doc<"conversations">, device: string | null, machines: Machine[], now: number): Promise<Id<"daemon_commands"> | null> {
  const start = conv.start_queue!.start as StartOpts;
  await leaveStartQueue(ctx, conv);
  // A fleet worker's start window begins now, not when it took its slot and
  // queued here (subagentFleet atRest).
  if (conv.subagent_slot === "running") await ctx.db.patch(conv._id, { subagent_slot_at: now });
  let commandId: Id<"daemon_commands"> | null = null;
  try {
    commandId = await enqueueStartSession(ctx, conv.user_id, {
      ...start,
      conversationId: conv._id,
      createdAt: now,
      targetDeviceId: device ?? start.targetDeviceId ?? null,
      fromStartQueue: true,
    });
  } catch (err) {
    await ctx.db.patch(conv._id, { session_error: err instanceof Error ? err.message : String(err), updated_at: now });
    return null;
  }
  const m = device ? machines.find((x) => x.device.device_id === device) : undefined;
  if (m) {
    await ctx.db.patch(m.row._id, { queue_started_at: now });
    m.device.queue_started_at = now;
  }
  return commandId;
}

/**
 * Start every queued row a machine has room for, top of the queue first.
 * With the feature off, every row still waiting starts on its normal route,
 * so turning the feature off never strands one. Returns each started row's
 * start_session command.
 */
export async function drainStartQueue(ctx: Ctx, userId: Id<"users">, now = Date.now()): Promise<Map<string, Id<"daemon_commands"> | null>> {
  const started = new Map<string, Id<"daemon_commands"> | null>();
  const rows = await queuedRows(ctx, userId);
  if (rows.length === 0) return started;
  const on = await workspaceHasFeature(ctx, { user_id: userId }, "work_queue");
  const machines = await machinesOf(ctx, userId, now);
  for (const conv of rows) {
    // One row that throws leaves the queue with its error; the rest still drain.
    try {
      if (leftForGood(conv)) { await leaveStartQueue(ctx, conv); continue; }
      // A migration fence: the move owns the row until it lands or fails.
      if (conv.migration) continue;
      const placement = on ? placeStart(queueStartOf(conv), machines, now) : { start: true as const, device: null };
      if (!placement.start) continue;
      started.set(String(conv._id), await startQueued(ctx, conv, placement.device, machines, now));
    } catch (err) {
      await leaveStartQueue(ctx, conv);
      await ctx.db.patch(conv._id, { session_error: err instanceof Error ? err.message : String(err), updated_at: now });
    }
  }
  return started;
}

/**
 * Called by enqueueStartSession for a queueable start with the feature on:
 * file the row under its frozen rank, then drain, which starts it at once
 * when a machine has room (or no machine is big enough to hold it back).
 * Returns its start_session command, or null while it waits.
 */
export async function joinStartQueue(ctx: Ctx, userId: Id<"users">, conv: Doc<"conversations">, opts: StartOpts): Promise<Id<"daemon_commands"> | null> {
  const now = Date.now();
  const rank = await startRank(ctx, conv);
  const start = storedStart(opts);
  await ctx.db.patch(conv._id, {
    start_queue_key: queueKey(rank, now),
    start_queue: { at: now, rank, device: opts.targetIsDefault ? null : opts.targetDeviceId ?? null, start },
  });
  // A bad row elsewhere in the queue must never make a new create throw.
  try {
    const started = await drainStartQueue(ctx, userId, now);
    return started.get(String(conv._id)) ?? null;
  } catch (err) {
    console.error("work queue drain failed while a session queued", err);
    return null;
  }
}

/** A create the composer's way that must not wait here (a project trigger's
 *  first run, dispatch.startSessionAsComposer): a Symbol, so no client sends it. */
export const START_UNQUEUED = Symbol("start without the work queue");

/** enqueueStartSession's queue step: a queueable start with the feature on joins the queue (its command, or null while it waits); undefined when it starts as usual. */
export async function joinIfQueueable(ctx: Ctx, userId: Id<"users">, conv: Doc<"conversations"> | null, opts: StartOpts): Promise<Id<"daemon_commands"> | null | undefined> {
  if (!opts.queueable || !conv || !(await workspaceHasFeature(ctx, { user_id: userId }, "work_queue"))) return undefined;
  return joinStartQueue(ctx, userId, conv, opts);
}

/**
 * The kill a project switch sends before its restart (dispatch switchProject).
 * A row still waiting in the queue has no runtime to kill, and an untargeted
 * kill left pending could land after its start.
 */
export async function killUnlessQueued(ctx: Ctx, userId: Id<"users">, conv: Doc<"conversations">, cause: string, now: number): Promise<void> {
  if (conv.start_queue_key !== undefined) return;
  await ctx.db.insert("daemon_commands", { user_id: userId, command: "kill_session" as const, args: JSON.stringify({ conversation_id: conv._id, cause }), created_at: now });
}

/** A start's opts as the queue stores them: plain data, undefined fields dropped, ids as strings. */
function storedStart(opts: StartOpts): Record<string, any> {
  const { queueable: _q, createdAt: _c, conversationId: _id, fromStartQueue: _f, targetIsDefault: _d, ...rest } = opts;
  return JSON.parse(JSON.stringify(rest));
}

/**
 * A start asked for a row still waiting in the queue (a model, effort or
 * folder change through reconfigureSession, a project switch): the row keeps
 * its place and the drain starts it with these opts laid over the stored
 * ones. Starting it here would run it past the queue without its prompt.
 */
export async function updateQueuedStart(ctx: Ctx, conv: Doc<"conversations">, opts: StartOpts): Promise<null> {
  const update = storedStart(opts);
  // Only a real machine re-pins: reconfigureSession sends null for "no pick", which must not unpin.
  if (!update.targetDeviceId) delete update.targetDeviceId;
  const start = { ...conv.start_queue!.start, ...update };
  await ctx.db.patch(conv._id, { start_queue: { ...conv.start_queue!, start, device: update.targetDeviceId ?? conv.start_queue!.device } });
  return null;
}

/**
 * A person moved a row that is still waiting to start onto `deviceId` (Run
 * here, a reassign or reparent, `cast remote move`): it starts there now, as
 * Start now would, never as a resume of a session that never ran. Null when
 * the row is not in the queue, so the caller moves it as before.
 */
export async function startQueuedOn(
  ctx: Ctx,
  id: Id<"conversations">,
  deviceId: string | null,
  extra: { start?: Record<string, unknown>; requestId?: string } = {},
): Promise<{ commandId: Id<"daemon_commands"> | null } | null> {
  const conv: Doc<"conversations"> | null = await ctx.db.get(id);
  if (!conv?.start_queue || conv.start_queue_key === undefined) return null;
  if (leftForGood(conv)) {
    await leaveStartQueue(ctx, conv);
    return { commandId: null };
  }
  const row = extra.start
    ? { ...conv, start_queue: { ...conv.start_queue, start: { ...conv.start_queue.start, ...JSON.parse(JSON.stringify(extra.start)) } } }
    : conv;
  const now = Date.now();
  const machines = await machinesOf(ctx, conv.user_id, now);
  // No machine named: Start now's choice (its pin, else the freest machine that can run it, else its normal route).
  const device = deviceId ?? startNowDevice(queueStartOf(row), machines);
  const commandId = await startQueued(ctx, row, device, machines, now);
  // The move's request id rides the start, so a replayed move finds it instead of moving again.
  if (commandId && extra.requestId) await ctx.db.patch(commandId, { request_id: extra.requestId });
  return { commandId };
}

/**
 * A session moved to `deviceId` (performMoveSessionToDevice): a row still in
 * the queue starts there (startQueuedOn). A foreground `cast resume`
 * (`resume` false: the CLI runs the agent itself) is refused, since the drain
 * would start a second. Null when the row is not queued.
 */
export async function startQueuedOnMove(ctx: Ctx, conv: Doc<"conversations">, deviceId: string, resume: boolean | undefined, projectPath: string | undefined): Promise<{ commandId: Id<"daemon_commands"> | null } | null> {
  if (conv.start_queue_key === undefined) return null;
  if (resume === false) throw new Error(QUEUED_RESUME_REFUSAL);
  return startQueuedOn(ctx, conv._id, deviceId, { start: { projectPath } });
}

/**
 * A restart, repair or resume asked for a row still waiting in the work queue
 * (`cast restart`, `cast resume --tmux`, the header's Restart, a context
 * recovery, a role's seat): a session that never ran has nothing to kill or
 * resume, and a resume would bring it up beside the drain's later start. It
 * starts now instead: on its pin, else the machine the caller named, else
 * Start now's choice. Null when the row is not queued.
 */
export async function startQueuedForResume(
  ctx: Ctx,
  id: Id<"conversations">,
  opts: { device?: string | null; requestId?: string; start?: Record<string, unknown> } = {},
): Promise<{ commandId: Id<"daemon_commands"> | null } | null> {
  const conv: Doc<"conversations"> | null = await ctx.db.get(id);
  if (conv?.start_queue_key === undefined) return null;
  return startQueuedOn(ctx, id, conv.start_queue?.device ?? opts.device ?? null, { requestId: opts.requestId, start: opts.start });
}

/** Each queued row's place (1 = next), by conversation id. */
function placesOf(rows: Doc<"conversations">[]): Map<string, number> {
  const out = new Map<string, number>();
  rows.filter((r) => !leftForGood(r)).forEach((r, i) => out.set(String(r._id), i + 1));
  return out;
}

/** Every queued session's place in its runner's queue (1 = next), by conversation id. */
export async function startQueuePlaces(ctx: Ctx, userId: Id<"users">): Promise<Map<string, number>> {
  return placesOf(await queuedRows(ctx, userId));
}

/** A conversation's place in its runner's queue, or null when it is not queued. */
export async function startQueuePlace(ctx: Ctx, conversationId: Id<"conversations">): Promise<number | null> {
  const conv: Doc<"conversations"> | null = await ctx.db.get(conversationId);
  if (!conv || conv.start_queue_key === undefined) return null;
  return placesOf(await queuedRows(ctx, conv.user_id)).get(String(conversationId)) ?? null;
}

async function ownQueuedRow(ctx: Ctx, userId: Id<"users">, id: Id<"conversations">): Promise<Doc<"conversations">> {
  const conv: Doc<"conversations"> | null = await ctx.db.get(id);
  if (!conv || conv.user_id !== userId) throw new Error("Not found");
  if (conv.start_queue_key === undefined) throw new Error("This session is not waiting to start");
  return conv;
}

/** Move a queued row to just before `before_id`, or to the end when null. The drain reads the new order. */
export const move = mutation({
  args: { id: v.id("conversations"), before_id: v.union(v.id("conversations"), v.null()), api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    await ownQueuedRow(ctx, userId, args.id);
    const others = (await queuedRows(ctx, userId)).filter((r) => r._id !== args.id);
    const at = args.before_id === null ? others.length : others.findIndex((r) => r._id === args.before_id);
    if (at < 0) throw new Error("That row is no longer waiting");
    let keys = others.map((r) => r.start_queue_key!);
    const before = keys[at - 1] ?? null;
    const after = keys[at] ?? null;
    let key = movedKey(before, after);
    // Halving one gap again and again runs out of distinct keys: spread the
    // queue apart, in order, before placing the row.
    if (before !== null && after !== null && (after - before < 1 || key === before || key === after)) {
      const spread = respacedKeys(keys);
      for (const [i, r] of others.entries()) if (spread[i] !== keys[i]) await ctx.db.patch(r._id, { start_queue_key: spread[i] });
      keys = spread;
      key = movedKey(keys[at - 1], keys[at]);
    }
    const conv = await ctx.db.get(args.id);
    await ctx.db.patch(args.id, { start_queue_key: key, start_queue: { ...conv!.start_queue!, moved: true } });
    return null;
  },
});

/** Start a queued row now, room or not: on its pinned machine, else the one that can run it with the most free memory, else its normal route. Nothing running is stopped. */
export const startNow = mutation({
  args: { id: v.id("conversations"), api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    const conv = await ownQueuedRow(ctx, userId, args.id);
    if (leftForGood(conv)) {
      await leaveStartQueue(ctx, conv);
      return { device: null, error: "This session was killed or closed, so it will not start" };
    }
    const now = Date.now();
    const machines = await machinesOf(ctx, userId, now);
    const device = startNowDevice(queueStartOf(conv), machines);
    await startQueued(ctx, conv, device, machines, now);
    return { device };
  },
});

export type QueueRow = {
  id: string;
  short_id: string | null;
  title: string | null;
  place: number;
  /** The rank frozen when it queued: what orders it. */
  rank: number | null;
  /** Its priority, with that priority's rank now (null when it is no longer active). */
  priority: { id: string; title: string | null; rank: number | null } | null;
  project_path: string | null;
  author_user_id: string | null;
  /** Who asked for it, when that is not the runner (null otherwise). */
  author_name: string | null;
  pinned: { device_id: string; name: string } | null;
  queued_at: number;
  /** The machine the next drain starts it on, as things stand: null while it waits. */
  starts_on: { device_id: string; name: string } | null;
  /** Why it waits (shared/contracts waitReason) and the machine's name: null when it starts next. */
  waiting: (QueueWait & { name: string }) | null;
};
/** A typecheck ask waiting on a machine for a watcher slot (the machine's report, cli checkCapacity listQueue). */
export type QueueJob = {
  kind: "typecheck";
  project: string;
  at: number;
  /** The session that asked, when there is one the viewer may read. */
  session: { id: string; short_id: string | null; title: string | null; priority: { id: string; title: string | null; rank: number | null; workspace: string } | null } | null;
};
/** `jobs`: the asks waiting there, in the order the machine serves them (only with the feature on). */
export type QueueMachine = { device_id: string; name: string; working: number; room: Room; jobs: QueueJob[] };

/**
 * The caller's start queue in drain order, with every machine's working
 * count (distinct sessions with an agent process in its latest report) and
 * room state. `on`: whether the work_queue feature is on for them.
 */
export const list = query({
  args: { api_token: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ on: boolean; rows: QueueRow[]; machines: QueueMachine[] }> => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return { on: false, rows: [], machines: [] };
    const now = Date.now();
    const machines = await machinesOf(ctx, userId, now);
    const names = new Map(machines.map((m) => [m.device.device_id, deviceDisplayName(m.row)]));
    const on = await workspaceHasFeature(ctx, { user_id: userId }, "work_queue");
    const jobsOf = waitingJobsReader(ctx, userId);
    const shown: QueueMachine[] = [];
    for (const m of machines) {
      shown.push({
        device_id: m.device.device_id,
        name: names.get(m.device.device_id)!,
        working: new Set((m.report?.processes ?? []).filter((p) => p.kind === "agent" && p.sessionId).map((p) => p.sessionId)).size,
        room: roomOf(m.device, m.sample, now),
        jobs: on ? await jobsOf(m.report?.waitingJobs ?? []) : [],
      });
    }
    const rows = (await queuedRows(ctx, userId)).filter((r) => !leftForGood(r));
    const { startsOn, waits } = await drainPreview(ctx, userId, rows, machines, now);
    // A chip only for a priority the viewer owns or may read (a worker's parent's may be a teammate's),
    // numbered as they see the list (positionOf); the row's rank and order stay.
    const memo: RankMemo = rankMemo();
    let reader: Promise<Reader> | null = null;
    const ranks = { viewer: userId, canRead: async (p: Doc<"priorities">, narrow?: boolean) => (await (reader ??= readerFor(ctx as any, userId))).canRead(p, narrow) };
    const mayRead = async (p: Doc<"priorities">) => String(p.user_id) === String(userId) || (await ranks.canRead(p));
    const out: QueueRow[] = [];
    for (const [i, r] of rows.entries()) {
      const priorityId = await rankPriorityId(ctx, r);
      const linked: Doc<"priorities"> | null = priorityId ? await ctx.db.get(priorityId) : null;
      const p = linked && (await mayRead(linked)) ? linked : null;
      const startDevice = startsOn.get(String(r._id)) ?? null;
      const wait = waits.get(String(r._id)) ?? null;
      const pin = r.start_queue?.device ?? null;
      const author: Doc<"users"> | null = r.author_user_id && r.author_user_id !== userId ? await ctx.db.get(r.author_user_id) : null;
      out.push({
        id: String(r._id),
        short_id: r.short_id ?? null,
        title: r.title ?? null,
        place: i + 1,
        rank: r.start_queue?.rank ?? null,
        priority: p ? { id: p.short_id, title: p.title ?? null, rank: await positionOf(ctx, ranks, p, memo) } : null,
        project_path: r.project_path ?? r.git_root ?? null,
        author_user_id: r.author_user_id ? String(r.author_user_id) : null,
        author_name: author ? author.name ?? author.email ?? null : null,
        pinned: pin ? { device_id: pin, name: names.get(pin) ?? pin } : null,
        queued_at: r.start_queue?.at ?? r._creationTime,
        starts_on: startDevice ? { device_id: startDevice, name: names.get(startDevice) ?? startDevice } : null,
        waiting: wait ? { ...wait, name: names.get(wait.device_id) ?? wait.device_id } : null,
      });
    }
    return { on, rows: out, machines: shown };
  },
});

/**
 * A machine's waiting asks as the viewer may see them: the asking session's
 * title and priority chip only when the viewer may read that session (a
 * teammate's session on a shared host may be private), and the chip only when
 * they may read the priority, numbered as they see it (lib/priorityGroup
 * positionOf). Ids the daemon reported that name no conversation read as no
 * session.
 */
function waitingJobsReader(ctx: Ctx, viewer: Id<"users">) {
  const memo: RankMemo = rankMemo();
  // Built only when a teammate's priority is judged: the viewer's own need no judging.
  let reader: Promise<Reader> | null = null;
  const ranks = { viewer, canRead: async (p: Doc<"priorities">, narrow?: boolean) => (await (reader ??= readerFor(ctx as any, viewer))).canRead(p, narrow) };
  const sessions = new Map<string, Promise<QueueJob["session"]>>();
  const sessionOf = async (raw: string): Promise<QueueJob["session"]> => {
    const id = (ctx.db as any).normalizeId("conversations", raw) as Id<"conversations"> | null;
    const conv: Doc<"conversations"> | null = id ? await ctx.db.get(id) : null;
    if (!conv || !(await canAccessConversation(ctx as any, viewer, conv as any))) return null;
    const priorityId = await rankPriorityId(ctx, conv);
    const p: Doc<"priorities"> | null = priorityId ? await ctx.db.get(priorityId) : null;
    const shown = p?.status === "active" && (String(p.user_id) === String(viewer) || (await ranks.canRead(p)));
    const priority = shown ? { id: p.short_id, title: p.title ?? null, rank: await positionOf(ctx, ranks, p, memo), workspace: p.workspace } : null;
    return { id: String(conv._id), short_id: conv.short_id ?? null, title: conv.title ?? null, priority };
  };
  return async (jobs: NonNullable<Doc<"machine_resources">["snapshot"]["waitingJobs"]>): Promise<QueueJob[]> => {
    const out: QueueJob[] = [];
    for (const j of jobs) {
      let session: QueueJob["session"] = null;
      if (j.conversationId) {
        if (!sessions.has(j.conversationId)) sessions.set(j.conversationId, sessionOf(j.conversationId));
        session = await sessions.get(j.conversationId)!;
      }
      out.push({ kind: j.kind, project: j.project, at: j.at, session });
    }
    return out;
  };
}

/**
 * Where the drain would start each row if it ran now (drainStartQueue, read
 * only): top of the queue first, each on the machine with room that has the
 * most free memory, and a machine that takes one is spaced as a start stamps
 * it. A row that starts on its normal route (the feature off, no machine big
 * enough to hold it back) names no machine. `waits`: why each row the drain
 * would skip waits, read off the same fleet, so a row behind one about to
 * start reads as spaced.
 */
async function drainPreview(ctx: Ctx, userId: Id<"users">, rows: Doc<"conversations">[], machines: Machine[], now: number): Promise<{ startsOn: Map<string, string>; waits: Map<string, QueueWait> }> {
  const startsOn = new Map<string, string>();
  const waits = new Map<string, QueueWait>();
  if (rows.length === 0 || !(await workspaceHasFeature(ctx, { user_id: userId }, "work_queue"))) return { startsOn, waits };
  const fleet = machines.map((m) => ({ device: { ...m.device }, sample: m.sample }));
  for (const r of rows) {
    if (r.migration) continue;
    const placement = placeStart(queueStartOf(r), fleet, now);
    if (!placement.start) {
      const wait = waitReason(queueStartOf(r), fleet, now);
      if (wait) waits.set(String(r._id), wait);
      continue;
    }
    if (!placement.device) continue;
    startsOn.set(String(r._id), placement.device);
    fleet.find((m) => m.device.device_id === placement.device)!.device.queue_started_at = now;
  }
  return { startsOn, waits };
}

/** The caller's queued sessions' places (1 = next), by conversation id: what an inbox card shows as "Queued · Nth". */
export const places = query({
  args: {},
  handler: async (ctx): Promise<Record<string, number>> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return {};
    return Object.fromEntries(await startQueuePlaces(ctx, userId));
  },
});
