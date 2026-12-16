// The Threads inbox: every conversation the caller is part of, across chat
// threads, session comment threads and task comment streams, newest activity
// first, with per-thread unread. One table (thread_reads), one query, one
// kind registry: each kind says how to re-check access, count unread, find
// its newest stamp, load the rows a card renders, and preview the last reply.
//
// Scope is (user, team_id) and team_id is optional: absence is the personal
// inbox, a value of its own, never a fallback to some default team. This is
// why nothing here goes through chat's resolveTeamForRead — a person with no
// team still has comments and tasks.
//
// Access is re-checked per row, never trusted from the row: comments and
// tasks have no leave event, and chat membership changes under the rows. A
// row that fails is dropped silently, and the badge counts only rows that
// pass.

import { mutation, query } from "./functions";
import type { ListMinePayload, ThreadInboxEntry, ThreadRead } from "./threadsTypes";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { getAuthenticatedUserId } from "./pendingMessages";
import { isLiveVoiceRow, isSilentAgentRow } from "@codecast/shared/chat";
import { parseCommentThreadRootKey } from "@codecast/shared/comments";
import { plainPreview } from "./chatText";
import {
  authorsFor,
  readChannel,
  requireCaller,
  threadSummariesFor,
} from "./chat";
import { THREAD_UNREAD_SCAN, threadUnreadFor } from "./lib/chatReadState";
import { isInCommentThread } from "./comments";
import { listConversationComments } from "./commentStore";
import type { ConversationComment } from "./lib/conversationCommentRows";
import { canAccessConversation, canAccessTask } from "./lib/access";
import { attachCommentSessionInfo } from "./lib/commentSessionInfo";
import { decisionThreadKind } from "./decisionThread";
import {
  THREAD_BADGE_SCAN,
  agentCommentLevelOf,
  dropThreadRead,
  taskCommentAuthorKind,
  taskCommentIsForYou,
  taskCommentIsNews,
  postedByFlowStep,
  taskThreadMembership,
  threadKindValidator,
  type ThreadKind,
} from "./threadReads";
import {
  type ReadCtx,
  type PageCache,
  newPageCache,
  memo,
  userFor,
  displayName,
  THREAD_PAYLOAD_ROWS,
  capped,
  type ThreadKindResolver,
  namesViewer,
  waitsOnViewer,
} from "./threadKit";
import { codeKind, pageDiscussionTeams, pageKind } from "./threadPageCodeKinds";

// ── chat ────────────────────────────────────────────────────────────────────

function chatRootId(row: ThreadRead): Id<"chat_messages"> {
  return row.root_key as Id<"chat_messages">;
}

async function chatRoot(ctx: ReadCtx, row: ThreadRead, cache: PageCache) {
  return await memo(cache.roots, row.root_key, () => ctx.db.get(chatRootId(row)));
}

// The newest visible reply: a tombstone or a silent placeholder at the head
// must not blank the preview.
async function newestChatReply(ctx: ReadCtx, rootId: Id<"chat_messages">) {
  const rows = await ctx.db
    .query("chat_messages")
    .withIndex("by_thread_created", (q: any) => q.eq("thread_root_id", rootId))
    .order("desc")
    .take(4);
  return rows.find((r) => !r.deleted_at && !isSilentAgentRow(r)) ?? null;
}

