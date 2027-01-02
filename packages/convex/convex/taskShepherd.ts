// A shepherd for a task, synced issues included (docs/architecture/task-shepherd.md).
//
// A session asks a question on an issue and ends its turn; the answer comes an hour later, in GitHub, Linear, Kaneo or in
// codecast, and nobody tells it. With the shepherd on, the session wakes and hears it. This file is the Convex surface:
// turning it on and off (the web line, `cast task shepherd`), what a write on a task tells it (`note`), and the wake of
// a session's one trigger (`wake`). The rules sit in lib/: who may wake it (taskWakeAuthor), the wake itself
// (taskShepherdWake), the message (taskWakePrompt, taskShepherdBrief) and the line (taskShepherdLine).

import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { internalMutation, mutation, query } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { verifyApiToken } from "./apiTokens";
import { canAccessConversation, canAccessTask } from "./lib/access";
import { findConversationByAnyRef } from "./conversationSessionLookup";
import { isTerminalTaskStatus } from "@codecast/shared/tasks";
import { makePermanent } from "./lib/accessKeys";
import { TASK_WAKES_PER_HOUR, type KeptPick, ensureTrigger, fireSession, liveStamps, keepWhileClosed, pressedWaits, recordKept, recordWait, retireTrigger, settleBeforeOff, settleRow, startChain, tellKept, triggerOfSession } from "./lib/taskShepherdWake";
import { shepherdLine } from "./lib/taskShepherdLine";
import { hiddenSessions, sessionLeftOut, wordOf } from "./lib/searchSelf";
import { isTeammate, ownerOf, trackerCommentVerdict, type TrackerWho } from "./lib/taskWakeAuthor";

type Row = Doc<"task_shepherds">;
type Ctx = { db: any; scheduler?: any };

/** The caller: a signed in web session, or a CLI token. One check serves the web line and `cast task shepherd`. */
async function requireCaller(ctx: any, apiToken?: string): Promise<Id<"users">> {
  if (apiToken) {
    const auth = await verifyApiToken(ctx, apiToken);
    if (!auth) throw new Error("Unauthorized");
    return auth.userId as Id<"users">;
  }
  const userId = ctx.auth ? await getAuthUserId(ctx) : null;
  if (!userId) throw new Error("Unauthorized");
  return userId;
}

/** A task by its Convex id or its short id. */
async function taskByAnyRef(ctx: Ctx, ref: string): Promise<Doc<"tasks"> | null> {
  const id = (ctx.db as any).normalizeId?.("tasks", ref);
  if (id) return await ctx.db.get(id);
  return await ctx.db.query("tasks").withIndex("by_short_id", (q: any) => q.eq("short_id", ref)).first();
}

const rowOf = (ctx: Ctx, taskId: Id<"tasks">): Promise<Row | null> =>
  ctx.db.query("task_shepherds").withIndex("by_task", (q: any) => q.eq("task_id", taskId)).first();

const rowsOfSession = (ctx: Ctx, conversationId: Id<"conversations">): Promise<Row[]> =>
  ctx.db.query("task_shepherds").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conversationId)).collect();

/**
 * Take a row off for a reason. What its last message said and was heard is settled first, so a reopen does not tell it
 * again; its waits go with it, and so do its kept items, except that a close (done, dropped) keeps them for a reopen and a trigger that stops with the session keeps both (it may come back).
 */
async function switchOff(ctx: Ctx, row: Row, reason: NonNullable<Row["off_reason"]>, keep = false): Promise<void> {
  const settled = await settleBeforeOff(ctx, row);
  await ctx.db.patch(row._id, { enabled: false, off_reason: reason, chain_until: undefined, sent_at: undefined, told_at: settled.told_at, ...(keep ? {} : reason === "done" || reason === "dropped" ? { waits: pressedWaits(settled.waits) } : { waits: undefined, kept: undefined }), updated_at: Date.now() });
  if (!(await rowsOfSession(ctx, row.conversation_id)).some((r) => r.enabled && r._id !== row._id)) await retireTrigger(ctx, row.conversation_id);
}

