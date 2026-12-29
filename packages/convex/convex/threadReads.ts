// thread_reads: one row per (user, thread) across every threaded system. This
// module owns the rows' write rules and nothing else: it never imports chat,
// comments, tasks or threads, so each of those can call it without a cycle.
//
// The rules, once. A thread appears in someone's inbox when a VISIBLE reply
// lands and they are a participant (the caller resolves who that is). The
// writer's own row reads as read; everyone pulled in starts unread. Every
// mark moves forward only: an out-of-order write must never resurrect replies
// already seen. Bots never get a row: an anchor has no inbox.

import { internalMutation } from "./functions";
import { v } from "convex/values";
import { isConversationComment } from "./lib/conversationCommentRows";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { isSilentAgentRow } from "@codecast/shared/chat";
import { commentThreadRootKey } from "@codecast/shared/comments";
import { isHumanOrigin } from "@codecast/shared/tasks";
import { isRunLog } from "@codecast/shared/contracts";

export const THREAD_KIND_NAMES = ["chat", "comment", "task", "page", "code", "decision"] as const;
export type ThreadKind = (typeof THREAD_KIND_NAMES)[number];
export const threadKindValidator = v.union(
  v.literal("chat"),
  v.literal("comment"),
  v.literal("task"),
  v.literal("page"),
  v.literal("code"),
  v.literal("decision"),
);

/** How many participants one touch may file. A thread with more readers than
 *  this is a channel, not a thread. */
export const THREAD_PARTICIPANT_CAP = 200;

/** How many rows the badge and the "mark all read" sweep scan. Far above any
 *  real inbox's unread tail; a person with more is shown a floor, not a lie. */
export const THREAD_BADGE_SCAN = 200;

type ReadCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;

// ── Agent comments on tasks: which ones reach a person ──────────────────────
//
// A session posts to a task under its owner's token, and the board is the
// audience for most of what it writes: started, reproduced, rebased, shipped.
// Filing every such line in a person's inbox buries the few lines that are
// addressed to them. So an agent's comment is news for a person only when it
// asks something of a person — a blocker, or a review (a handoff, a verdict)
// — or names them with an @mention. A person's comment is news for everyone
// but its writer, always. The level is the reader's own setting
// (notification_preferences.task_agent_comments); the rule above is the
// default. The same predicate decides the write (which rows a comment files
// or moves) and the read (what counts as unread), so the badge, the page and
// the row never disagree.

export type AgentCommentLevel = "all" | "needs_person" | "none";
export const DEFAULT_AGENT_COMMENT_LEVEL: AgentCommentLevel = "needs_person";
export const agentCommentLevelValidator = v.union(
  v.literal("all"),
  v.literal("needs_person"),
  v.literal("none"),
);

/** The comment types an agent posts when a person has to act. */
const NEEDS_PERSON_TYPES: ReadonlySet<string> = new Set(["blocker", "review"]);

export function agentCommentLevelOf(
  user: { notification_preferences?: { task_agent_comments?: AgentCommentLevel } } | null | undefined,
): AgentCommentLevel {
  return user?.notification_preferences?.task_agent_comments ?? DEFAULT_AGENT_COMMENT_LEVEL;
}

/** Who wrote a task comment, as one reader sees it: themself, another
 *  person, or an agent. A row with no author_user_id is an agent's or the
 *  system's; a bot user's row (an anchor, a role's standing session) is an
 *  agent's too. */
export type TaskCommentAuthorKind = "self" | "person" | "agent";

export function taskCommentAuthorKind(
  comment: { author_user_id?: Id<"users"> },
  author: { is_bot?: boolean } | null | undefined,
  viewerId: Id<"users">,
): TaskCommentAuthorKind {
  if (!comment.author_user_id || author?.is_bot) return "agent";
  return String(comment.author_user_id) === String(viewerId) ? "self" : "person";
}

