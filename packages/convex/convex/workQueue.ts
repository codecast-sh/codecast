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
import { getAuthenticatedUserId } from "./pendingMessages";
import { workspaceHasFeature } from "./lib/teamFeatureGuard";
import { rankPriorityId } from "./lib/startQueueRank";
import { positionOf, rankMemo, type RankMemo } from "./lib/priorityGroup";
import { canAccessConversation } from "./lib/access";
import { readerFor, type Reader } from "./lib/priorityAccess";
import {
  deviceDisplayName,
  movedKey,
  placeStart,
  respacedKeys,
  roomOf,
  startNowDevice,
  type Room,
} from "@codecast/shared/contracts";
import { type Ctx, type Machine, queuedRows, machinesOf, queueStartOf, leftForGood, leaveStartQueue, startQueued } from "./lib/startQueue";
import { placesOf, startQueuePlaces } from "./lib/startQueue";

/** A create the composer's way that must not wait here (a project trigger's
 *  first run, dispatch.startSessionAsComposer): a Symbol, so no client sends it. */
export const START_UNQUEUED = Symbol("start without the work queue");

/**
 * The kill a project switch sends before its restart (dispatch switchProject).
 * A row still waiting in the queue has no runtime to kill, and an untargeted
 * kill left pending could land after its start.
 */
export async function killUnlessQueued(ctx: Ctx, userId: Id<"users">, conv: Doc<"conversations">, cause: string, now: number): Promise<void> {
  if (conv.start_queue_key !== undefined) return;
  await ctx.db.insert("daemon_commands", { user_id: userId, command: "kill_session" as const, args: JSON.stringify({ conversation_id: conv._id, cause }), created_at: now });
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
  /** Its priority, with that priority's rank now (null when it is no longer active); `own`: it is the session that runs that priority. */
  priority: { id: string; title: string | null; rank: number | null; own: boolean } | null;
  project_path: string | null;
  author_user_id: string | null;
  /** Who asked for it, when that is not the runner (null otherwise). */
  author_name: string | null;
  pinned: { device_id: string; name: string } | null;
  queued_at: number;
  /** The machine the next drain starts it on, as things stand: null while it waits. */
  starts_on: { device_id: string; name: string } | null;
};
/** A typecheck ask waiting on a machine for a watcher slot (the machine's report, cli checkCapacity listQueue). */
export type QueueJob = {
  kind: "typecheck";
  project: string;
  at: number;
  /** The session that asked, when there is one the viewer may read. */
  session: { id: string; short_id: string | null; title: string | null; priority: { id: string; title: string | null; rank: number | null; workspace: string; own: boolean } | null } | null;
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
    const startsOn = await drainPreview(ctx, userId, rows, machines, now);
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
      const pin = r.start_queue?.device ?? null;
      const author: Doc<"users"> | null = r.author_user_id && r.author_user_id !== userId ? await ctx.db.get(r.author_user_id) : null;
      out.push({
        id: String(r._id),
        short_id: r.short_id ?? null,
        title: r.title ?? null,
        place: i + 1,
        rank: r.start_queue?.rank ?? null,
        priority: p ? { id: p.short_id, title: p.title ?? null, rank: await positionOf(ctx, ranks, p, memo), own: String(p.session_id ?? "") === String(r._id) } : null,
        project_path: r.project_path ?? r.git_root ?? null,
        author_user_id: r.author_user_id ? String(r.author_user_id) : null,
        author_name: author ? author.name ?? author.email ?? null : null,
        pinned: pin ? { device_id: pin, name: names.get(pin) ?? pin } : null,
        queued_at: r.start_queue?.at ?? r._creationTime,
        starts_on: startDevice ? { device_id: startDevice, name: names.get(startDevice) ?? startDevice } : null,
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
    const priority = shown ? { id: p.short_id, title: p.title ?? null, rank: await positionOf(ctx, ranks, p, memo), workspace: p.workspace, own: String(p.session_id ?? "") === String(conv._id) } : null;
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
 * it. A row that starts on its normal route (the feature off, or no online
 * machine that can run it has reported recently) names no machine.
 */
async function drainPreview(ctx: Ctx, userId: Id<"users">, rows: Doc<"conversations">[], machines: Machine[], now: number): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (rows.length === 0 || !(await workspaceHasFeature(ctx, { user_id: userId }, "work_queue"))) return out;
  const fleet = machines.map((m) => ({ device: { ...m.device }, sample: m.sample }));
  for (const r of rows) {
    if (r.migration) continue;
    const placement = placeStart(queueStartOf(r), fleet, now);
    if (!placement.start || !placement.device) continue;
    out.set(String(r._id), placement.device);
    fleet.find((m) => m.device.device_id === placement.device)!.device.queue_started_at = now;
  }
  return out;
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