/** A session that no row of it shepherds any more stands its trigger down (a row went with its task, its session or its account). */
export async function retireIfNoneLeft(ctx: Ctx, conversationId: Id<"conversations">, except?: Id<"task_shepherds">): Promise<void> {
  if (!(await rowsOfSession(ctx, conversationId)).some((r) => r.enabled && r._id !== except)) await retireTrigger(ctx, conversationId);
}

/* ---------------- turning it on and off ---------------- */

/**
 * Shepherd `task` with `conversation`. Only a person or their session turns it on: the session must be the caller's own
 * and the caller must be able to open the task. Turning on what is on for the same session changes nothing.
 */
export async function turnOn(ctx: Ctx, userId: Id<"users">, task: Doc<"tasks">, conversation: Doc<"conversations">): Promise<Row> {
  if (String(conversation.user_id) !== String(userId)) throw new Error("Only your own session can shepherd a task");
  if (!(await canAccessTask(ctx as any, userId, task))) throw new Error("Task not found");
  if (isTerminalTaskStatus(task.status)) throw new Error(`${task.short_id} is ${task.status}: reopen it first, a finished task has nothing to wait for`);
  const now = Date.now();
  const row = await rowOf(ctx, task._id);
  // A shepherd that is on is its person's: a teammate does not take it over. The same person may move it between their own sessions.
  if (row?.enabled && String(row.user_id) !== String(userId)) {
    const holder: Doc<"users"> | null = await ctx.db.get(row.user_id);
    const session: Doc<"conversations"> | null = await ctx.db.get(row.conversation_id);
    const knows = !!session && (await canAccessConversation(ctx as any, userId, session));
    throw new Error(`${knows && holder?.name ? holder.name : "A teammate"} already shepherds ${task.short_id}: they turn it off first`);
  }
  if (row?.enabled && String(row.conversation_id) === String(conversation._id)) return row;
  // Moving a shepherd that is on keeps what it held: the old message is settled first (what was heard is told, the rest is
  // owed again), then its waits, what is kept and the watermark go with it. Turning on from off starts clean.
  const moving = !!row?.enabled;
  const carried = moving ? await settleBeforeOff(ctx, row!) : undefined;
  const fresh = { enabled: true, off_reason: undefined, user_id: userId, conversation_id: conversation._id, waits: carried?.waits, waits_cut: carried?.waits_cut, sent_at: undefined, trigger_id: undefined, chain_until: undefined, kept: carried?.kept, wake_stamps: undefined, told_at: carried ? carried.told_at : now, updated_at: now };
  let id: Id<"task_shepherds">;
  if (row) {
    id = row._id;
    await ctx.db.patch(id, fresh);
    // It left its session: that one stops hearing of it, and stands its trigger down when this was its last task.
    if (String(row.conversation_id) !== String(conversation._id)) await retireIfNoneLeft(ctx, row.conversation_id);
  } else {
    id = await ctx.db.insert("task_shepherds", { task_id: task._id, created_at: now, ...fresh, enabled: true });
  }
  // A session that shepherds a task is named by it: a temporary one would be deleted out from under the wait.
  await makePermanent(ctx, conversation._id, "task");
  const trigger = await ensureTrigger(ctx, conversation, [{ short_id: task.short_id ?? "", title: task.title ?? "" }]);
  await ctx.db.patch(id, { trigger_id: trigger?._id });
  const moved = (await ctx.db.get(id)) as Row;
  if (carried?.waits?.length) await startChain(ctx, moved, await rowsOfSession(ctx, conversation._id), now);
  return (await ctx.db.get(id)) as Row;
}

export async function turnOff(ctx: Ctx, task: Doc<"tasks">): Promise<Row | null> {
  const row = await rowOf(ctx, task._id);
  if (!row?.enabled) return row;
  await switchOff(ctx, row, "person");
  return await ctx.db.get(row._id);
}

/* ---------------- the line ---------------- */

