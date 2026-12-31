import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { internalMutation, mutation, query } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { killConversation } from "./conversations";
import { dropHeldStart } from "./daemonCommandUtils";
import { priorityOfOwnSession } from "./lib/prioritySessionRow";
import { cancelNextLooks } from "./prioritySessions";
import { CONVERSATION_ROW_TABLES, conversationRowEffects } from "./lib/conversationRows";
import { dropPrioritySession } from "./lib/prioritySessionCount";
import { KEPT_WORKSPACES_KEY, keptWorkspaces, noteRequestedSessionDelete, setKeptList, workspaceKeyParts } from "./lib/recordsKept";
import { isRegulatedTeam } from "./lib/accessLog";
import { mayDeleteRegulated, startDeletion } from "./regulatedDeletion";
import { pressTail } from "./lib/temporaryTail";
import { sanitizeConvexObjectKeys } from "./lib/convexFieldNames";
import { attachSenderIdentities } from "./lib/conversationBasics";
import { checkConversationAccess } from "./privacy";
import { applied, messagesSame, pressOrder, pressSaw, pressTooOld, revOf, withSeq, type Press } from "./lib/temporaryPress";
import { DEFAULT_IDLE_MS, agentIsRunning, MAX_IDLE_MS, MIN_IDLE_MS, PURGE_LEASE_MS, deleteTemporarySessionRows, expireTemporary, idleMsFor, keepTemporary as keepTemporarySession, markTemporary as markTemporarySession, ranIn } from "./lib/temporarySessions";
import { temporaryRowOf } from "./lib/accessKeys";
import { verifyApiToken } from "./apiTokens";
import { tombstoneOrdinaryDelete } from "./lib/deletedSessions";
import { LIST_HOLDER_READ_CAP, idMayBeTombstoned, sessionIdsHeldBy } from "./lib/accessKeys";

// Deleting a session removes it for everyone: the agent is torn down like a
// kill, the conversation row goes at once (the change-tracked db emits the
// sync-log delete, so every client drops it), and every row keyed by the
// conversation is purged in budgeted passes afterwards. A tombstone keeps the
// daemon from recreating it from the transcript still on the owner's machine.

const PURGE_BUDGET = 1000;
const KEPT_FEED = 300;

export const purgeConversationRows = internalMutation({
  args: { conversation_id: v.string() },
  handler: async (ctx, args) => {
    let budget = PURGE_BUDGET;
    for (const [table, index, field = "conversation_id"] of CONVERSATION_ROW_TABLES) {
      if (budget <= 0) break;
      const rows = await (ctx.db as any)
        .query(table)
        .withIndex(index, (q: any) => q.eq(field, args.conversation_id))
        .take(budget);
      for (const row of rows) {
        await conversationRowEffects(ctx, table, row);
        await ctx.db.delete(row._id);
      }
      budget -= rows.length;
    }
    if (budget <= 0) {
      await ctx.scheduler.runAfter(0, internal.sessionDelete.purgeConversationRows, args);
    }
    return { deleted: PURGE_BUDGET - budget, done: budget > 0 };
  },
});

/** Delete one session and its nested subagent transcripts. Only the account
 *  that runs it may delete it; a seated role session refuses. In a team whose
 *  data is regulated, a team admin may too, and the delete is permanent
 *  everywhere its content went (regulatedDeletion.ts), logged as it goes. */