export function taskCommentIsNews(
  comment: { comment_type?: string },
  author: TaskCommentAuthorKind,
  level: AgentCommentLevel,
  mentioned: boolean,
  fromFlowStep = false,
): boolean {
  if (author === "self") return false;
  if (author === "person") return true;
  if (mentioned) return true;
  if (level === "all") return true;
  if (level === "none") return false;
  // A flow's steps (critique, review, build) report to the flow and post as
  // reviews: under the default level they are the task's record, not news.
  // The run's own voice (its log: a machine death, a --to-owner ask) still is.
  if (fromFlowStep) return false;
  return NEEDS_PERSON_TYPES.has(comment.comment_type ?? "note");
}

/** Whether a task comment was posted by a flow step: a station session,
 *  which hangs under its run's log (stations carry no run stamp of their
 *  own). Read from the sessions, so comments posted before this rule existed
 *  follow it too. */
export async function postedByFlowStep(
  ctx: { db: QueryCtx["db"] },
  comment: { conversation_id?: Id<"conversations"> },
  load: (id: Id<"conversations">) => Promise<Doc<"conversations"> | null> = (id) => ctx.db.get(id),
): Promise<boolean> {
  if (!comment.conversation_id) return false;
  const session = await load(comment.conversation_id);
  if (!session?.parent_conversation_id) return false;
  const parent = await load(session.parent_conversation_id);
  return !!parent && isRunLog(parent);
}

/** Whether one task comment waits on the viewer (the Threads count): a
 *  person writing, or an agent naming them. An agent's blocker or review is
 *  news under the default level but asks no one in particular (handoffs and
 *  verdicts post as reviews); an ask that needs this person is a decision,
 *  counted on the Decisions badge, or names them. */
export function taskCommentIsForYou(author: TaskCommentAuthorKind, mentioned: boolean): boolean {
  if (author === "self") return false;
  return author === "person" || mentioned;
}

export type ThreadRefs = {
  channel_id?: Id<"chat_channels">;
  conversation_id?: Id<"conversations">;
  task_id?: Id<"tasks">;
  artifact_id?: Id<"artifacts">;
  message_id?: Id<"messages">;
  file_path?: string;
  line_number?: number;
  // Code comment anchor (code kind only): the repository and the ref the
  // thread hangs on, and the pull request when the ref is one's head.
  repository?: string;
  ref?: string;
  pull_request_id?: Id<"pull_requests">;
  // Decision kind only: the session decision the thread hangs on.
  decision_id?: Id<"session_decisions">;
};

export type TouchThreadOptions = {
  kind: ThreadKind;
  rootKey: string;
  /** The entity's routing team; undefined is the personal inbox. */
  teamId?: Id<"teams">;
  refs: ThreadRefs;
  /** Already resolved by the caller. Deduped, bots skipped, capped inside. */
  participants: Id<"users">[];
  /** The writer: their row reads as read. Undefined for agent and system
   *  posts, so everyone starts unread. */
  actorId?: Id<"users">;
  /** The landing row's stamp; becomes every participant's last_activity_at. */
  activityAt: number;
};

async function findRow(
  ctx: ReadCtx,
  userId: Id<"users">,
  kind: ThreadKind,
  rootKey: string,
): Promise<Doc<"thread_reads"> | null> {
  return await ctx.db
    .query("thread_reads")
    .withIndex("by_user_kind_root", (q: any) =>
      q.eq("user_id", userId).eq("kind", kind).eq("root_key", rootKey))
    .first();
}