const chatKind: ThreadKindResolver = {
  async access(ctx, userId, row, cache) {
    // A deleted root still heads its thread (the replies remain), so it
    // renders as the tombstone it is. Only a missing root — a hard purge —
    // drops the entry. Access comes from the channel, not the row: leaving a
    // private room or the team silently removes its threads. Archived rooms
    // leave with it, like the rail.
    const root = await chatRoot(ctx, row, cache);
    if (!root) return false;
    const channelId = row.channel_id ?? root.channel_id;
    const channel = await memo(cache.channels, String(channelId), () => readChannel(ctx, userId, channelId));
    return !!channel && !channel.archived_at;
  },
  async unread(ctx, userId, row) {
    return await threadUnreadFor(ctx, userId, chatRootId(row), row.last_read_at);
  },
  async newestAt(ctx, row) {
    // The newest reply's OWN stamp, not last_activity_at. A visible agent
    // error row is a reply the reader sees and the unread count counts, but it
    // never moves the activity mark (no notification fans out for it) — a mark
    // clamped to activity could never clear past it.
    const newest = await ctx.db
      .query("chat_messages")
      .withIndex("by_thread_created", (q: any) => q.eq("thread_root_id", chatRootId(row)))
      .order("desc")
      .first();
    return newest?.created_at ?? 0;
  },
  async load(ctx, _userId, row, cache, payload) {
    const root = await chatRoot(ctx, row, cache);
    if (root) payload.chat.roots.push(root);
  },
  async forYou(ctx, userId, row, cache) {
    const root = await chatRoot(ctx, row, cache);
    if (!root) return false;
    const channelId = row.channel_id ?? root.channel_id;
    const channel = await memo(cache.channels, String(channelId), () => readChannel(ctx, userId, channelId));
    const unread = (await ctx.db
      .query("chat_messages")
      .withIndex("by_thread_created", (q: any) => q.eq("thread_root_id", root._id).gt("created_at", row.last_read_at))
      .take(THREAD_UNREAD_SCAN))
      .filter((r) => !r.deleted_at && !isSilentAgentRow(r) && !isLiveVoiceRow(r) && String(r.user_id) !== String(userId));
    if (!unread.length) return false;
    if (channel?.kind === "dm") return true;
    const bots = new Set<string>();
    for (const r of unread) if ((await userFor(ctx, cache, r.user_id))?.is_bot) bots.add(String(r.user_id));
    return waitsOnViewer(ctx, cache, userId, unread, {
      isAgent: (r) => r.author_kind === "agent" || bots.has(String(r.user_id)),
      // An agent replying under the viewer's own root answers them.
      answersViewer: (r) => String(root.user_id) === String(userId)
        || (r.mentions ?? []).some((m) => String(m) === String(userId)),
      text: (r) => r.content,
    });
  },
  async preview(ctx, _userId, row, cache) {
    const newest = await newestChatReply(ctx, chatRootId(row));
    if (!newest) return null;
    return {
      _id: String(newest._id),
      user_id: String(newest.user_id),
      author_kind: newest.author_kind ?? "user",
      author_name: displayName(await userFor(ctx, cache, newest.user_id)),
      created_at: newest.created_at,
      preview: plainPreview(newest.content, 160),
    };
  },
};

// ── comment ─────────────────────────────────────────────────────────────────

function commentConversationId(row: ThreadRead): Id<"conversations"> {
  return row.conversation_id ?? (parseCommentThreadRootKey(row.root_key).conversationId as Id<"conversations">);
}

async function commentThread(ctx: ReadCtx, row: ThreadRead, cache: PageCache): Promise<ConversationComment[]> {
  return await memo(cache.commentThreads, row.root_key, async () => {
    const conversationId = commentConversationId(row);
    const anchor = {
      message_id: row.message_id,
      file_path: row.file_path,
      line_number: row.line_number,
    };
    // Read the conversation's comments ONCE and filter per anchor, so N
    // anchored threads cost one collect, not N.
    const all = await memo(cache.conversationComments, String(conversationId), () =>
      listConversationComments(ctx, conversationId));
    return all
      .filter((c) => isInCommentThread(c, anchor))
      .sort((a, b) => a.created_at - b.created_at || String(a._id).localeCompare(String(b._id)));
  });
}

/** An unfinished agent placeholder is not a reply yet: it neither counts nor
 *  previews. Once it lands (done, or error) it reads as another person's. */
function isLandedComment(c: ConversationComment): boolean {
  return c.agent_status !== "thinking" && c.agent_status !== "streaming";
}

function isOthersComment(c: ConversationComment, userId: Id<"users">): boolean {
  // An agent row carries the asker's user_id; the answer is still news to
  // the asker, so it counts as someone else's reply.
  return c.author_kind === "agent" || String(c.user_id) !== String(userId);
}