export async function deleteSessionAsOwner(ctx: any, userId: Id<"users">, conversationId: Id<"conversations">) {
  const conv = await ctx.db.get(conversationId);
  if (!conv) return { deleted: 0 };
  const regulatedTeam = conv.team_id && (await isRegulatedTeam(ctx, conv.team_id)) ? conv.team_id : null;
  const allowed = regulatedTeam ? await mayDeleteRegulated(ctx, userId, conv.user_id, regulatedTeam) : conv.user_id === userId;
  if (!allowed) throw new Error("Only the session's owner can delete it");
  // A priority's own session may be deleted: its goal line then offers to start another.
  const ownPriority = await priorityOfOwnSession(ctx, conv);
  if (conv.persistent && !ownPriority) throw new Error("A role's standing session cannot be deleted");
  const ownerId: Id<"users"> = conv.user_id;
  // The kill below spares a persistent session's triggers (killConversation); a deleted one's would fire into nothing.
  // Its priority lets it go.
  if (ownPriority) {
    await cancelNextLooks(ctx, ownPriority);
    await ctx.db.patch(ownPriority._id, { session_id: undefined, session_deleted_at: Date.now() });
  }

  await killConversation(ctx, ownerId, { conversation_id: conversationId, mark_completed: true }, { cause: "delete" });

  // Subagent transcripts are part of the session's content; spawned worker
  // sessions are their own conversations and stay.
  const queue: any[] = [conv];
  const purged: string[] = [];
  while (queue.length) {
    const row = queue.shift();
    const children = await ctx.db
      .query("conversations")
      .withIndex("by_parent_conversation_id", (q: any) => q.eq("parent_conversation_id", row._id))
      .collect();
    for (const child of children) {
      if (child.user_id === ownerId && (child.is_subagent || child.parent_message_uuid)) queue.push(child);
    }
    if (row.session_id) {
      await tombstoneOrdinaryDelete(ctx, row);
    }
    await dropPrioritySession(ctx, row);
    // A session kept or made permanent has no temporary delete to remove its state row: it goes at once, and the purge below
    // (lib/conversationRows) takes any other (a commit stamp, an active one the sweep has not reached).
    const state = await temporaryRowOf(ctx, row._id);
    if (state?.phase === "permanent") await ctx.db.delete(state._id);
    await dropHeldStart(ctx, row);
    await ctx.db.delete(row._id);
    purged.push(String(row._id));
  }
  if (regulatedTeam) {
    const team = await ctx.db.get(regulatedTeam);
    await startDeletion(ctx, {
      team, actorId: userId, kind: "session", targetId: String(conv._id), targetLabel: conv.title ?? undefined, shortId: conv.short_id,
      roots: purged.map((id) => ({ plan: "conversation" as const, id })),
    });
  } else {
    for (const id of purged) await ctx.scheduler.runAfter(0, internal.sessionDelete.purgeConversationRows, { conversation_id: id });
  }
  return { deleted: purged.length };
}

export const deleteSession = mutation({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    return deleteSessionAsOwner(ctx, userId, args.conversation_id);
  },
});

// Support path: delete a session on its owner's behalf (packages/convex/run.sh).
export const adminDeleteSession = internalMutation({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args) => {
    const conv = await ctx.db.get(args.conversation_id);
    if (!conv) return { deleted: 0 };
    return deleteSessionAsOwner(ctx, conv.user_id, args.conversation_id);
  },
});

// Temporary sessions (lib/temporarySessions.ts)
// A person marks a session temporary; the sweep expires it after it sat idle
// (hidden, with a day to Keep it), and a day later one delete function removes
// every row derived from it. Anything that leaves a trace outside the session
// makes it permanent instead.

const SWEEP_PAGE = 50;
const TOMBSTONE_PAGE = 500;
/** Deleted rows one call reads: each is checked against the conversations that hold its id, so a page costs more than its rows. */
const DELETED_PAGE = 100;
const TEMPORARY_PURGE_BUDGET = 1000;

async function ownTemporaryRow(ctx: any, conversationId: Id<"conversations">) {
  const userId = await getAuthUserId(ctx);
  if (!userId) throw new Error("Not authenticated");
  const row = await temporaryRowOf(ctx, conversationId);
  if (!row || row.user_id !== userId) throw new Error("Not a temporary session of yours");
  return { userId, row };
}

/** The press of the button (lib/temporaryPress): absent from a client older than the field, which names nothing (a Make temporary on a
 *  kept session and a Delete now are then ignored, a Keep applies). */