// The one write path. Insert with the given marks; on an existing row move
// both marks forward only. touchThread, the copy and the backfill all reduce
// to this, so "never lower a mark" is enforced in exactly one place.
async function upsertThreadRead(
  ctx: MutationCtx,
  opts: {
    userId: Id<"users">;
    kind: ThreadKind;
    rootKey: string;
    teamId?: Id<"teams">;
    refs: ThreadRefs;
    activityAt: number;
    readAt: number;
  },
): Promise<void> {
  const now = Date.now();
  const existing = await findRow(ctx, opts.userId, opts.kind, opts.rootKey);
  if (!existing) {
    await ctx.db.insert("thread_reads", {
      user_id: opts.userId,
      kind: opts.kind,
      root_key: opts.rootKey,
      team_id: opts.teamId,
      last_activity_at: opts.activityAt,
      last_read_at: opts.readAt,
      updated_at: now,
      ...opts.refs,
    });
    return;
  }
  const patch: Record<string, unknown> = {};
  if (opts.activityAt > existing.last_activity_at) patch.last_activity_at = opts.activityAt;
  if (opts.readAt > existing.last_read_at) patch.last_read_at = opts.readAt;
  if (Object.keys(patch).length === 0) return;
  await ctx.db.patch(existing._id, { ...patch, updated_at: now });
}

// A per-call memo of "is this a real person": the same author repeats across
// a page of rows, and a bot must never get a row.
function personCheck(ctx: ReadCtx) {
  const cache = new Map<string, boolean>();
  return async (userId: Id<"users">): Promise<boolean> => {
    const key = String(userId);
    if (!cache.has(key)) {
      const user = await ctx.db.get(userId);
      cache.set(key, !!user && !user.is_bot);
    }
    return cache.get(key)!;
  };
}

function dedupe(ids: Array<Id<"users"> | undefined | null>, cap = THREAD_PARTICIPANT_CAP): Id<"users">[] {
  const seen = new Set<string>();
  const out: Id<"users">[] = [];
  for (const id of ids) {
    if (!id) continue;
    const key = String(id);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(id);
    if (out.length >= cap) break;
  }
  return out;
}

/** A visible reply landed: file the thread for every participant. */
export async function touchThread(ctx: MutationCtx, opts: TouchThreadOptions): Promise<void> {
  const isPerson = personCheck(ctx);
  for (const userId of dedupe([...opts.participants, opts.actorId])) {
    if (!(await isPerson(userId))) continue;
    const isActor = String(opts.actorId) === String(userId);
    await upsertThreadRead(ctx, {
      userId,
      kind: opts.kind,
      rootKey: opts.rootKey,
      teamId: opts.teamId,
      refs: opts.refs,
      activityAt: opts.activityAt,
      // A participant pulled in by this reply starts with the whole thread
      // unread; the author starts read.
      readAt: isActor ? opts.activityAt : 0,
    });
  }
}

/** One person's follow of one thread, for a dismiss or a handoff: the row
 *  leaves their inbox now; the next qualifying touch files a fresh one. */
export async function dropThreadRead(
  ctx: MutationCtx,
  userId: Id<"users">,
  kind: ThreadKind,
  rootKey: string,
): Promise<boolean> {
  const row = await findRow(ctx, userId, kind, rootKey);
  if (!row) return false;
  await ctx.db.delete(row._id);
  return true;
}

/** Every follow of one thread, for a hard purge of the entity. */
export async function purgeThread(ctx: MutationCtx, kind: ThreadKind, rootKey: string): Promise<number> {
  const rows = await ctx.db
    .query("thread_reads")
    .withIndex("by_kind_root", (q: any) => q.eq("kind", kind).eq("root_key", rootKey))
    .collect();
  for (const row of rows) await ctx.db.delete(row._id);
  return rows.length;
}

/** Every follow in one channel, for a channel purge. No caller yet: chat has
 *  archiveChannel but no hard delete. Kept with the by_channel index it pairs
 *  with, for the day one exists. */
export async function purgeChannelThreads(ctx: MutationCtx, channelId: Id<"chat_channels">): Promise<number> {
  const rows = await ctx.db
    .query("thread_reads")
    .withIndex("by_channel", (q: any) => q.eq("channel_id", channelId))
    .collect();
  for (const row of rows) await ctx.db.delete(row._id);
  return rows.length;
}