export type LinePayload = {
  _id: string;
  task_id: string;
  enabled: boolean;
  /** The caller turned it on: only they, and anyone who can open the session, see which session. */
  mine: boolean;
  off_reason?: string;
  state?: string;
  waiting?: number;
  limited_until?: number;
  per_hour?: number;
  last_wake_at?: number;
  last_wake_reason?: string;
  wake_count?: number;
  /** The owner's kept things (nobody else sees them): each names why it did not wake the session, and the comment when it is one. */
  kept?: Array<{ who?: string; where: string; what: string; why: "role" | "unnamed"; comment_id?: string }>;
  session?: { id: string; short_id?: string; title?: string };
  trigger_short_id?: string;
  /** The session's trigger, for the Resume press of a paused line. */
  trigger_id?: string;
};

/** The line's kept things without the comments deleted since, as the payload's own field. */
async function standingLine(ctx: Ctx, kept: NonNullable<LinePayload["kept"]>): Promise<{ kept?: NonNullable<LinePayload["kept"]> }> {
  const out: NonNullable<LinePayload["kept"]> = [];
  for (const k of kept) if (!k.comment_id || (await ctx.db.get(k.comment_id as Id<"task_comments">))) out.push(k);
  return out.length ? { kept: out } : {};
}

/** `leftOut` is the no-memory rule of an agent's read (sessionLeftOut): the session's title is left out of an answer for an agent that may not read it. */
async function linePayload(ctx: Ctx, viewer: Id<"users">, row: Row, leftOut?: ReturnType<typeof sessionLeftOut>): Promise<LinePayload> {
  const mine = String(row.user_id) === String(viewer);
  const conversation: Doc<"conversations"> | null = await ctx.db.get(row.conversation_id);
  const sees = mine || (!!conversation && (await canAccessConversation(ctx as any, viewer, conversation)));
  const base = { _id: String(row.task_id), task_id: String(row.task_id), enabled: row.enabled, mine };
  // A teammate who can read the task but not the session learns that it is shepherded and nothing more.
  if (!sees) return base;
  const trigger = row.trigger_id ? await ctx.db.get(row.trigger_id) : await triggerOfSession(ctx, row.conversation_id);
  const stamps = liveStamps(await rowsOfSession(ctx, row.conversation_id), Date.now());
  const line = shepherdLine(row, trigger, stamps, Date.now());
  return {
    ...base,
    ...(row.off_reason ? { off_reason: row.off_reason } : {}),
    state: line.state,
    waiting: line.waiting,
    ...(line.limited_until ? { limited_until: line.limited_until } : {}),
    per_hour: line.per_hour,
    ...(row.last_wake_at ? { last_wake_at: row.last_wake_at, last_wake_reason: row.last_wake_reason } : {}),
    wake_count: row.wake_count ?? 0,
    ...(mine && line.kept ? await standingLine(ctx, line.kept) : {}),
    session: conversation ? { id: String(conversation._id), short_id: conversation.short_id, title: wordOf(conversation, "title", leftOut) } : undefined,
    ...(trigger?.short_id ? { trigger_short_id: trigger.short_id } : {}),
    ...(mine && trigger ? { trigger_id: String(trigger._id) } : {}),
  };
}

/** The line of one task, for the page's feeder: none when the task is not shepherded or not the caller's to open. */
export const forTask = query({
  args: { task_id: v.string() },
  handler: async (ctx, args): Promise<LinePayload | null> => {
    const userId = ctx.auth ? await getAuthUserId(ctx) : null;
    if (!userId) return null;
    const task = await taskByAnyRef(ctx, args.task_id);
    if (!task || !(await canAccessTask(ctx, userId, task))) return null;
    const row = await rowOf(ctx, task._id);
    // A task with no row answers an explicit off one: the feed is a delta, and a row it once sent that is gone now
    // (the task's shepherd was deleted) is replaced only by an answer, never by silence.
    return row ? await linePayload(ctx, userId, row) : { _id: String(task._id), task_id: String(task._id), enabled: false, mine: false, state: "off", waiting: 0, per_hour: TASK_WAKES_PER_HOUR };
  },
});