const witness = v.optional(v.union(v.number(), v.null()));
const pressArg = v.optional(v.object({
  window: v.string(), seq: v.number(), rev: witness, messages: witness, transcript: witness,
  tail: v.optional(v.union(v.null(), v.string())),
  at: v.optional(v.number()),
}));

export const markTemporary = mutation({
  args: { conversation_id: v.id("conversations"), press: pressArg },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    const conv = await ctx.db.get(args.conversation_id);
    if (!conv) throw new Error("Conversation not found");
    return markTemporarySession(ctx, userId, conv, args.press as Press | undefined);
  },
});

/** Keep a temporary session, idle or inside its day after expiry: it is an ordinary session from now on. A Keep whose Make temporary has
 *  not landed yet (it timed out and is being sent again) writes the kept row itself, so that mark finds it. */
export const keepTemporary = mutation({
  args: { conversation_id: v.id("conversations"), press: pressArg },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    return keepTemporarySession(ctx, userId, args.conversation_id, await temporaryRowOf(ctx, args.conversation_id), args.press as Press | undefined);
  },
});

/** Delete now: skips the idle wait, never the day of grace (the session is hidden at once and its rows go a day later,
 *  so a mistake can still be Kept) and never a session whose agent is running. */
export const deleteTemporaryNow = mutation({
  args: { conversation_id: v.id("conversations"), press: pressArg },
  handler: async (ctx, args) => {
    const { row } = await ownTemporaryRow(ctx, args.conversation_id);
    const press = args.press as Press | undefined;
    // A press this row applied (the same seq) or one its own window has passed since is answered with the state the row is in, marked
    // as a replay: the person read its answer, or a newer press of theirs decided, so nobody is told again.
    const replay = pressOrder(row, press) !== "new";
    if (row.phase === "permanent") return { status: "permanent" as const, reason: row.permanent_reason, rev: revOf(row), ...(replay ? { replay: true as const } : {}) };
    if (row.phase === "expired" || row.phase === "deleting") {
      if (!replay && press) await ctx.db.patch(row._id, { seqs: withSeq(row, press) });
      // It expired by itself before the press: the day it has stays, and from now on it goes by the person's request.
      if (press && !replay && !pressTooOld(press, Date.now()) && !row.delete_requested) await ctx.db.patch(row._id, { delete_requested: true });
      return { status: "expired" as const, delete_at: row.delete_at, rev: revOf(row), ...(replay ? { replay: true as const } : {}) };
    }
    if (replay) return { status: "revived" as const, replay: true as const, rev: revOf(row) };
    const conv = await ctx.db.get(row.conversation_id);
    const now = Date.now();
    // A press made long ago is not acted on, however it got here late: the Convex client sends a write again when its connection
    // comes back, hours after the dialog. The press names when it was made in THIS clock's time (readForPress gave the window a
    // reading), so the age is a difference of two readings of one clock. Nothing is deleted and the row is left as it is.
    if (pressTooOld(press, now)) return { status: "stale" as const, rev: revOf(row) };
    // A session whose agent still runs is busy, whatever the press saw: a lost "busy" answer sent again says busy again.
    if (conv && conv.agent_type !== "codecast" && await agentIsRunning(ctx, conv, now, { recentWrites: false })) return { status: "busy" as const };
    // THE COMPARE AND THE DELETE ARE ONE TRANSACTION. What the press named (the count, the revision and the signature the server gave
    // the window when it read the end of the session: sessionDelete.readForPress) is compared with the rows below and acted on by
    // expireTemporary further down, inside this one mutation, so nothing can arrive between the two: a write that lands first is seen by
    // the compare, one that lands after waits for this commit (and finds the row expired, which a newer message revives). Never move the
    // compare into a query, into an earlier mutation or behind a scheduled function: the verdict would be about a moment that has passed
    // (temporarySessions.sameMutation.test.ts reads this handler and holds it). The window's own state is not asked: it named only what
    // the server told it, and the server recomputes it here with the same function (lib/temporaryTail).
    // The person looked at the row as it was (its revision) and at the messages as they were: anything newer is work or a change they
    // have not seen, and Delete now would hide it. Ignored and told, not remembered: the same press sent again meets the same row and
    // gets the same answer.
    const { signature } = await pressTail(ctx, conv ?? { _id: row.conversation_id, updated_at: 0 });
    // A session with more rows inside the margin than a page holds cannot be signed: refused, as unseen work would be.
    if (signature === null) return { status: "changed" as const, burst: true as const, rev: revOf(row) };
    // A window that named no signature (it never read the end, or the read failed) is told so, not told a message came.
    if (!messagesSame(conv, signature, press)) return !press ? { status: "changed" as const, rev: revOf(row) } : press.tail == null ? { status: "changed" as const, unloaded: true as const, rev: revOf(row) } : { status: "revived" as const, rev: revOf(row) };
    if (!pressSaw(row, press)) return { status: (row.revived_rev ?? 0) > (press?.rev ?? 0) ? ("revived" as const) : ("changed" as const), rev: revOf(row) };
    const outcome = await expireTemporary(ctx, row, now, { force: true });
    const after = await ctx.db.get(row._id) as Doc<"temporary_sessions"> | null;
    const next = applied(row, press);
    if (outcome === "expired" && after) await ctx.db.patch(row._id, { ...next, delete_requested: true });
    return { status: outcome === "expired" ? ("expired" as const) : outcome === "permanent" ? ("permanent" as const) : ("busy" as const), delete_at: after?.delete_at, reason: after?.permanent_reason, rev: outcome === "expired" ? next.rev : revOf(row) };
  },
});