const commentKind: ThreadKindResolver = {
  async access(ctx, userId, row, cache) {
    const id = commentConversationId(row);
    const conversation = await memo(cache.conversations, String(id), () => ctx.db.get(id));
    return !!conversation && (await canAccessConversation(ctx, userId, conversation));
  },
  async unread(ctx, userId, row, cache) {
    const rows = await commentThread(ctx, row, cache);
    const counted = rows.filter((c) =>
      c.created_at > row.last_read_at && isLandedComment(c) && isOthersComment(c, userId)).length;
    return capped(counted);
  },
  async forYou(ctx, userId, row, cache) {
    const rows = await commentThread(ctx, row, cache);
    const unread = rows.filter((c) =>
      c.created_at > row.last_read_at && isLandedComment(c) && isOthersComment(c, userId));
    return waitsOnViewer(ctx, cache, userId, unread, {
      isAgent: (c) => c.author_kind === "agent",
      // An agent row carries the asker's user_id: it answers them.
      answersViewer: (c) => String(c.user_id) === String(userId),
      text: (c) => c.content,
    });
  },
  async newestAt(ctx, row, cache) {
    const rows = await commentThread(ctx, row, cache);
    let newest = 0;
    for (const c of rows) if (isLandedComment(c) && c.created_at > newest) newest = c.created_at;
    return newest;
  },
  async load(ctx, _userId, row, cache, payload) {
    const rows = (await commentThread(ctx, row, cache)).slice(-THREAD_PAYLOAD_ROWS);
    for (const comment of rows) {
      const user = await userFor(ctx, cache, comment.user_id);
      payload.comments.push({
        ...comment,
        user: {
          _id: user?._id,
          name: user?.name,
          github_username: user?.github_username,
          github_avatar_url: user?.github_avatar_url,
        },
      });
    }
  },
  async preview(ctx, _userId, row, cache) {
    const rows = await commentThread(ctx, row, cache);
    const newest = [...rows].reverse().find(isLandedComment);
    if (!newest) return null;
    return {
      _id: String(newest._id),
      user_id: String(newest.user_id),
      author_kind: newest.author_kind ?? "user",
      author_name: displayName(await userFor(ctx, cache, newest.user_id)),
      created_at: newest.created_at,
      preview: plainPreview(newest.content, 160),
    };
  },
};

// ── task ────────────────────────────────────────────────────────────────────

function taskId(row: ThreadRead): Id<"tasks"> {
  return row.task_id ?? (row.root_key as Id<"tasks">);
}

async function taskFor(ctx: ReadCtx, row: ThreadRead, cache: PageCache) {
  return await memo(cache.tasks, row.root_key, () => ctx.db.get(taskId(row)));
}

/** The newest THREAD_PAYLOAD_ROWS comments, newest first. */
async function taskCommentsFor(ctx: ReadCtx, row: ThreadRead, cache: PageCache): Promise<Doc<"task_comments">[]> {
  return await memo(cache.taskComments, row.root_key, () =>
    ctx.db
      .query("task_comments")
      .withIndex("by_task_created", (q: any) => q.eq("task_id", taskId(row)))
      .order("desc")
      .take(THREAD_PAYLOAD_ROWS));
}

/** Did the viewer write in this thread themself? A task comment carries
 *  author_user_id only for a person's own act (never an agent's), so this is
 *  the durable trace of a touchThread actor row. */
async function viewerCommentedOnTask(ctx: ReadCtx, userId: Id<"users">, taskId: Id<"tasks">): Promise<boolean> {
  const own = await ctx.db
    .query("task_comments")
    .withIndex("by_task_created", (q: any) => q.eq("task_id", taskId))
    .filter((q: any) => q.eq(q.field("author_user_id"), userId))
    .first();
  return !!own;
}

/** Whether one task comment is news for the viewer (threadReads.
 *  taskCommentIsNews): the reader's own level, the author's kind, and
 *  whether the text names them. */