/** The web line: turn it on for a session of the caller's, or off. */
export const set = mutation({
  args: { task_id: v.string(), conversation_id: v.optional(v.id("conversations")), enabled: v.boolean() },
  handler: async (ctx, args): Promise<LinePayload | null> => {
    const userId = await requireCaller(ctx);
    const task = await taskByAnyRef(ctx, args.task_id);
    if (!task || !(await canAccessTask(ctx, userId, task))) throw new Error("Task not found");
    if (!args.enabled) {
      const row = await rowOf(ctx, task._id);
      // Only the person who turned it on, or somebody who can open the session, turns it off.
      if (row && String(row.user_id) !== String(userId)) throw new Error("Only the person who turned the shepherd on can turn it off");
      await turnOff(ctx, task);
    } else {
      const conversation = args.conversation_id ? await ctx.db.get(args.conversation_id) : null;
      if (!conversation) throw new Error("Pick one of your sessions");
      await turnOn(ctx, userId, task, conversation);
    }
    const row = await rowOf(ctx, task._id);
    return row ? await linePayload(ctx, userId, row) : null;
  },
});

/**
 * Send what is kept now: it moves into the waits and starts a chain. It is the person's own say, so it needs no other
 * check than that the shepherd is theirs and on. Returns how many things it moved.
 */
export async function tellShepherd(ctx: Ctx, userId: Id<"users">, task: Doc<"tasks">, pick?: KeptPick): Promise<number> {
  const row = await rowOf(ctx, task._id);
  if (!row?.enabled) throw new Error(`${task.short_id} has no shepherd on`);
  if (String(row.user_id) !== String(userId)) throw new Error("Only the person who turned the shepherd on can tell its session");
  return await tellKept(ctx, row, Date.now(), pick);
}

/**
 * The web's "Tell the session" on a kept comment (`comment_id`), "Send kept changes" (`changes`), or everything when neither
 * is given. `told` says how many things it moved: 0 means there was nothing (already sent, or deleted), so the window that
 * painted the press puts its row back.
 */