// The one read a Delete now makes before it asks (store/temporaryReview): the newest page of the session, and from the same transaction
// the count, the revision and the signature of the rows the delete will compare (lib/temporaryTail). The window shows the page or is put
// right by it, and the press names these three values and nothing the window computed, so the delete meets them again only when
// nothing has moved since this read.
export const readForPress = query({
  // `nonce` is random for every read: the answer is never one a client already holds (and its clock reading is never an old one).
  // `from` is the oldest row the window shows (its id and time): the answer then also holds the rows from there up to the page, so the
  // window can be compared with the server along its whole length (lib/temporaryTail pressTail). A client that sends none gets none.
  args: { conversation_id: v.string(), share_token: v.optional(v.string()), nonce: v.optional(v.string()), from: v.optional(v.object({ id: v.string(), timestamp: v.number() })) },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    const id = ctx.db.normalizeId("conversations", args.conversation_id);
    const conversation = id ? await ctx.db.get(id) : null;
    if (!conversation) return null;
    // Only the owner deletes, so only the owner is answered: the read hands back up to a thousand rows behind the page for any `from`, and a
    // reader of a share link would get rows no other read gives them. Asked before the rows are read.
    if (!authUserId || conversation.user_id !== authUserId) return null;
    const accessLevel = await checkConversationAccess(ctx, authUserId, conversation, args.share_token);
    if (accessLevel === "denied") return null;
    const { page, hasMoreAbove, signature, range } = await pressTail(ctx, conversation, args.from);
    // The page and the range go out through the one function, so a row looks the same whichever half of the window it lands in.
    const shown = async (rows: readonly Doc<"messages">[]) => sanitizeConvexObjectKeys(await attachSenderIdentities(ctx, conversation, [...rows].reverse(), accessLevel));
    return {
      page: await shown(page),
      ...(range ? { range: { rows: await shown(range.rows), complete: range.complete, older: range.older, from: args.from!.timestamp } } : {}),
      has_more_above: hasMoreAbove,
      message_count: conversation.message_count ?? 0,
      transcript_revision: conversation.transcript_revision ?? 0,
      tail_signature: signature,
      // This clock's reading: the press names its own time as this plus what passed in the window since (lib/temporaryPress PRESS_MAX_AGE_MS).
      server_now: Date.now(),
    };
  },
});