async function taskCommentNewsFor(
  ctx: ReadCtx,
  cache: PageCache,
  userId: Id<"users">,
  c: Doc<"task_comments">,
): Promise<boolean> {
  const author = taskCommentAuthorKind(c, await userFor(ctx, cache, c.author_user_id), userId);
  const mentioned = author === "agent" && (await namesViewer(ctx, cache, userId, c.text));
  const fromFlowStep = author === "agent" && (await postedByFlowStep(ctx, c, (id) => memo(cache.conversations, String(id), () => ctx.db.get(id))));
  return taskCommentIsNews(c, author, agentCommentLevelOf(await userFor(ctx, cache, userId)), mentioned, fromFlowStep);
}

/** The task comments past the viewer's mark, oldest first. */
async function unreadTaskComments(ctx: ReadCtx, row: ThreadRead): Promise<Doc<"task_comments">[]> {
  return await ctx.db
    .query("task_comments")
    .withIndex("by_task_created", (q: any) =>
      q.eq("task_id", taskId(row)).gt("created_at", row.last_read_at))
    .take(THREAD_UNREAD_SCAN);
}

const taskKind: ThreadKindResolver = {
  // Access is membership, not the task ACL: a row survives only while the
  // viewer is a participant under taskThreadMembership's human-act rule, or
  // wrote in the thread themself (touchThread files the actor even when the
  // rule would not). A mute — a handoff or an explicit unwatch — beats both,
  // including the wrote-in-the-thread backstop. Rows filed under the older
  // identity rule (the owner of every agent task) drop here until the sweep
  // purges them, and stay out whatever an old client files.
  async access(ctx, userId, row, cache) {
    const task = await taskFor(ctx, row, cache);
    if (!task || !(await canAccessTask(ctx, userId, task))) return false;
    const membership = await memo(cache.taskMembership, row.root_key, () => taskThreadMembership(ctx, task));
    if (membership.muted.has(String(userId))) return false;
    if (membership.participants.some((id) => String(id) === String(userId))) return true;
    return await viewerCommentedOnTask(ctx, userId, task._id);
  },
  async unread(ctx, userId, row, cache) {
    let counted = 0;
    for (const c of await unreadTaskComments(ctx, row)) if (await taskCommentNewsFor(ctx, cache, userId, c)) counted++;
    return capped(counted);
  },
  async forYou(ctx, userId, row, cache) {
    for (const c of await unreadTaskComments(ctx, row)) {
      const author = taskCommentAuthorKind(c, await userFor(ctx, cache, c.author_user_id), userId);
      if (author === "self") continue;
      if (taskCommentIsForYou(author, await namesViewer(ctx, cache, userId, c.text))) return true;
    }
    return false;
  },
  async newestAt(ctx, row, cache) {
    return (await taskCommentsFor(ctx, row, cache))[0]?.created_at ?? 0;
  },
  async load(ctx, userId, row, cache, payload) {
    const task = await taskFor(ctx, row, cache);
    if (!task) return;
    const comments = await attachCommentSessionInfo(ctx, [...(await taskCommentsFor(ctx, row, cache))].reverse(), userId);
    payload.tasks.push({ ...task, comments });
  },
  async preview(ctx, userId, row, cache) {
    // Newest first. The row previews the newest UNREAD reply that is news for
    // the viewer — an agent's progress notes after a teammate's question must
    // not hide the question — else the newest reply at all.
    const comments = await taskCommentsFor(ctx, row, cache);
    let newest: Doc<"task_comments"> | undefined;
    for (const c of comments) {
      if (c.created_at <= row.last_read_at) break;
      if (await taskCommentNewsFor(ctx, cache, userId, c)) { newest = c; break; }
    }
    newest ??= comments[0];
    if (!newest) return null;
    const user = await userFor(ctx, cache, newest.author_user_id);
    const kind = taskCommentAuthorKind(newest, user, userId);
    const [withSession] = await attachCommentSessionInfo(ctx, [newest], userId);
    return {
      _id: String(newest._id),
      user_id: newest.author_user_id ? String(newest.author_user_id) : undefined,
      author_kind: kind === "agent" ? "agent" : "user",
      author_name: displayName(user) ?? newest.author,
      session_title: withSession.session_info?.title ?? undefined,
      created_at: newest.created_at,
      preview: plainPreview(newest.text, 160),
    };
  },
};