/** One member's follows in one team (all kinds), or only those in one channel
 *  when `channelId` is given. Called when they leave the team or the room: the
 *  badge scan counts rows without re-reading access, so a leftover follow
 *  would keep a room they cannot see ticking their badge. */
export async function purgeUserTeam(
  ctx: MutationCtx,
  userId: Id<"users">,
  teamId: Id<"teams">,
  channelId?: Id<"chat_channels">,
): Promise<number> {
  const rows = await ctx.db
    .query("thread_reads")
    .withIndex("by_user_team_activity", (q: any) => q.eq("user_id", userId).eq("team_id", teamId))
    .collect();
  let count = 0;
  for (const row of rows) {
    if (channelId && String(row.channel_id) !== String(channelId)) continue;
    await ctx.db.delete(row._id);
    count++;
  }
  // How far they read in those rooms' threads goes with the follows.
  const views = await ctx.db
    .query("chat_thread_views")
    .withIndex("by_user_channel", (q: any) =>
      channelId ? q.eq("user_id", userId).eq("channel_id", channelId) : q.eq("user_id", userId))
    .collect();
  for (const view of views) {
    if (String(view.team_id) === String(teamId)) await ctx.db.delete(view._id);
  }
  return count;
}

// ── Migration and backfill ──────────────────────────────────────────────────
//
// Every mutation below is paged and reschedules itself, and every row it
// writes goes through the forward-only upsert, so each can be re-run safely
// and a live touch that lands mid-run is never lowered.

const MIGRATION_PAGE = 400;