export const setTemporaryIdle = mutation({
  args: { idle_ms: v.number() },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    if (!(args.idle_ms >= MIN_IDLE_MS && args.idle_ms <= MAX_IDLE_MS)) throw new Error("Idle time must be between a minute and 30 days");
    const row = await ctx.db.query("temporary_session_settings").withIndex("by_user", (q) => q.eq("user_id", userId)).first();
    if (row) await ctx.db.patch(row._id, { idle_ms: args.idle_ms });
    else await ctx.db.insert("temporary_session_settings", { user_id: userId, idle_ms: args.idle_ms });
    return { idle_ms: args.idle_ms };
  },
});

export const temporarySettings = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    return { idle_ms: await idleMsFor(ctx, userId), default_idle_ms: DEFAULT_IDLE_MS };
  },
});

/** One session's temporary state, for its header: the phase, when its rows go, and why it became permanent
 *  (a notice shows once, until noticeSeen). Null for an ordinary session. */
export const temporaryState = query({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const row = await temporaryRowOf(ctx, args.conversation_id);
    if (!row || row.user_id !== userId || row.never_temporary) return null;
    return {
      phase: row.phase,
      delete_at: row.delete_at,
      permanent_reason: row.permanent_reason,
      notice: row.phase === "permanent" && row.notice_seen_at === undefined,
    };
  },
});

export const dismissTemporaryNotice = mutation({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args) => {
    const { row } = await ownTemporaryRow(ctx, args.conversation_id);
    if (row.notice_seen_at === undefined) await ctx.db.patch(row._id, { notice_seen_at: Date.now() });
  },
});

/** The person's own expired sessions still inside their day, newest first: the "Recently expired" view. Reads each
 *  conversation directly: the hiding that keeps it out of every other read does not apply to its owner here. */
export const listRecentlyExpired = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const rows = await ctx.db
      .query("temporary_sessions")
      .withIndex("by_user_phase_expired", (q) => q.eq("user_id", userId).eq("phase", "expired"))
      .order("desc")
      .take(100);
    const out = [];
    for (const row of rows) {
      const conv = await ctx.db.get(row.conversation_id);
      if (!conv) continue;
      out.push({
        conversation_id: row.conversation_id,
        session_id: row.session_id,
        title: conv.title ?? null,
        agent_type: conv.agent_type,
        message_count: conv.message_count,
        expired_at: row.expired_at,
        delete_at: row.delete_at,
      });
    }
    return out;
  },
});

/** The person's temporary sessions the screens draw, one snapshot: those still running their idle clock (`active`), those inside
 *  their day after expiry (`expired`, with what the "Recently expired" view lists) and those that turned permanent on their
 *  own and have a notice to show once (`permanent`, until dismissed). One query for all three, so the store holds one row
 *  per session, whatever its phase, and a Keep or a dismissed notice is the row leaving this answer. The expiry time of an
 *  active row is not here: it is the session's last activity plus the person's idle limit, both of which the client holds. */