const THREAD_KINDS: Record<ThreadKind, ThreadKindResolver> = {
  chat: chatKind,
  comment: commentKind,
  task: taskKind,
  page: pageKind,
  code: codeKind,
  // A decision's team thread (decisionThread.ts).
  decision: decisionThreadKind as ThreadKindResolver,
};

// ── Queries ─────────────────────────────────────────────────────────────────

function scopeQuery(ctx: ReadCtx, userId: Id<"users">, teamId: Id<"teams"> | undefined) {
  // eq("team_id", undefined) is the personal inbox: rows with no team.
  return ctx.db
    .query("thread_reads")
    .withIndex("by_user_team_activity", (q: any) => q.eq("user_id", userId).eq("team_id", teamId))
    .order("desc");
}

/** Published pages have no routing team (artifacts are personal property), so
 *  their rows live in the personal scope. A team-scoped read carries along
 *  those of the viewer's newest personal PAGE rows whose discussion involves
 *  someone from that team (pageDiscussionTeams); a page only the viewer and
 *  anonymous readers touched stays personal. Discussions are few, so a
 *  bounded take instead of a second cursor. */
const PERSONAL_PAGE_CARRY = 20;
async function personalPageRows(ctx: ReadCtx, userId: Id<"users">, teamId: Id<"teams"> | undefined, cache: PageCache): Promise<ThreadRead[]> {
  if (!teamId) return [];
  const personal = await scopeQuery(ctx, userId, undefined).take(THREAD_BADGE_SCAN);
  const out: ThreadRead[] = [];
  for (const row of personal.filter((r) => r.kind === "page").slice(0, PERSONAL_PAGE_CARRY)) {
    if ((await pageDiscussionTeams(ctx, userId, row, cache)).includes(String(teamId))) out.push(row);
  }
  return out;
}

export const listMine = query({
  args: {
    api_token: v.optional(v.string()),
    team_id: v.optional(v.id("teams")),
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
    // Sent by web clients from Oct 24 to Nov 3 2026; every client now reads
    // the same comments, so it changes nothing.
    comments_from_review: v.optional(v.boolean()),
    // Threads' "Show older unread": page the unread rows older than this
    // (the first page's older_unread.floor, below which its scan stopped),
    // leaving out any whose activity is nothing this viewer counts.
    older_than: v.optional(v.number()),
  },
  handler: async (ctx, args) => listThreads(ctx, args, true),
});

// The rows of listMine's first page and its older_unread, built by the same
// code, without the payload the Threads page draws (on one account 431 of
// 457 KB). The web sync host subscribes it app-wide so the sidebar badge
// counts live rows on every page; the page itself subscribes listMine.
export const listMineRows = query({
  args: {
    api_token: v.optional(v.string()),
    team_id: v.optional(v.id("teams")),
  },
  handler: async (ctx, args) => {
    const { entries, has_more, older_unread } = await listThreads(ctx, args, false);
    return { entries, has_more, older_unread };
  },
});