export const tell = mutation({
  args: { task_id: v.string(), comment_id: v.optional(v.id("task_comments")), changes: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<(LinePayload & { told: number }) | null> => {
    const userId = await requireCaller(ctx);
    const task = await taskByAnyRef(ctx, args.task_id);
    if (!task || !(await canAccessTask(ctx, userId, task))) throw new Error("Task not found");
    const told = await tellShepherd(ctx, userId, task, args.comment_id ? { comment_id: args.comment_id } : args.changes ? { changes: true } : undefined);
    const row = await rowOf(ctx, task._id);
    return row ? { ...(await linePayload(ctx, userId, row)), told } : null;
  },
});

/** `cast task shepherd <task> on|off|status|tell`. A server without this route answers 404, which the CLI says in words. */
export const cli = mutation({
  args: {
    api_token: v.string(),
    short_id: v.string(),
    action: v.union(v.literal("on"), v.literal("off"), v.literal("status"), v.literal("tell")),
    session: v.optional(v.string()),
    ...hiddenSessions,
  },
  handler: async (ctx, args): Promise<{ task: { short_id: string; title: string } | null; shepherd: LinePayload | null }> => {
    const userId = await requireCaller(ctx, args.api_token);
    const task = await taskByAnyRef(ctx, args.short_id);
    if (!task || !(await canAccessTask(ctx, userId, task))) return { task: null, shepherd: null };
    if (args.action === "on") {
      if (!args.session) throw new Error("Naming a session is required to start shepherding");
      const conversation = await findConversationByAnyRef(ctx, args.session, userId);
      if (!conversation) throw new Error(`No session of yours matches "${args.session}"`);
      await turnOn(ctx, userId, task, conversation as Doc<"conversations">);
    } else if (args.action === "off") {
      const row = await rowOf(ctx, task._id);
      if (row && String(row.user_id) !== String(userId)) throw new Error("Only the person who turned the shepherd on can turn it off");
      await turnOff(ctx, task);
    } else if (args.action === "tell") {
      await tellShepherd(ctx, userId, task);
    }
    const row = await rowOf(ctx, task._id);
    return { task: { short_id: task.short_id ?? args.short_id, title: task.title ?? "" }, shepherd: row ? await linePayload(ctx, userId, row, sessionLeftOut(args)) : null };
  },
});

/* ---------------- what a write tells it ---------------- */

const whoValidator = v.object({
  provider: v.string(),
  name: v.optional(v.string()),
  id: v.optional(v.string()),
  login: v.optional(v.string()),
  email: v.optional(v.string()),
  bot: v.optional(v.boolean()),
  role: v.optional(v.string()),
});

/** Bring a row back that was released by a close, when the task is reopened and its session and access are still there. */
async function reviveOnReopen(ctx: Ctx, row: Row, task: Doc<"tasks">): Promise<boolean> {
  if (row.off_reason !== "done" && row.off_reason !== "dropped") return false;
  const conversation = await ctx.db.get(row.conversation_id);
  if (!conversation || !(await canAccessTask(ctx as any, row.user_id, task))) return false;
  await ctx.db.patch(row._id, { enabled: true, off_reason: undefined, updated_at: Date.now() });
  const trigger = await ensureTrigger(ctx, conversation, [{ short_id: task.short_id ?? "", title: task.title ?? "" }]);
  await ctx.db.patch(row._id, { trigger_id: trigger?._id });
  await keepWhileClosed(ctx, { ...row, trigger_id: trigger?._id } as Row, task, Date.now());
  // What the person pressed before the close is sent with the reopen, whoever reopened it.
  if (row.waits?.length) await startChain(ctx, (await ctx.db.get(row._id)) as Row, await rowsOfSession(ctx, row.conversation_id), Date.now());
  return true;
}

/**
 * Did a person other than the owner, who can open the task, make this change from codecast? An agent never does:
 * `by.conversation_id` or `by.agent` says an agent made it, whoever's agent it is (taskShepherdNote ChangeBy).
 */
async function codecastPersonMayWake(ctx: Ctx, row: Row, task: Doc<"tasks">, by: { user_id?: Id<"users">; conversation_id?: Id<"conversations">; agent?: boolean } | undefined): Promise<boolean> {
  if (!by?.user_id || by.agent || by.conversation_id || String(by.user_id) === String(row.user_id)) return false;
  const person: Doc<"users"> | null = await ctx.db.get(by.user_id);
  return !!person && !person.is_bot && (await canAccessTask(ctx as any, by.user_id, task));
}

/** Who the line calls the author of a tracker comment or change. */
const nameOf = (who: TrackerWho, fallback?: string): string | undefined => who.name ?? who.login ?? fallback;

/**
 * Something happened on a task: judge who did it and, when it may wake the shepherd, record what waits. Scheduled by
 * lib/taskShepherdNote with the write that caused it, so it sees the committed row. A tracker's comment or change that
 * the tracker did not name enough, or whose author has no role, is KEPT on the row (never dropped, never a wake).
 */
export const note = internalMutation({
  args: {
    task_id: v.id("tasks"),
    comment_id: v.optional(v.id("task_comments")),
    author: v.optional(whoValidator),
    changes: v.optional(v.array(v.object({ reason: v.union(v.literal("reopened"), v.literal("assigned"), v.literal("edited"), v.literal("unblocked")), detail: v.optional(v.string()) }))),
    closed: v.optional(v.union(v.literal("done"), v.literal("dropped"))),
    by: v.optional(v.object({ user_id: v.optional(v.id("users")), conversation_id: v.optional(v.id("conversations")), agent: v.optional(v.boolean()) })),
    tracker: v.optional(whoValidator),
  },
  handler: async (ctx, args): Promise<{ waits: number; kept?: number }> => {
    let row = await rowOf(ctx, args.task_id);
    const task: Doc<"tasks"> | null = await ctx.db.get(args.task_id);
    if (!row || !task) return { waits: 0 };
    const now = Date.now();

    if (args.closed) {
      if (row.enabled) await switchOff(ctx, row, args.closed);
      return { waits: 0 };
    }
    const reopened = !!args.changes?.some((c) => c.reason === "reopened");
    if (!row.enabled && !(reopened && (await reviveOnReopen(ctx, row, task)))) return { waits: 0 };
    row = (await ctx.db.get(row._id)) as Row;
    const owner = ownerOf(await ctx.db.get(row.user_id));
    if (!owner) return { waits: 0 };
    // A change is stamped by our own clock, and never at or before the message that went out: it cannot be taken for told.
    const at = Math.max(now, (row.sent_at ?? 0) + 1);
    let recorded = 0;
    const add = async (wait: Parameters<typeof recordWait>[2]) => { await recordWait(ctx, (await ctx.db.get(row!._id)) as Row, wait, now); recorded++; };

    if (args.comment_id) {
      const comment: Doc<"task_comments"> | null = await ctx.db.get(args.comment_id);
      const told = row.told_at ?? row.created_at;
      const waiting = (row.waits ?? []).some((w) => String(w.comment_id ?? "") === String(args.comment_id));
      // Once: one already waiting or told (by the time it reached us), or handed to the session directly, is not a new wake.
      if (!comment || waiting || comment._creationTime <= told || !comment.text.trim() || String(comment.delivered_to_conversation_id ?? "") === String(row.conversation_id)) return { waits: 0 };
      if (args.author) {
        const verdict = trackerCommentVerdict(args.author, owner, await isTeammate(ctx, task, args.author, owner));
        // Seen again with more to say (an email the first sighting lacked): what was kept for it is judged anew.
        const had = (row.kept ?? []).filter((k) => String(k.comment_id ?? "") === String(comment._id));
        if (had.length) await ctx.db.patch(row._id, { kept: (row.kept ?? []).filter((k) => !had.includes(k)) });
        if (!verdict.wake) {
          if (verdict.why === "role" || verdict.why === "unnamed") {
            await recordKept(ctx, (await ctx.db.get(row._id)) as Row, { at: comment._creationTime, why: verdict.why, where: args.author.provider, who: nameOf(args.author, comment.author), comment_id: comment._id }, now);
            return { waits: 0, kept: 1 };
          }
          return { waits: 0 };
        }
        await add({ reason: "comment", at: comment._creationTime, detail: args.author.login ?? args.author.email, comment_id: comment._id });
      } else {
        // Written in codecast: a person (not an agent, a bot or a session) who can open the task and is not the owner.
        const writer: Doc<"users"> | null = comment.author_user_id ? await ctx.db.get(comment.author_user_id) : null;
        if (comment.conversation_id || !writer || writer.is_bot || !(await codecastPersonMayWake(ctx, row, task, { user_id: writer._id }))) return { waits: 0 };
        await add({ reason: "comment", at: comment._creationTime, detail: writer.name ?? undefined, comment_id: comment._id });
      }
      return { waits: recorded };
    }

    const changes = args.changes ?? [];
    if (args.tracker) {
      // A tracker's change is judged as its comment is: the tracker must say who made it, and we must know it is neither a bot nor the owner.
      const verdict = trackerCommentVerdict(args.tracker, owner, await isTeammate(ctx, task, args.tracker, owner));
      if (!verdict.wake) {
        if (verdict.why !== "role" && verdict.why !== "unnamed") return { waits: 0 };
        let current = row;
        for (const change of changes) {
          await recordKept(ctx, current, { at, why: verdict.why, where: args.tracker.provider, who: nameOf(args.tracker), reason: change.reason, detail: change.detail }, now);
          current = (await ctx.db.get(row._id)) as Row;
        }
        return { waits: 0, kept: changes.length };
      }
    } else {
      // A change from codecast: a person who is not the owner, or the system's own "last blocker finished" (it names nobody).
      const systemUnblock = changes.some((c) => c.reason === "unblocked") && !args.by;
      if (!systemUnblock && !(await codecastPersonMayWake(ctx, row, task, args.by))) return { waits: 0 };
    }
    for (const change of changes) {
      let detail = change.detail;
      if (change.reason === "assigned" && detail) {
        const id = (ctx.db as any).normalizeId?.("users", detail);
        const person = (id ? await ctx.db.get(id as Id<"users">) : null) as Doc<"users"> | null;
        detail = person?.name ?? detail;
      }
      // A reopen on a row that was just brought back, and every other change, wait the same way.
      await add({ reason: change.reason, at, detail });
    }
    return { waits: recorded };
  },
});

/* ---------------- the wake ---------------- */

/** The session's chain fired (lib/taskShepherdWake fireSession). */
export const wake = internalMutation({
  args: { conversation_id: v.id("conversations"), attempt: v.optional(v.number()), chain: v.number() },
  handler: async (ctx, args) => await fireSession(ctx, args.conversation_id, args.attempt ?? 1, args.chain),
});

/**
 * Its trigger changed under it (lib/agentTaskRows followTaskShepherdTrigger schedules this, naming the trigger). Only
 * rows that hold that trigger are touched: an old trigger's late news must not turn a newer one off. Nothing that waits is lost:
 *   spent    a person stood the trigger down: the shepherd is off, what waited stays on the rows;
 *   killed   the session was killed: the same, and `rearm` brings it back with the undo;
 *   pause    its run_at is gone already, so what was sent and unread is owed again; the line says paused;
 *   resume   what waits starts its chain again;
 *   ended    the run is over: what its message carried is told if it finished, and what did not fit in its message, or came while it ran, starts its chain.
 */
export const triggerChanged = internalMutation({
  args: {
    conversation_id: v.id("conversations"),
    trigger_id: v.id("agent_tasks"),
    mode: v.union(v.literal("spent"), v.literal("killed"), v.literal("rearm"), v.literal("pause"), v.literal("resume"), v.literal("ended")),
  },
  handler: async (ctx, args): Promise<{ rows: number }> => {
    const rows = (await rowsOfSession(ctx, args.conversation_id)).filter((r) => String(r.trigger_id ?? "") === String(args.trigger_id));
    const now = Date.now();
    let moved = 0;
    for (const row of rows) {
      if ((args.mode === "spent" || args.mode === "killed") && row.enabled) {
        // What the message said and was heard is settled before the row goes off.
        const settled = await settleBeforeOff(ctx, row);
        await ctx.db.patch(row._id, { enabled: false, off_reason: args.mode === "killed" ? "killed" : "stopped", chain_until: undefined, sent_at: settled.sent_at, told_at: settled.told_at, waits: settled.waits, kept: settled.kept, updated_at: now });
        moved++;
      } else if (args.mode === "rearm" && !row.enabled && row.off_reason === "killed") {
        // The killed trigger's message is settled (heard, or owed again) before the stamp goes, and the row holds the rearmed trigger.
        const settled = await settleBeforeOff(ctx, row);
        await ctx.db.patch(row._id, { enabled: true, off_reason: undefined, sent_at: undefined, told_at: settled.told_at, waits: settled.waits, kept: settled.kept, trigger_id: args.trigger_id, updated_at: now });
        // What came while it was killed is kept as it would have been had the row been on.
        const task: Doc<"tasks"> | null = await ctx.db.get(row.task_id);
        if (task) await keepWhileClosed(ctx, { ...row, told_at: settled.told_at, waits: settled.waits, kept: settled.kept } as Row, task, now);
        moved++;
      } else if (args.mode === "ended" && row.enabled) {
        const trigger = await ctx.db.get(args.trigger_id);
        await settleRow(ctx, row, trigger);
      }
    }
    if (args.mode === "rearm" || args.mode === "resume" || args.mode === "ended") {
      const fresh = (await rowsOfSession(ctx, args.conversation_id)).filter((r) => String(r.trigger_id ?? "") === String(args.trigger_id));
      const waiting = fresh.find((r) => r.enabled && r.waits?.length);
      if (waiting) await startChain(ctx, waiting, fresh, now);
    }
    return { rows: moved };
  },
});

/** The last row of a session went with its task, its session or its account: its trigger stands down. */
export const rowsGone = internalMutation({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args): Promise<void> => await retireIfNoneLeft(ctx, args.conversation_id),
});