export const listTemporary = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const phaseRows = (phase: "active" | "expired", limit: number) =>
      ctx.db.query("temporary_sessions").withIndex("by_user_phase_expired", (q) => q.eq("user_id", userId).eq("phase", phase)).order("desc").take(limit);
    // Only the notices still waiting: every committing session leaves a permanent row of its own (never_temporary, kept), and reading
    // the newest permanent rows would let those hide an older notice. A row written before the index reads the same: its filter below stays.
    const pending = ctx.db.query("temporary_sessions").withIndex("by_user_phase_notice", (q) => q.eq("user_id", userId).eq("phase", "permanent").eq("notice_seen_at", undefined)).order("desc").take(100);
    // The newest Keeps: a Make temporary names the revision its window saw (lib/temporaryPress), so a window holds the revision of the
    // sessions it may mark again. One it does not hold (an older Keep) is told on the first press, and the answer carries the revision.
    const kept = ctx.db.query("temporary_sessions").withIndex("by_user_phase_kept", (q) => q.eq("user_id", userId).eq("phase", "permanent")).order("desc").take(KEPT_FEED);
    const [active, expired, permanent, keptRows] = await Promise.all([phaseRows("active", 200), phaseRows("expired", 100), pending, kept]);
    const out: Record<string, unknown>[] = [];
    for (const row of active) out.push({ _id: String(row.conversation_id), conversation_id: row.conversation_id, phase: "active", created_at: row.created_at, rev: revOf(row) });
    for (const row of expired) {
      const conv = await ctx.db.get(row.conversation_id);
      if (!conv) continue;
      out.push({
        _id: String(row.conversation_id), conversation_id: row.conversation_id, phase: "expired", created_at: row.created_at,
        expired_at: row.expired_at, delete_at: row.delete_at, title: conv.title ?? null, agent_type: conv.agent_type, message_count: conv.message_count, rev: revOf(row),
      });
    }
    for (const row of permanent) {
      if (row.never_temporary || row.notice_seen_at !== undefined) continue;
      out.push({ _id: String(row.conversation_id), conversation_id: row.conversation_id, phase: "permanent", created_at: row.created_at, permanent_reason: row.permanent_reason ?? "other", rev: revOf(row) });
    }
    for (const row of keptRows) {
      if (row.permanent_reason !== "kept") continue;
      out.push({ _id: String(row.conversation_id), conversation_id: row.conversation_id, phase: "kept", created_at: row.created_at, rev: revOf(row) });
    }
    return out;
  },
});

/** What the daemon must never sync up or re-scan, for the person's temporary sessions only: sessions expired (every session
 *  id each ever held, with delete_at, the earliest its delete may start: its local files stay, since an expired session can
 *  still be kept, or held by an agent that is mid-turn) and sessions already deleted (`deleted`: the tombstones a temporary
 *  purge wrote, marked `temporary`, one per id the session held, the only list whose local files may go). A session is advertised as
 *  deleted only once its tombstones are written, and those are written in the pass that also takes the conversation, after
 *  the last check that no agent runs and nothing points at it: a delete that has started but not got there can still end as a kept
 *  session, so it is not listed (the server refuses its re-sync all the same, isDeletedSession). An ordinary delete is not
 *  listed: its transcript stays on disk today, and a daemon that erased it would destroy files nobody asked to.
 *  Paged: a call reads one of two sources (expired, then deleted) at most `limit` rows, and `next` is
 *  the cursor of the following call, null once the last source is read. */