async function listThreads(
  ctx: ReadCtx,
  args: { api_token?: string; team_id?: Id<"teams">; cursor?: string; limit?: number; older_than?: number },
  withPayload: boolean,
) {
  const payload: ListMinePayload = {
    chat: { roots: [], threads: [], authors: [] },
    comments: [],
    tasks: [],
    pages: [],
    codeComments: [],
  };
  const empty = {
    entries: [] as ThreadInboxEntry[],
    payload,
    has_more: false,
    next_cursor: null as string | null,
    older_unread: undefined as OlderUnread | undefined,
  };
  const userId = await getAuthenticatedUserId(ctx as any, args.api_token);
  if (!userId) return empty;

  const limit = Math.min(Math.max(args.limit ?? 30, 1), 50);
  const olderThan = args.older_than;
  const rows = olderThan === undefined
    ? scopeQuery(ctx, userId, args.team_id)
    : ctx.db
        .query("thread_reads")
        .withIndex("by_user_team_activity", (q: any) => q.eq("user_id", userId).eq("team_id", args.team_id).lt("last_activity_at", olderThan))
        .order("desc")
        .filter((q: any) => q.gt(q.field("last_activity_at"), q.field("last_read_at")));
  const page = await rows.paginate({ numItems: limit, cursor: args.cursor ?? null });
  // The first answer is the newest page plus its older_unread; every later
  // one is a page below it (a cursor, or the older unread pages).
  const first = !args.cursor && olderThan === undefined;

  // Personal page rows ride the FIRST team-scoped page only (they have no
  // cursor of their own), newest first like everything else.
  const cache = newPageCache();
  const carried = first ? await personalPageRows(ctx, userId, args.team_id, cache) : [];

  const out = withPayload ? payload : null;
  const entries: ThreadInboxEntry[] = [];
  for (const row of [...carried, ...page.page]) {
    const kind = THREAD_KINDS[row.kind];
    if (!kind || !(await kind.access(ctx, userId, row, cache))) continue;
    if (olderThan !== undefined && (await kind.unread(ctx, userId, row, cache)).unread === 0) continue;
    entries.push(await entryFor(ctx, userId, row, kind, cache, out));
  }
  // The first page also carries every unread row the badge scan reaches
  // below it. The client's badge counts the rows it holds, so a row read on
  // another device or revoked must reach it; it clears what is not named
  // here, down to `floor` (0 when the scan saw every row).
  let older_unread: OlderUnread | undefined;
  if (first) {
    const onPage = new Set(page.page.map((r) => String(r._id)));
    const scan = await scopeQuery(ctx, userId, args.team_id).take(THREAD_BADGE_SCAN);
    older_unread = { entries: [], floor: scan.length < THREAD_BADGE_SCAN ? 0 : scan[scan.length - 1].last_activity_at };
    for (const row of scan) {
      if (onPage.has(String(row._id)) || row.last_activity_at <= row.last_read_at) continue;
      const kind = THREAD_KINDS[row.kind];
      if (!kind || !(await kind.access(ctx, userId, row, cache))) continue;
      if ((await kind.unread(ctx, userId, row, cache)).unread === 0) continue;
      older_unread.entries.push(await entryFor(ctx, userId, row, kind, cache, out));
    }
  }
  if (withPayload) {
    payload.chat.threads = await threadSummariesFor(ctx, payload.chat.roots);
    payload.chat.authors = await authorsFor(ctx, payload.chat.roots);
  }
  return {
    entries,
    payload,
    has_more: !page.isDone,
    next_cursor: page.isDone ? null : page.continueCursor,
    older_unread,
  };
}

type OlderUnread = { entries: ThreadInboxEntry[]; floor: number };

/** One thread row as a Threads entry, with its kind's payload loaded into
 *  `payload` unless that is null. */
async function entryFor(
  ctx: ReadCtx,
  userId: Id<"users">,
  row: ThreadRead,
  kind: ThreadKindResolver,
  cache: PageCache,
  payload: ListMinePayload | null,
): Promise<ThreadInboxEntry> {
  const { unread, unread_capped } = await kind.unread(ctx, userId, row, cache);
  if (payload) await kind.load(ctx, userId, row, cache, payload);
  return {
    _id: `${row.kind}:${row.root_key}`,
    kind: row.kind,
    root_key: row.root_key,
    team_id: row.team_id,
    channel_id: row.channel_id,
    conversation_id: row.conversation_id,
    task_id: row.task_id,
    artifact_id: row.artifact_id,
    message_id: row.message_id,
    file_path: row.file_path,
    line_number: row.line_number,
    repository: row.repository,
    ref: row.ref,
    pull_request_id: row.pull_request_id,
    decision_id: row.decision_id,
    title: kind.title ? await kind.title(ctx, row, cache) : undefined,
    ...(kind.facts ? await kind.facts(ctx, row, cache) : {}),
    last_activity_at: row.last_activity_at,
    last_read_at: row.last_read_at,
    updated_at: row.updated_at,
    unread,
    unread_capped,
    for_you: unread > 0 && !!kind.forYou && (await kind.forYou(ctx, userId, row, cache)),
    last_reply: await kind.preview(ctx, userId, row, cache),
    ...(row.kind === "page" ? { page_teams: await pageDiscussionTeams(ctx, userId, row, cache) } : {}),
  };
}