// Seeds thread_reads from existing history, one page of source rows at a
// time. Every seeded row starts READ (last_read_at = last_activity_at): the
// feature's arrival must not hand everyone months of phantom unread.
export const backfillThreadReads = internalMutation({
  args: { kind: threadKindValidator, cursor: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const isPerson = personCheck(ctx);
    const seed = async (
      userIds: Array<Id<"users"> | undefined | null>,
      opts: { kind: ThreadKind; rootKey: string; teamId?: Id<"teams">; refs: ThreadRefs; at: number },
    ) => {
      for (const userId of dedupe(userIds)) {
        if (!(await isPerson(userId))) continue;
        await upsertThreadRead(ctx, {
          userId,
          kind: opts.kind,
          rootKey: opts.rootKey,
          teamId: opts.teamId,
          refs: opts.refs,
          activityAt: opts.at,
          readAt: opts.at,
        });
      }
    };

    let scanned = 0;
    let isDone = true;
    let continueCursor = "";

    if (args.kind === "chat") {
      const page = await ctx.db
        .query("chat_messages")
        .paginate({ numItems: MIGRATION_PAGE, cursor: args.cursor ?? null });
      const rootCache = new Map<string, Doc<"chat_messages"> | null>();
      for (const row of page.page) {
        if (!row.thread_root_id || row.deleted_at || isSilentAgentRow(row)) continue;
        const rootKey = String(row.thread_root_id);
        if (!rootCache.has(rootKey)) rootCache.set(rootKey, await ctx.db.get(row.thread_root_id));
        const root = rootCache.get(rootKey);
        if (!root) continue;
        await seed([row.user_id, root.user_id], {
          kind: "chat",
          rootKey,
          teamId: row.team_id,
          refs: { channel_id: row.channel_id },
          at: row.created_at,
        });
      }
      ({ isDone, continueCursor } = page);
      scanned = page.page.length;
    } else if (args.kind === "comment") {
      // Conversation comments live in review_comments (commentStore).
      const page = await ctx.db
        .query("review_comments")
        .withIndex("by_creation_time")
        .paginate({ numItems: MIGRATION_PAGE, cursor: args.cursor ?? null });
      const conversationCache = new Map<string, Doc<"conversations"> | null>();
      for (const row of page.page) {
        if (!isConversationComment(row) || !row.conversation_id) continue;
        // An unfinished agent placeholder is not a reply yet.
        if (row.agent_status === "thinking" || row.agent_status === "streaming") continue;
        const convKey = String(row.conversation_id);
        if (!conversationCache.has(convKey)) {
          conversationCache.set(convKey, await ctx.db.get(row.conversation_id));
        }
        const conversation = conversationCache.get(convKey);
        if (!conversation) continue;
        await seed([row.author_user_id, conversation.user_id], {
          kind: "comment",
          rootKey: commentThreadRootKey(convKey, row),
          teamId: conversation.team_id,
          refs: {
            conversation_id: row.conversation_id,
            message_id: row.message_id,
            file_path: row.file_path,
            line_number: row.line_number,
          },
          at: row.created_at,
        });
      }
      ({ isDone, continueCursor } = page);
      scanned = page.page.length;
    } else if (args.kind === "page") {
      const page = await ctx.db
        .query("artifact_comments")
        .paginate({ numItems: MIGRATION_PAGE, cursor: args.cursor ?? null });
      const artifactCache = new Map<string, { artifact: Doc<"artifacts">; participants: Id<"users">[] } | null>();
      for (const row of page.page) {
        const artifactKey = String(row.artifact_id);
        if (!artifactCache.has(artifactKey)) {
          const artifact = await ctx.db.get(row.artifact_id);
          artifactCache.set(artifactKey, artifact
            ? { artifact, participants: await pageThreadParticipants(ctx, artifact) }
            : null);
        }
        const entry = artifactCache.get(artifactKey);
        if (!entry) continue;
        await seed(entry.participants, {
          kind: "page",
          rootKey: artifactKey,
          refs: { artifact_id: entry.artifact._id },
          at: row.created_at,
        });
      }
      ({ isDone, continueCursor } = page);
      scanned = page.page.length;
    } else {
      const page = await ctx.db
        .query("task_comments")
        .paginate({ numItems: MIGRATION_PAGE, cursor: args.cursor ?? null });
      const taskCache = new Map<string, { task: Doc<"tasks">; participants: Id<"users">[] } | null>();
      for (const row of page.page) {
        const taskKey = String(row.task_id);
        if (!taskCache.has(taskKey)) {
          const task = await ctx.db.get(row.task_id);
          taskCache.set(taskKey, task
            ? { task, participants: await taskThreadParticipants(ctx, task) }
            : null);
        }
        const entry = taskCache.get(taskKey);
        if (!entry) continue;
        await seed(entry.participants, {
          kind: "task",
          rootKey: taskKey,
          teamId: entry.task.team_id,
          refs: { task_id: entry.task._id },
          at: row.created_at,
        });
      }
      ({ isDone, continueCursor } = page);
      scanned = page.page.length;
    }

    if (!isDone) {
      await ctx.scheduler.runAfter(0, internal.threadReads.backfillThreadReads, {
        kind: args.kind,
        cursor: continueCursor,
      });
    }
    return { scanned, done: isDone };
  },
});

/** The task fields membership is decided from. */
export type TaskThreadMembershipTask = Pick<Doc<"tasks">, "_id" | "user_id" | "assignee" | "source" | "promoted">;

/** A task a person is expected to read on its own: filed by a person (human
 *  or meeting origin; an absent source was stamped human at create) or
 *  promoted to the human board. Identity alone enrolls only on these. */
export function isHumanTask(task: Pick<Doc<"tasks">, "source" | "promoted">): boolean {
  return isHumanOrigin({ source: task.source ?? "human" }) || !!task.promoted;
}