export const temporaryTombstones = query({
  args: { cursor: v.optional(v.string()), limit: v.optional(v.number()), api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    // The daemon has no web session: it reads this with its api token, like every other query it makes. A token that was given and
    // does not verify (revoked, wrong device) is an error and not an empty list: the daemon prunes what a complete list lacks.
    // A plain call with no token and no session still answers empty, as every web caller expects.
    let userId: Id<"users"> | null;
    if (args.api_token) {
      const auth = await verifyApiToken(ctx, args.api_token);
      if (!auth) throw new Error("the api token is not valid");
      userId = auth.userId;
    } else userId = await getAuthUserId(ctx);
    const none = { expired: [] as { session_id: string; delete_at?: number }[], deleted: [] as { session_id: string; deleted_at: number; agent_type?: string; expired_at?: number; last_message_at?: number; last_message_uuid?: string }[], next: null as string | null };
    if (!userId) return none;
    const numItems = Math.max(1, Math.min(args.limit ?? TOMBSTONE_PAGE, TOMBSTONE_PAGE));
    const at: { source: "expired" | "deleted"; cursor: string | null } = args.cursor ? JSON.parse(args.cursor) : { source: "expired", cursor: null };
    if (at.source !== "expired") {
      const page = await ctx.db.query("deleted_sessions").withIndex("by_user_temporary", (q) => q.eq("user_id", userId).eq("temporary", true)).paginate({ cursor: at.cursor, numItems: Math.min(numItems, DELETED_PAGE) });
      // The holder check ran at purge, which misses tombstones written before it and ids linked since (updateSessionId): run it again
      // here, with the same rule. An id another conversation of this person holds or held is not listed, so the daemon neither erases its files nor stops its sync.
      const deleted: { session_id: string; conversation_id?: string; deleted_at: number; agent_type?: string; expired_at?: number; last_message_at?: number; last_message_uuid?: string }[] = [];
      for (const r of page.page) {
        if (!(await idMayBeTombstoned(ctx, userId, r.session_id, r.conversation_id, LIST_HOLDER_READ_CAP))) continue;
        deleted.push({ session_id: r.session_id, ...(r.conversation_id ? { conversation_id: r.conversation_id } : {}), deleted_at: r.deleted_at, ...(r.agent_type ? { agent_type: r.agent_type } : {}), ...(r.expired_at !== undefined ? { expired_at: r.expired_at } : {}), ...(r.last_message_at !== undefined ? { last_message_at: r.last_message_at } : {}), ...(r.last_message_uuid !== undefined ? { last_message_uuid: r.last_message_uuid } : {}) });
      }
      return { ...none, deleted, next: page.isDone ? null : JSON.stringify({ source: "deleted", cursor: page.continueCursor }) };
    }
    const page = await ctx.db.query("temporary_sessions").withIndex("by_user_phase_expired", (q) => q.eq("user_id", userId).eq("phase", "expired")).paginate({ cursor: at.cursor, numItems });
    const expired: { session_id: string; delete_at?: number }[] = [];
    for (const r of page.page) for (const session_id of await sessionIdsHeldBy(ctx, { _id: r.conversation_id, session_id: r.session_id }, r.earlier_session_ids ?? [])) expired.push({ session_id, delete_at: r.delete_at });
    return { ...none, expired, next: JSON.stringify(page.isDone ? { source: "deleted", cursor: null } : { source: "expired", cursor: page.continueCursor }) };
  },
});

/** Whether a session's scheduled delete has to wait: never when its person asked for the delete, always when the setting
 *  cannot be read, and else when its records are being kept. */
const deleteWaits = async (ctx: { db: any }, kept: Set<string> | null, row: Doc<"temporary_sessions">) =>
  !row.delete_requested && (!kept || (await sessionKept(ctx, kept, row)));

/** Whether a session's records are being kept, by the workspace it ran in (lib/temporarySessions ranIn). This decides what stays
 *  stored, never who may read it. A conversation row already gone left its workspace on the row; one that left none may be
 *  anybody's, so its rest stays while any workspace is listed. */
async function sessionKept(ctx: { db: any }, kept: Set<string>, row: Doc<"temporary_sessions">): Promise<boolean> {
  if (!kept.size) return false;
  const conv: Doc<"conversations"> | null = await ctx.db.get(row.conversation_id);
  const workspace = conv ? ranIn(conv, row) : row.ran_in;
  return workspace === undefined || kept.has(workspace);
}

/** Sets the workspaces whose replaced Vault values and expired temporary sessions are being kept: the whole list each time,
 *  as `team:<id>` or `user:<id>`, [] to switch it off. */
export const setKeptWorkspaces = internalMutation({
  args: { workspaces: v.array(v.string()) },
  handler: async (ctx, args) => {
    for (const key of args.workspaces) {
      const of = workspaceKeyParts(ctx, key);
      if (!of || !(await ctx.db.get(of.id as Id<"teams"> | Id<"users">))) throw new Error("One of the workspaces does not exist; nothing was changed");
    }
    await setKeptList(ctx, KEPT_WORKSPACES_KEY, args.workspaces);
    return { workspaces: new Set(args.workspaces).size };
  },
});

/** The sweep, one page at a time: expire idle active sessions, then schedule the purge of those past their day, then
 *  of those whose delete already started and lost its chain. Every page is its own mutation and schedules the next
 *  with its cursor, so no transaction spans the rows. `bound` is the clock the whole sweep reads: a page boundary
 *  must not move it, or a row that came due between two pages would be read by one and skipped by the next. */