// The old web badge, kept only for tabs opened before web counted its own
// Threads list (useThreadUnread); delete it once those have reloaded
// (ct-112537). It counts the threads that wait on the viewer (forYou) over a
// bounded scan of the newest-activity rows.
export const unreadCount = query({
  args: {
    api_token: v.optional(v.string()),
    team_id: v.optional(v.id("teams")),
    // Sent by web clients from Oct 24 to Nov 3 2026; every client now reads
    // the same comments, so it changes nothing.
    comments_from_review: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx as any, args.api_token);
    if (!userId) return 0;
    return (await countForYou(ctx, userId, [
      ...(await personalPageRows(ctx, userId, args.team_id, newPageCache())),
      ...(await scopeQuery(ctx, userId, args.team_id).take(THREAD_BADGE_SCAN)),
    ])).count;
  },
});

/** How many of these thread rows the counted rule keeps, and the newest
 *  such row's activity stamp (the switcher's dot compares it with the
 *  viewer's last visit). Callers pass a bounded scan of the newest-activity
 *  rows, so a deep unread tail shows a floor, never a lie. */
async function countRows(
  ctx: ReadCtx,
  userId: Id<"users">,
  rows: ThreadRead[],
  counts: (kind: ThreadKindResolver, row: ThreadRead, cache: PageCache) => Promise<boolean>,
): Promise<{ count: number; newest_at: number }> {
  const cache = newPageCache();
  let count = 0;
  let newest_at = 0;
  for (const row of rows) {
    // A kind this deployment does not know yet (mid-rollout) is skipped,
    // never a crash that blanks the badge.
    const kind = THREAD_KINDS[row.kind];
    if (!kind) continue;
    if (row.last_activity_at <= row.last_read_at) continue;
    if (!(await kind.access(ctx, userId, row, cache))) continue;
    // Activity past the mark is the cheap test; the kind's own count is
    // the honest one — a task row moved by an agent's notes under an
    // older rule holds nothing the reader's level counts.
    if ((await kind.unread(ctx, userId, row, cache)).unread === 0) continue;
    if (!(await counts(kind, row, cache))) continue;
    count++;
    newest_at = Math.max(newest_at, row.last_activity_at);
  }
  return { count, newest_at };
}

async function countForYou(ctx: ReadCtx, userId: Id<"users">, rows: ThreadRead[]) {
  return countRows(ctx, userId, rows, async (kind, row, cache) => !!kind.forYou && (await kind.forYou(ctx, userId, row, cache)));
}

/** The web Threads badge's rule (lib/threadCards unreadByChip over
 *  serverCards): every unread thread Threads lists, which leaves out a
 *  decision's thread until it is settled and holds people's words
 *  (decisionThreadOnThreads), and one whose newest reply is the viewer's own. */
async function countUnread(ctx: ReadCtx, userId: Id<"users">, rows: ThreadRead[]) {
  return countRows(ctx, userId, rows, async (kind, row, cache) => {
    if (row.kind === "decision") {
      const facts: { decision_open?: boolean; has_talk?: boolean } = kind.facts ? await kind.facts(ctx, row, cache) : {};
      if (facts.decision_open !== false || facts.has_talk !== true) return false;
    }
    const last = await kind.preview(ctx, userId, row, cache);
    return !(last && last.author_kind !== "agent" && String(last.user_id ?? "") === String(userId));
  });
}