/** Who a task's comment stream reaches. Membership is earned by a HUMAN act,
 *  never by identity: agents work under their owner's token, so the owner's
 *  name on a task (creator, or assignee through an agent's `cast task start`)
 *  is not attention directed at the owner.
 *
 *  - the owner: when the task is a human task, or their creator subscription
 *    was written by a human act (via human);
 *  - commenters: via human, or a legacy row (no via) on a human task;
 *  - mentioned: always (a mention is attention AT a person, whoever typed it);
 *  - the assignee (the task field or an assignee subscription): when they are
 *    not the owner, or the task is a human task, or their assignee row is via
 *    human. An agent's self-claim for its owner on an agent task is none of
 *    these.
 *
 *  Muted subscriptions grant nothing — and a muted row is also a DENY on the
 *  identity legs (owner, assignee field), which never read subscriptions to
 *  enroll: it is the durable "handed off / not following" marker a handoff or
 *  an explicit unwatch writes, cleared only by re-engagement (ensureSubscribed).
 *  Shared by the live touch in tasks.ts, the backfill above and the inbox
 *  resolver's defense in threads.ts. */
export type TaskThreadMembership = {
  participants: Id<"users">[];
  /** Users whose mute overrides every leg, including the resolver's own
   *  wrote-in-the-thread backstop. */
  muted: Set<string>;
};

export async function taskThreadMembership(
  ctx: ReadCtx,
  task: TaskThreadMembershipTask,
  // The task's subscription rows, when the caller already holds them — the
  // retroactive sweep passes rows with a simulated `via` so a dry run answers
  // for the post-stamp world without writing anything.
  preloadedSubscriptions?: Doc<"entity_subscriptions">[],
): Promise<TaskThreadMembership> {
  const rows = preloadedSubscriptions ?? await ctx.db
    .query("entity_subscriptions")
    .withIndex("by_entity", (q: any) => q.eq("entity_type", "task").eq("entity_id", String(task._id)))
    .collect();
  const muted = new Set(rows.filter((s) => s.muted).map((s) => String(s.user_id)));
  const subscriptions = rows.filter((s) => !s.muted);
  const humanTask = isHumanTask(task);
  const owner = String(task.user_id);
  const hasHumanRow = (userId: Id<"users">, reason: string) =>
    subscriptions.some((s) => String(s.user_id) === String(userId) && s.reason === reason && s.via === "human");

  const members: Array<Id<"users"> | null> = [];
  if (humanTask || hasHumanRow(task.user_id, "creator")) members.push(task.user_id);
  for (const s of subscriptions) {
    if (s.reason === "mentioned") members.push(s.user_id);
    else if (s.reason === "commenter" && (s.via === "human" || (!s.via && humanTask))) members.push(s.user_id);
  }
  // An assignee is a user id or an agent label ("agent:codex"): only an id
  // that names a user row is a participant. normalizeId never throws.
  const assigneeField = task.assignee ? ctx.db.normalizeId("users", task.assignee) : null;
  const assignees = dedupe([assigneeField, ...subscriptions.filter((s) => s.reason === "assignee").map((s) => s.user_id)]);
  for (const assignee of assignees) {
    if (String(assignee) !== owner || humanTask || hasHumanRow(assignee, "assignee")) members.push(assignee);
  }
  return { participants: dedupe(members).filter((id) => !muted.has(String(id))), muted };
}

export async function taskThreadParticipants(
  ctx: ReadCtx,
  task: TaskThreadMembershipTask,
  preloadedSubscriptions?: Doc<"entity_subscriptions">[],
): Promise<Id<"users">[]> {
  return (await taskThreadMembership(ctx, task, preloadedSubscriptions)).participants;
}

/** Who a published page's discussion reaches: its owner and every commenter
 *  with a verified account (anonymous names have no inbox). Shared by the
 *  live touch in artifacts.ts and the backfill above. */
export async function pageThreadParticipants(
  ctx: ReadCtx,
  artifact: Pick<Doc<"artifacts">, "_id" | "user_id">,
): Promise<Id<"users">[]> {
  const comments = await ctx.db
    .query("artifact_comments")
    .withIndex("by_artifact", (q: any) => q.eq("artifact_id", artifact._id))
    .collect();
  return dedupe([artifact.user_id, ...comments.map((c) => c.author_user_id)]);
}