export const sweepTemporary = internalMutation({
  args: {
    phase: v.optional(v.union(v.literal("active"), v.literal("expired"), v.literal("deleting"))),
    cursor: v.optional(v.union(v.string(), v.null())),
    bound: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const phase = args.phase ?? "active";
    const now = args.bound ?? Date.now();
    const page = await ctx.db
      .query("temporary_sessions")
      .withIndex("by_phase_delete_at", (q) => (phase === "expired" ? q.eq("phase", "expired").lte("delete_at", now) : q.eq("phase", phase)))
      .paginate({ cursor: args.cursor ?? null, numItems: SWEEP_PAGE });
    const counts = { expired: 0, permanent: 0, busy: 0, purging: 0 };
    // Expiring a session deletes nothing, so it goes on whatever is being kept.
    const kept = phase === "active" ? new Set<string>() : await keptWorkspaces(ctx, "the temporary session sweep, a person's own requests aside,");
    for (const row of page.page) {
      if (phase === "active") {
        const outcome = await expireTemporary(ctx, row, now);
        if (outcome === "expired") counts.expired++;
        else if (outcome === "permanent") counts.permanent++;
        else if (outcome === "busy") counts.busy++;
      } else if ((row.purge_lease_until ?? 0) <= Date.now() && !(await deleteWaits(ctx, kept, row))) {
        // A row whose purge chain is still running (or waits on a busy agent) holds a lease: not scheduled twice.
        await ctx.db.patch(row._id, { purge_lease_until: Date.now() + PURGE_LEASE_MS });
        await ctx.scheduler.runAfter(0, internal.sessionDelete.purgeTemporary, { row_id: row._id });
        counts.purging++;
      }
    }
    const next = phase === "active" ? "expired" : phase === "expired" ? "deleting" : null;
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.sessionDelete.sweepTemporary, { phase, cursor: page.continueCursor, bound: now });
    else if (next) await ctx.scheduler.runAfter(0, internal.sessionDelete.sweepTemporary, { phase: next, bound: now });
    return counts;
  },
});

/** Delete one expired session's rows once its day is up, a budgeted pass at a time. The sweep leases the row before it
 *  schedules the first pass, and each pass schedules the next, so a cron that runs mid-purge finds the
 *  lease and leaves the row alone; a chain that died (a pass that threw) is picked up when its lease runs out. */
export const purgeTemporary = internalMutation({
  args: { row_id: v.id("temporary_sessions") },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.row_id);
    if (!row || (row.phase !== "expired" && row.phase !== "deleting")) return { status: "skipped" as const };
    if (row.phase === "expired" && (row.delete_at ?? 0) > Date.now()) return { status: "skipped" as const };
    // Asked at every pass, so a chain that was running when the setting changed stops too. The sweep starts it again later.
    const kept = await keptWorkspaces(ctx, "the delete of a temporary session, a person's own request aside,");
    if (await deleteWaits(ctx, kept, row)) return { status: "kept" as const };
    const requested = !!row.delete_requested && (!kept || (await sessionKept(ctx, kept, row))) && !!(await ctx.db.get(row.conversation_id));
    const status = await deleteTemporarySessionRows(ctx, row, { left: TEMPORARY_PURGE_BUDGET });
    if (requested && !(await ctx.db.get(row.conversation_id))) noteRequestedSessionDelete(!!kept);
    if (status === "more") {
      await ctx.db.patch(row._id, { purge_lease_until: Date.now() + PURGE_LEASE_MS });
      await ctx.scheduler.runAfter(0, internal.sessionDelete.purgeTemporary, args);
    } else if (status === "busy") {
      // The agent runs: look again after the lease, not at every cron tick.
      await ctx.db.patch(row._id, { purge_lease_until: Date.now() + PURGE_LEASE_MS });
    } else if (status === "permanent") {
      await ctx.db.patch(row._id, { purge_lease_until: undefined });
    }
    return { status };
  },
});