// The workspace switcher's badges: unread threads in the workspaces not on
// screen, counted by the web Threads badge's rule (countUnread), each counted
// once, under the workspace it lives in, with the newest one's stamp so the
// client can tell what arrived since its last visit
// (clientState.ui.workspace_seen_at).
// The active workspace is skipped (the sidebar badge counts it), and so are the
// personal page rows a team view carries: they are already on screen there,
// and they belong to no team, so no team badge counts them. Only workspaces
// with unread come back.
export const unreadByWorkspace = query({
  args: {
    api_token: v.optional(v.string()),
    // The workspace on screen: a team id, or "personal".
    active: v.optional(v.union(v.id("teams"), v.literal("personal"))),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx as any, args.api_token);
    if (!userId) return [];
    const memberships = await ctx.db
      .query("team_memberships")
      .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
      .collect();
    const workspaces: Array<Id<"teams"> | undefined> = [undefined, ...memberships.map((m) => m.team_id)];
    const out: Array<{ team_id: string | null; count: number; newest_at: number }> = [];
    for (const teamId of workspaces) {
      if ((teamId ?? "personal") === args.active) continue;
      let rows = await scopeQuery(ctx, userId, teamId).take(THREAD_BADGE_SCAN);
      if (!teamId && args.active !== undefined && args.active !== "personal") {
        // The page discussions the team on screen carries are counted there.
        const onScreen = new Set((await personalPageRows(ctx, userId, args.active, newPageCache())).map((r) => String(r._id)));
        rows = rows.filter((r) => !onScreen.has(String(r._id)));
      }
      const { count, newest_at } = await countUnread(ctx, userId, rows);
      if (count > 0) out.push({ team_id: teamId ? String(teamId) : null, count, newest_at });
    }
    return out;
  },
});

// ── Mutations ───────────────────────────────────────────────────────────────

/** Move one row's mark to its newest activity: max(last_activity_at, the
 *  kind's newest counted stamp), forward only. Returns the mark written. */
async function clampRead(ctx: MutationCtx, row: ThreadRead, cache: PageCache, now: number): Promise<number> {
  const readAt = Math.max(row.last_activity_at, await THREAD_KINDS[row.kind].newestAt(ctx, row, cache));
  if (row.last_read_at < readAt) await ctx.db.patch(row._id, { last_read_at: readAt, updated_at: now });
  return Math.max(row.last_read_at, readAt);
}

// The caller's own mark on one thread. No access gate: the row only exists
// because they participated, and moving one's own mark reveals nothing.
export const markRead = mutation({
  args: {
    api_token: v.optional(v.string()),
    kind: threadKindValidator,
    root_key: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await requireCaller(ctx, args.api_token);
    const row = await ctx.db
      .query("thread_reads")
      .withIndex("by_user_kind_root", (q: any) =>
        q.eq("user_id", userId).eq("kind", args.kind).eq("root_key", args.root_key))
      .first();
    if (!row) return { kind: args.kind, root_key: args.root_key, last_read_at: null };
    const last_read_at = await clampRead(ctx, row, newPageCache(), Date.now());
    return { kind: args.kind, root_key: args.root_key, last_read_at };
  },
});

// One sweep for the "Mark all read" affordance, scoped like the page it sits
// on: the (user, team) inbox, optionally narrowed to one kind (one chip).
export const markAllRead = mutation({
  args: {
    api_token: v.optional(v.string()),
    team_id: v.optional(v.id("teams")),
    kind: v.optional(threadKindValidator),
  },
  handler: async (ctx, args) => {
    const userId = await requireCaller(ctx, args.api_token);
    const cache = newPageCache();
    const rows = [
      // The carried personal page rows are part of the view being swept.
      ...(!args.kind || args.kind === "page" ? await personalPageRows(ctx, userId, args.team_id, cache) : []),
      ...(await scopeQuery(ctx, userId, args.team_id).take(THREAD_BADGE_SCAN)),
    ];
    const now = Date.now();
    let marked = 0;
    for (const row of rows) {
      if (args.kind && row.kind !== args.kind) continue;
      if (!THREAD_KINDS[row.kind]) continue;
      const before = row.last_read_at;
      if ((await clampRead(ctx, row, cache, now)) > before) marked++;
    }
    return { marked };
  },
});

// One card's "done": the caller archives their own follow of a thread. The
// row leaves the inbox now; the next qualifying reply files a fresh one
// (touchThread), so this is triage, not an unfollow — a task handoff
// (assigning it to someone else) is the durable exit. No access gate, like
// markRead: dropping one's own row reveals nothing.
export const dismiss = mutation({
  args: {
    api_token: v.optional(v.string()),
    kind: threadKindValidator,
    root_key: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await requireCaller(ctx, args.api_token);
    const dropped = await dropThreadRead(ctx, userId, args.kind, args.root_key);
    return { kind: args.kind, root_key: args.root_key, dropped };
  },
});
