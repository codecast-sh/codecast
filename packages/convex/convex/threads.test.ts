import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { commentRow, storedComments } from "./testComments";
import { sendMessage } from "./chat";
import { addComment as addConversationComment, mirrorAgentReply } from "./comments";
import { addComment as cliAddTaskComment, webAddComment } from "./tasks";
import {
  backfillThreadReads,
  purgeUserTeam,
  taskThreadParticipants,
  touchThread,
} from "./threadReads";
import { dismiss, listMineRows, markAllRead, markRead, mineStamp } from "./threads";
import { ALICE, BOB, CAROL, BOT, TEAM, CHANNEL, CONVERSATION, PERSONAL_CONVERSATION, TASK, TOKEN, users, conversation, context, call, as, rows, rowOf, inbox, forYouCount } from "./testThreads";

// Every write stamps Date.now(); a monotonic clock keeps "after the mark"
// honest when two writes land inside one millisecond.
const realNow = Date.now;
let tick = 1_000_000;
beforeAll(() => { Date.now = () => ++tick; });
afterAll(() => { Date.now = realNow; });

describe("touch per kind", () => {
  test("a chat reply files the thread as kind chat, keyed by the root", async () => {
    const ctx = await context(ALICE);
    const root = await call(sendMessage, ctx, { channel_id: CHANNEL, content: "question" });
    await call(sendMessage, as(ctx, BOB), { channel_id: CHANNEL, content: "answer", thread_root_id: root.message_id });
    const view = await inbox(ctx);
    expect(view.entries.length).toBe(1);
    expect(view.entries[0]).toMatchObject({
      _id: `chat:${root.message_id}`,
      kind: "chat",
      root_key: String(root.message_id),
      channel_id: CHANNEL,
      team_id: TEAM,
      unread: 1,
    });
    // The room rides on the entry: a card from a team not on screen has no
    // rail to name it from.
    expect(view.entries[0].room).toEqual({ name: "general", team_id: TEAM });
    expect(view.entries[0].last_reply.preview).toBe("answer");
    expect(view.entries[0].last_reply.author_name).toBe("Bob");
    expect(view.payload.chat.roots[0].content).toBe("question");
    expect(view.payload.chat.threads[0].reply_count).toBe(1);
    // The bot never gets a row.
    expect(rowOf(ctx, BOT, "chat")).toBeUndefined();
  });

  test("a comment files its anchor thread for the owner; the commenter's copy is read", async () => {
    const ctx = await context(ALICE);
    const bob = as(ctx, BOB);
    await call(addConversationComment, bob, { conversation_id: CONVERSATION, content: "looks off" });
    const alice = await inbox(ctx);
    expect(alice.entries.length).toBe(1);
    expect(alice.entries[0]).toMatchObject({
      _id: `comment:${CONVERSATION}:global`,
      kind: "comment",
      conversation_id: CONVERSATION,
      team_id: TEAM,
      unread: 1,
    });
    expect(alice.entries[0].last_reply.preview).toBe("looks off");
    expect(alice.payload.comments[0]).toMatchObject({ content: "looks off", user: { name: "Bob" } });
    expect((await inbox(bob)).entries[0].unread).toBe(0);
    // A message anchor is its own thread.
    ctx.db._tables.messages.push({ _id: "messages_1", conversation_id: CONVERSATION, role: "assistant", content: "hi", timestamp: 1 });
    await call(addConversationComment, bob, { conversation_id: CONVERSATION, content: "on this line", message_id: "messages_1" });
    const again = await inbox(ctx);
    expect(again.entries.map((e: any) => e._id)).toEqual([
      `comment:${CONVERSATION}:msg:messages_1`,
      `comment:${CONVERSATION}:global`,
    ]);
    expect(again.entries[0].message_id).toBe("messages_1");
  });

  test("a mention in a comment starts following the thread", async () => {
    const ctx = await context(ALICE);
    await call(addConversationComment, as(ctx, BOB), { conversation_id: CONVERSATION, content: "ask @carol" });
    const carol = await inbox(as(ctx, CAROL));
    expect(carol.entries.length).toBe(1);
    expect(carol.entries[0].unread).toBe(1);
  });

  test("the agent's landed answer has no actor: the asker sees it unread, stamped at landing", async () => {
    const forkId = "conversation-fork" as any;
    const ctx = await context(ALICE, {
      conversations: [
        conversation(CONVERSATION),
        conversation(forkId, {
          comment_fork_parent: CONVERSATION,
          comment_fork_comment_id: "comment-agent",
          comment_fork_prompt_at: 5,
        }),
      ],
      review_comments: [commentRow({
        _id: "comment-agent",
        conversation_id: CONVERSATION,
        user_id: ALICE,
        content: "",
        created_at: 1,
        author_kind: "agent",
        agent_status: "thinking",
        fork_conversation_id: forkId,
      })],
      messages: [{ _id: "message-reply", conversation_id: forkId, role: "assistant", content: "The answer", timestamp: 10 }],
    });
    // The placeholder alone files nothing.
    expect((await inbox(ctx)).entries).toEqual([]);
    await call(mirrorAgentReply, ctx, { fork_conversation_id: forkId });
    const comment = storedComments(ctx.db)[0];
    expect(comment.agent_status).toBe("done");
    expect(comment.created_at).toBeGreaterThan(1);
    const view = await inbox(ctx);
    expect(view.entries.length).toBe(1);
    // Alice's own user_id is on the row, but it is the agent's reply: news,
    // and it answers her ask, so it waits on her.
    expect(view.entries[0]).toMatchObject({ unread: 1, for_you: true });
    expect(view.entries[0].last_activity_at).toBe(comment.created_at);
    expect(view.entries[0].last_reply).toMatchObject({ author_kind: "agent", preview: "The answer" });
  });

  test("a task comment files the task for its creator and assignee; the writer's copy is read", async () => {
    const ctx = await context(ALICE);
    await call(webAddComment, as(ctx, BOB), { short_id: "ct-1", text: "started on it" });
    const alice = await inbox(ctx);
    expect(alice.entries.length).toBe(1);
    expect(alice.entries[0]).toMatchObject({ _id: `task:${TASK}`, kind: "task", task_id: TASK, team_id: TEAM, unread: 1 });
    expect(alice.entries[0].last_reply).toMatchObject({ author_name: "Bob", author_kind: "user", preview: "started on it" });
    expect(alice.payload.tasks[0]).toMatchObject({ _id: TASK, short_id: "ct-1" });
    expect(alice.payload.tasks[0].comments[0]).toMatchObject({ text: "started on it", author_user_id: BOB });
    expect((await inbox(as(ctx, BOB))).entries[0].unread).toBe(0);
  });

  test("a CLI task comment by hand is the writer's; one from inside a session is an agent's", async () => {
    const ctx = await context(null);
    await call(cliAddTaskComment, ctx, { api_token: TOKEN, short_id: "ct-1", text: "by hand" });
    expect((await inbox(as(ctx, ALICE))).entries[0].unread).toBe(0);
    expect(ctx.db._tables.task_comments[0].author_user_id).toBe(ALICE);

    // An agent's note is the board's: Alice's row does not move. Its blocker
    // asks something of a person, so it does — as an agent's, under the
    // session's title, never as Alice's own words.
    await call(cliAddTaskComment, ctx, {
      api_token: TOKEN, short_id: "ct-1", text: "from a session", conversation_id: "sess-personal",
    });
    expect(ctx.db._tables.task_comments[1].author_user_id).toBeUndefined();
    expect((await inbox(as(ctx, ALICE))).entries[0].unread).toBe(0);
    await call(cliAddTaskComment, ctx, {
      api_token: TOKEN, short_id: "ct-1", text: "need a key", comment_type: "blocker", conversation_id: "sess-personal",
    });
    const view = await inbox(as(ctx, ALICE));
    expect(view.entries[0].unread).toBe(1);
    expect(view.entries[0].last_reply).toMatchObject({ author_kind: "agent", author_name: "Alice", preview: "need a key" });
  });

  describe("agent comments reach a person only when they need one", () => {
    const agentPost = (ctx: any, text: string, comment_type?: string) =>
      call(cliAddTaskComment, ctx, { api_token: TOKEN, short_id: "ct-1", text, comment_type, conversation_id: "sess-personal" });
    const setLevel = (ctx: any, userId: string, level: string) => {
      const user = ctx.db._tables.users.find((u: any) => u._id === userId);
      user.notification_preferences = { ...(user.notification_preferences ?? {}), task_agent_comments: level };
    };

    test("progress and notes file nobody; a blocker or a review files every follower", async () => {
      const ctx = await context(null);
      await agentPost(ctx, "started", "progress");
      await agentPost(ctx, "rebased");
      expect(rows(ctx).filter((r) => r.kind === "task")).toHaveLength(0);
      await agentPost(ctx, "handing off", "review");
      expect(rowOf(ctx, ALICE, "task")).toBeTruthy();
      expect(rowOf(ctx, BOB, "task")).toBeTruthy();
      expect((await inbox(as(ctx, ALICE))).entries[0].unread).toBe(1);
      // Notes landing after the blocker do not add to the count either.
      await agentPost(ctx, "still going", "progress");
      expect((await inbox(as(ctx, ALICE))).entries[0].unread).toBe(1);
    });

    test("the reader's level: all files every agent comment, none files no agent comment", async () => {
      const ctx = await context(null);
      setLevel(ctx, ALICE, "all");
      setLevel(ctx, BOB, "none");
      await agentPost(ctx, "started", "progress");
      expect(rowOf(ctx, ALICE, "task")).toBeTruthy();
      expect(rowOf(ctx, BOB, "task")).toBeUndefined();
      await agentPost(ctx, "stuck", "blocker");
      expect(rowOf(ctx, BOB, "task")).toBeUndefined();
      expect((await inbox(as(ctx, ALICE))).entries[0].unread).toBe(2);
    });

    test("an @mention reaches the named person whatever their level, and starts their follow", async () => {
      const ctx = await context(null);
      setLevel(ctx, CAROL, "none");
      await agentPost(ctx, "@carol can you look?");
      expect(rowOf(ctx, CAROL, "task")).toBeTruthy();
      expect(rowOf(ctx, ALICE, "task")).toBeUndefined();
      expect(ctx._emitted.find((e: any) => e.args.reason === "mentioned")?.args).toMatchObject({ user_id: CAROL, via: "agent" });
      // The unread count agrees with the write: the mention counts, a later note does not.
      ctx.db._tables.entity_subscriptions.push({ _id: "es-carol", user_id: CAROL, entity_type: "task", entity_id: String(TASK), reason: "mentioned", via: "agent", muted: false, created_at: 1 });
      await agentPost(ctx, "working on it", "progress");
      expect((await inbox(as(ctx, CAROL))).entries[0].unread).toBe(1);
    });

    test("a person's comment is news for everyone but its writer, whatever their level", async () => {
      const ctx = await context(ALICE);
      setLevel(ctx, ALICE, "none");
      await call(webAddComment, as(ctx, BOB), { short_id: "ct-1", text: "what do you think?" });
      expect((await inbox(ctx)).entries[0].unread).toBe(1);
      expect((await inbox(as(ctx, BOB))).entries[0].unread).toBe(0);
    });

    test("the preview is the newest unread reply that is news: an agent's notes never hide a teammate's question", async () => {
      const ctx = await context(ALICE);
      await call(webAddComment, as(ctx, BOB), { short_id: "ct-1", text: "which key?" });
      setLevel(ctx, ALICE, "all");
      await agentPost(ctx, "trying the first", "progress");
      setLevel(ctx, ALICE, "needs_person");
      const view = await inbox(ctx);
      expect(view.entries[0].unread).toBe(1);
      expect(view.entries[0].last_reply).toMatchObject({ author_kind: "user", author_name: "Bob", preview: "which key?" });
      // Nothing unread: the newest reply at all, an agent's, named by its session.
      await call(markRead, ctx, { kind: "task", root_key: String(TASK) });
      expect((await inbox(ctx)).entries[0].last_reply).toMatchObject({ author_kind: "agent", preview: "trying the first" });
    });

    test("an agent's notes are activity until one names you; a person's comment always counts", async () => {
      const ctx = await context(ALICE);
      setLevel(ctx, ALICE, "all");
      await agentPost(ctx, "started", "progress");
      expect((await inbox(ctx)).entries[0]).toMatchObject({ unread: 1, for_you: false });
      expect(await forYouCount(ctx)).toBe(0);
      // A handoff posts as a review: news, but it asks no one in particular.
      await agentPost(ctx, "Handoff: done", "review");
      expect((await inbox(ctx)).entries[0]).toMatchObject({ unread: 2, for_you: false });
      await agentPost(ctx, "@alice which key?", "blocker");
      expect((await inbox(ctx)).entries[0]).toMatchObject({ unread: 3, for_you: true });
      expect(await forYouCount(ctx)).toBe(1);
      // The level changed under an already-moved row: the progress note drops
      // out of the unread without a sweep; the review and the blocker stay.
      setLevel(ctx, ALICE, "needs_person");
      expect((await inbox(ctx)).entries[0].unread).toBe(2);
    });
  });

  test("task payloads retain a private Codex author only for viewers who can read the session", async () => {
    const ctx = await context(ALICE, {
      conversations: [conversation(PERSONAL_CONVERSATION, { is_private: true, session_id: "codex-thread", title: "Cast browser routing", agent_type: "codex" })],
    });
    await call(cliAddTaskComment, ctx, {
      api_token: TOKEN, short_id: "ct-1", text: "recovered pairing", author: "Claude", comment_type: "blocker", conversation_id: "codex-thread",
    });
    const ownerComment = (await inbox(ctx)).payload.tasks[0].comments[0];
    expect(ownerComment.session_info).toMatchObject({ _id: PERSONAL_CONVERSATION, title: "Cast browser routing", agent_type: "codex" });
    const memberComment = (await inbox(as(ctx, BOB))).payload.tasks[0].comments[0];
    expect(memberComment.text).toBe("recovered pairing");
    expect(memberComment.session_info).toBeNull();
    expect(memberComment.conversation_id).toBeUndefined();
    expect(ctx._emitted.find((entry: any) => entry.args.event_type === "task_commented")?.args.conversation_id).toBeUndefined();
  });

  test("marks move forward only", async () => {
    const ctx = await context(ALICE);
    const base = { kind: "task" as const, rootKey: String(TASK), teamId: TEAM, refs: { task_id: TASK }, participants: [ALICE, BOB] };
    await touchThread(ctx, { ...base, actorId: BOB, activityAt: 500 });
    await touchThread(ctx, { ...base, actorId: BOB, activityAt: 400 });
    expect(rowOf(ctx, ALICE, "task")).toMatchObject({ last_activity_at: 500, last_read_at: 0 });
    expect(rowOf(ctx, BOB, "task")).toMatchObject({ last_activity_at: 500, last_read_at: 500 });
  });
});

describe("task thread membership: earned by a human act, never by identity", () => {
  const AGENT_TASK = "tasks_agent" as any;
  const HUMAN_TASK = "tasks_human" as any;
  const sub = (_id: string, user_id: any, entity_id: any, reason: string, via?: string) =>
    ({ _id, user_id, entity_type: "task", entity_id: String(entity_id), reason, muted: false, created_at: 1, ...(via ? { via } : {}) });
  const task = (_id: any, extra: Record<string, unknown>) => ({
    _id, short_id: String(_id), title: "t", status: "open", user_id: ALICE, team_id: TEAM,
    workspace: `team:${TEAM}`, created_at: 1, updated_at: 1, ...extra,
  });
  const members = async (ctx: any, id: any) =>
    (await taskThreadParticipants(ctx, ctx.db._tables.tasks.find((t: any) => t._id === id))).sort();

  test("an agent's self-claim for its owner enrolls nobody; the same task filed by a person enrolls the owner", async () => {
    const ctx = await context(ALICE, {
      tasks: [
        task(AGENT_TASK, { source: "agent", assignee: ALICE }),
        task(HUMAN_TASK, { source: "human", assignee: ALICE }),
      ],
      entity_subscriptions: [
        sub("s1", ALICE, AGENT_TASK, "creator", "agent"),
        sub("s2", ALICE, AGENT_TASK, "assignee", "agent"),
        sub("s3", ALICE, HUMAN_TASK, "creator", "human"),
      ],
    });
    expect(await members(ctx, AGENT_TASK)).toEqual([]);
    expect(await members(ctx, HUMAN_TASK)).toEqual([ALICE]);
  });

  test("the owner earns membership through a human act: a creator or assignee row via human on an agent task", async () => {
    const ctx = await context(ALICE, {
      tasks: [task(AGENT_TASK, { source: "plan_mode", assignee: ALICE }), task(HUMAN_TASK, { source: "agent", assignee: ALICE })],
      entity_subscriptions: [
        sub("s1", ALICE, AGENT_TASK, "creator", "human"),
        sub("s2", ALICE, HUMAN_TASK, "creator", "agent"),
        sub("s3", ALICE, HUMAN_TASK, "assignee", "human"),
      ],
    });
    expect(await members(ctx, AGENT_TASK)).toEqual([ALICE]);
    expect(await members(ctx, HUMAN_TASK)).toEqual([ALICE]);
  });

  test("a promoted agent task is a human task: identity enrolls", async () => {
    const ctx = await context(ALICE, {
      tasks: [task(AGENT_TASK, { source: "agent", promoted: true, assignee: ALICE })],
      entity_subscriptions: [sub("s1", ALICE, AGENT_TASK, "creator", "agent")],
    });
    expect(await members(ctx, AGENT_TASK)).toEqual([ALICE]);
  });

  test("an agent task assigned to a different person enrolls that person, not the owner", async () => {
    const ctx = await context(ALICE, {
      tasks: [task(AGENT_TASK, { source: "agent", assignee: BOB })],
      entity_subscriptions: [
        sub("s1", ALICE, AGENT_TASK, "creator", "agent"),
        sub("s2", BOB, AGENT_TASK, "assignee", "agent"),
      ],
    });
    expect(await members(ctx, AGENT_TASK)).toEqual([BOB]);
  });

  test("commenters: via human enrolls, via agent never, a legacy row only on a human task; mentioned always", async () => {
    const ctx = await context(ALICE, {
      tasks: [task(AGENT_TASK, { source: "agent" }), task(HUMAN_TASK, { source: "human" })],
      entity_subscriptions: [
        sub("s1", ALICE, AGENT_TASK, "creator", "agent"),
        sub("s2", BOB, AGENT_TASK, "commenter", "agent"),
        sub("s3", CAROL, AGENT_TASK, "commenter"),
        sub("s4", BOB, HUMAN_TASK, "commenter", "agent"),
        sub("s5", CAROL, HUMAN_TASK, "commenter"),
      ],
    });
    expect(await members(ctx, AGENT_TASK)).toEqual([]);
    expect(await members(ctx, HUMAN_TASK)).toEqual([ALICE, CAROL].sort());

    ctx.db._tables.entity_subscriptions.push(sub("s6", BOB, AGENT_TASK, "commenter", "human"));
    ctx.db._tables.entity_subscriptions.push(sub("s7", CAROL, AGENT_TASK, "mentioned", "agent"));
    expect(await members(ctx, AGENT_TASK)).toEqual([BOB, CAROL].sort());
  });

  test("the inbox drops a row the rule no longer earns, but never the viewer's own touched row", async () => {
    const ctx = await context(ALICE, {
      tasks: [task(AGENT_TASK, { source: "agent", assignee: ALICE })],
      entity_subscriptions: [sub("s1", ALICE, AGENT_TASK, "creator", "agent")],
      task_comments: [
        { _id: "tc-1", task_id: AGENT_TASK, author: "Claude", text: "claimed", comment_type: "note", created_at: 100 },
      ],
    });
    // Filed under the old identity rule: owner of an agent task.
    await touchThread(ctx, {
      kind: "task", rootKey: String(AGENT_TASK), teamId: TEAM, refs: { task_id: AGENT_TASK },
      participants: [ALICE], activityAt: 100,
    });
    expect(rowOf(ctx, ALICE, "task")).toMatchObject({ last_read_at: 0 });
    expect((await inbox(ctx)).entries).toEqual([]);
    expect(await forYouCount(ctx)).toBe(0);

    // Alice writes in the thread by hand: her row is hers to keep. An agent
    // reply after that reaches her as unread.
    await call(webAddComment, ctx, { short_id: String(AGENT_TASK), text: "looks right" });
    expect((await inbox(ctx)).entries.map((e: any) => e._id)).toEqual([`task:${AGENT_TASK}`]);
    ctx.db._tables.entity_subscriptions = ctx.db._tables.entity_subscriptions.filter((s: any) => s.via !== "human");
    expect((await inbox(ctx)).entries.map((e: any) => e._id)).toEqual([`task:${AGENT_TASK}`]);
    expect((await inbox(ctx)).entries[0].unread).toBe(0);
  });

  test("a mute denies every leg: the owner of a human task, the assignee field, and the wrote-in-thread backstop", async () => {
    const mutedSub = (_id: string, user_id: any, entity_id: any) =>
      ({ ...sub(_id, user_id, entity_id, "watching"), muted: true });
    const ctx = await context(ALICE, {
      tasks: [task(HUMAN_TASK, { source: "human", assignee: BOB })],
      entity_subscriptions: [
        mutedSub("s1", ALICE, HUMAN_TASK),
        mutedSub("s2", BOB, HUMAN_TASK),
      ],
      task_comments: [
        // Alice wrote in the thread herself — the backstop that normally keeps
        // a row hers. A handoff mute beats it.
        { _id: "tc-1", task_id: HUMAN_TASK, author: "Alice", author_user_id: ALICE, text: "handing off", comment_type: "note", created_at: 100 },
      ],
    });
    expect(await members(ctx, HUMAN_TASK)).toEqual([]);
    await touchThread(ctx, {
      kind: "task", rootKey: String(HUMAN_TASK), teamId: TEAM, refs: { task_id: HUMAN_TASK },
      participants: [ALICE], activityAt: 100,
    });
    expect((await inbox(ctx)).entries).toEqual([]);
    expect(await forYouCount(ctx)).toBe(0);
  });
});

describe("dismiss", () => {
  test("dismiss archives the caller's row; the next reply files a fresh one", async () => {
    const ctx = await context(ALICE);
    await call(cliAddTaskComment, ctx, { api_token: TOKEN, short_id: "ct-1", text: "status", comment_type: "blocker", conversation_id: "sess-personal" });
    expect(rowOf(ctx, ALICE, "task")).toBeTruthy();

    await call(dismiss, ctx, { kind: "task", root_key: String(TASK) });
    expect(rowOf(ctx, ALICE, "task")).toBeUndefined();
    // Bob's follow is untouched: a dismiss is one person's triage.
    expect(rowOf(ctx, BOB, "task")).toBeTruthy();

    await call(cliAddTaskComment, ctx, { api_token: TOKEN, short_id: "ct-1", text: "more", comment_type: "blocker", conversation_id: "sess-personal" });
    expect(rowOf(ctx, ALICE, "task")).toMatchObject({ last_read_at: 0 });
  });
});

describe("for_you: a person's reply waits on you, an agent's only when it asks", () => {
  test("chat: a bot in someone else's thread is activity until it names you; a person always counts", async () => {
    const ctx = await context(ALICE);
    const bob = as(ctx, BOB);
    const root = await call(sendMessage, bob, { channel_id: CHANNEL, content: "root" });
    await call(sendMessage, ctx, { channel_id: CHANNEL, content: "me too", thread_root_id: root.message_id });
    await call(sendMessage, as(ctx, BOT), { channel_id: CHANNEL, content: "status: 2 of 5", thread_root_id: root.message_id });
    expect((await inbox(ctx)).entries[0]).toMatchObject({ unread: 1, for_you: false });
    expect(await forYouCount(ctx)).toBe(0);
    await call(sendMessage, as(ctx, BOT), { channel_id: CHANNEL, content: "@alice which branch?", thread_root_id: root.message_id });
    expect((await inbox(ctx)).entries[0]).toMatchObject({ unread: 2, for_you: true });
    expect(await forYouCount(ctx)).toBe(1);
    await call(markRead, ctx, { kind: "chat", root_key: String(root.message_id) });
    await call(sendMessage, bob, { channel_id: CHANNEL, content: "thoughts?", thread_root_id: root.message_id });
    expect((await inbox(ctx)).entries[0]).toMatchObject({ unread: 1, for_you: true });
  });

  test("a bot answering under your own root answers you", async () => {
    const ctx = await context(ALICE);
    const root = await call(sendMessage, ctx, { channel_id: CHANNEL, content: "how do I deploy?" });
    await call(sendMessage, as(ctx, BOT), { channel_id: CHANNEL, content: "run deploy.sh", thread_root_id: root.message_id });
    expect((await inbox(ctx)).entries[0]).toMatchObject({ unread: 1, for_you: true });
  });
});

describe("listMine", () => {
  test("a row whose entity the viewer can no longer see is dropped and not counted", async () => {
    const ctx = await context(ALICE);
    const bob = as(ctx, BOB);
    await call(addConversationComment, bob, { conversation_id: CONVERSATION, content: "hey" });
    await call(addConversationComment, as(ctx, ALICE), { conversation_id: CONVERSATION, content: "hey back" });
    expect((await inbox(bob)).entries.length).toBe(1);
    expect(await forYouCount(bob)).toBe(1);
    // Alice locks the conversation private: Bob's row stays, but his inbox
    // and badge no longer show it.
    const conv = ctx.db._tables.conversations.find((c: any) => c._id === CONVERSATION);
    conv.is_private = true;
    conv.team_visibility = undefined;
    expect((await inbox(bob)).entries).toEqual([]);
    expect(await forYouCount(bob)).toBe(0);
    expect(rowOf(ctx, BOB, "comment")).toBeDefined();

    // The same for a task the viewer was taken off.
    await call(webAddComment, as(ctx, ALICE), { short_id: "ct-1", text: "note" });
    expect((await inbox(bob)).entries.map((e: any) => e.kind)).toEqual(["task"]);
    const task = ctx.db._tables.tasks[0];
    task.assignee = undefined;
    task.workspace = `user:${ALICE}`;
    expect((await inbox(bob)).entries).toEqual([]);
  });

  test("a personal thread has no team_id, and the list holds it from any workspace", async () => {
    const ctx = await context(ALICE);
    await call(addConversationComment, ctx, { conversation_id: PERSONAL_CONVERSATION, content: "note to self" });
    expect(rowOf(ctx, ALICE, "comment").team_id).toBeUndefined();
    const ids = [`comment:${PERSONAL_CONVERSATION}:global`];
    expect((await inbox(ctx, {})).entries.map((e: any) => e._id)).toEqual(ids);
    expect(await forYouCount(ctx)).toBe(0);
  });

  test("one list across every workspace: personal and team threads together, counted and swept together", async () => {
    const ctx = await context(ALICE);
    const bob = as(ctx, BOB);
    // A team task thread with news from Bob, and a personal session thread
    // with news from Alice's agent.
    await call(webAddComment, bob, { short_id: "ct-1", text: "which key?" });
    await call(addConversationComment, ctx, { conversation_id: PERSONAL_CONVERSATION, content: "note to self" });
    const team = rowOf(ctx, ALICE, "task");
    const personal = rowOf(ctx, ALICE, "comment");
    const replyAt = Date.now();
    ctx.db._tables.review_comments.push(commentRow({
      _id: "comment-agent-reply", conversation_id: PERSONAL_CONVERSATION, user_id: ALICE, content: "done",
      created_at: replyAt, author_kind: "agent", agent_status: "done",
    }));
    personal.last_activity_at = replyAt;
    expect(team.team_id).toBe(TEAM);
    expect(personal.team_id).toBeUndefined();
    const expected = [`comment:${PERSONAL_CONVERSATION}:global`, `task:${TASK}`].sort();
    const entries = (await inbox(ctx, {})).entries;
    expect(entries.map((e: any) => e._id).sort()).toEqual(expected);
    // Each entry keeps its workspace, for the card's mark.
    expect(entries.find((e: any) => e.kind === "task").team_id).toBe(TEAM);
    expect(entries.find((e: any) => e.kind === "comment").team_id).toBeUndefined();
    // The rows feed the sidebar badge counts is the same list, from anywhere.
    const feed = await call(listMineRows, ctx, {});
    expect(feed.entries.map((e: any) => e._id).sort()).toEqual(expected);
    // The badge counts both workspaces' news.
    expect(await forYouCount(ctx)).toBe(2);
    // A one-workspace sweep (older clients) stays in its workspace...
    await call(markAllRead, ctx, { team_id: TEAM });
    expect(await forYouCount(ctx)).toBe(1);
    expect(personal.last_read_at).toBeLessThan(personal.last_activity_at);
    // ...and the Threads page's sweep takes every workspace.
    await call(markAllRead, ctx, { every_workspace: true });
    expect(personal.last_read_at).toBeGreaterThanOrEqual(personal.last_activity_at);
    expect(await forYouCount(ctx)).toBe(0);
  });

  test("unread rules: own rows never count, agent rows always do, placeholders never do", async () => {
    const ctx = await context(ALICE);
    const bob = as(ctx, BOB);
    await call(addConversationComment, bob, { conversation_id: CONVERSATION, content: "one" });
    await call(addConversationComment, bob, { conversation_id: CONVERSATION, content: "two" });
    expect((await inbox(ctx)).entries[0].unread).toBe(2);
    // Alice replies: posting is reading, and her own row never counts.
    await call(addConversationComment, ctx, { conversation_id: CONVERSATION, content: "three" });
    expect((await inbox(ctx)).entries[0].unread).toBe(0);
    expect((await inbox(bob)).entries[0].unread).toBe(1);
    // A thinking placeholder under Alice's name is not a reply yet.
    ctx.db._tables.comments.push({
      _id: "comment-thinking", conversation_id: CONVERSATION, user_id: ALICE, content: "",
      created_at: Date.now(), author_kind: "agent", agent_status: "thinking",
    });
    expect((await inbox(bob)).entries[0].unread).toBe(1);
    expect((await inbox(ctx)).entries[0].unread).toBe(0);
  });

  test("pages newest activity first with a cursor", async () => {
    const ctx = await context(ALICE);
    const bob = as(ctx, BOB);
    await call(addConversationComment, bob, { conversation_id: CONVERSATION, content: "comment" });
    await call(webAddComment, bob, { short_id: "ct-1", text: "task" });
    const root = await call(sendMessage, ctx, { channel_id: CHANNEL, content: "root" });
    await call(sendMessage, bob, { channel_id: CHANNEL, content: "reply", thread_root_id: root.message_id });
    const first = await inbox(ctx, { limit: 2 });
    expect(first.entries.map((e: any) => e.kind)).toEqual(["chat", "task"]);
    expect(first.has_more).toBe(true);
    const second = await inbox(ctx, { limit: 2, cursor: first.next_cursor });
    expect(second.entries.map((e: any) => e.kind)).toEqual(["comment"]);
    expect(second.has_more).toBe(false);
    expect(await forYouCount(ctx)).toBe(3);
  });

  test("the first page names every unread row below it, so a held row read elsewhere can clear", async () => {
    const ctx = await context(ALICE);
    const bob = as(ctx, BOB);
    await call(addConversationComment, bob, { conversation_id: CONVERSATION, content: "comment" });
    await call(webAddComment, bob, { short_id: "ct-1", text: "task" });
    const root = await call(sendMessage, ctx, { channel_id: CHANNEL, content: "root" });
    await call(sendMessage, bob, { channel_id: CHANNEL, content: "reply", thread_root_id: root.message_id });
    const first = await inbox(ctx, { limit: 1 });
    expect(first.entries.map((e: any) => e.kind)).toEqual(["chat"]);
    expect(first.older_unread.entries.map((e: any) => e.kind)).toEqual(["task", "comment"]);
    // The scan saw every row, so nothing below it is unknown.
    expect(first.older_unread.floor).toBe(0);
    // Read on another device: the next first page no longer names it.
    await call(markRead, ctx, { kind: "comment", root_key: `${CONVERSATION}:global` });
    expect((await inbox(ctx, { limit: 1 })).older_unread.entries.map((e: any) => e.kind)).toEqual(["task"]);
    // Only the first page reconciles; older pages carry none.
    expect((await inbox(ctx, { limit: 1, cursor: first.next_cursor })).older_unread).toBeUndefined();
  });

  // One thread after another, each reading 50 comments for a one-line preview: 10 MB and 1.4 s on a busy account (2027-01-01).
  test("listMineRows previews a long read task thread from its newest comment, and its unread ones as the full list does", async () => {
    const ctx = await context(ALICE);
    const bob = as(ctx, BOB);
    await call(addConversationComment, bob, { conversation_id: CONVERSATION, content: "comment" });
    for (let i = 0; i < 20; i++) await call(webAddComment, bob, { short_id: "ct-1", text: `note ${i}` });
    const comments = ctx.db._tables.task_comments as any[];
    const read = async () => {
      let handed = 0;
      const query = ctx.db.query.bind(ctx.db);
      const counting = (q: any, table: string): any => new Proxy(q, { get: (t, k) => {
        const f = t[k];
        if (typeof f !== "function") return f;
        return (...args: any[]) => {
          const out = f.apply(t, args);
          if (typeof out?.then !== "function") return counting(out, table);
          return out.then((r: any) => { if (table === "task_comments") handed += Array.isArray(r) ? r.length : r ? 1 : 0; return r; });
        };
      } });
      const db = new Proxy(ctx.db, { get: (t: any, k) => k === "query" ? (table: string) => counting(query(table), table) : typeof t[k] === "function" ? t[k].bind(t) : t[k] });
      const list = await call(listMineRows, { ...ctx, db }, {});
      return { list, handed };
    };
    // All unread: read once for the count, the badge and the preview.
    const unread = await read();
    expect(unread.list.entries).toEqual((await inbox(ctx)).entries);
    expect(unread.list.entries.find((e: any) => e.kind === "task").last_reply.preview).toBe("note 19");
    expect(unread.handed).toBe(comments.length);
    await call(markRead, ctx, { kind: "task", root_key: String(TASK) });
    const seen = await read();
    expect(seen.list.entries).toEqual((await inbox(ctx)).entries);
    expect(seen.list.entries.find((e: any) => e.kind === "task").last_reply.preview).toBe("note 19");
    expect(seen.handed).toBe(1);
  });

  test("listMineRows is listMine's first page and older_unread without the payload", async () => {
    const ctx = await context(ALICE);
    const bob = as(ctx, BOB);
    await call(addConversationComment, bob, { conversation_id: CONVERSATION, content: "comment" });
    await call(webAddComment, bob, { short_id: "ct-1", text: "task" });
    const full = await inbox(ctx, {});
    const rows = await call(listMineRows, ctx, {});
    expect(rows).toEqual({ entries: full.entries, has_more: full.has_more, older_unread: full.older_unread });
  });

  test("mineStamp moves on a reply, a read and a dismissal, stays put otherwise, and belongs to its caller", async () => {
    const ctx = await context(ALICE);
    const bob = as(ctx, BOB);
    const stamp = (c: any = ctx) => call(mineStamp, c, {});
    await call(webAddComment, bob, { short_id: "ct-1", text: "one" });
    const seen = [await stamp()];
    ctx.db._tables.tasks[0].title = "renamed";
    expect(await stamp()).toBe(seen[0]);
    expect(await stamp(bob)).not.toBe(seen[0]);
    for (const move of [
      () => call(webAddComment, bob, { short_id: "ct-1", text: "two" }),
      () => call(markRead, ctx, { kind: "task", root_key: String(TASK) }),
      () => call(dismiss, ctx, { kind: "task", root_key: String(TASK) }),
    ]) {
      await move();
      const now = await stamp();
      expect(seen).not.toContain(now);
      seen.push(now);
    }
  });
});

describe("markRead and markAllRead", () => {
  test("markRead clamps to the newest counted row, forward only; the next reply raises it again", async () => {
    const ctx = await context(ALICE);
    const bob = as(ctx, BOB);
    await call(webAddComment, bob, { short_id: "ct-1", text: "one" });
    // A system row lands after the activity mark was written (no touch): the
    // mark must still clear past it.
    ctx.db._tables.task_comments.push({
      _id: "task_comments_sys", task_id: TASK, author: "system", text: "blocked", comment_type: "blocker",
      created_at: Date.now(),
    });
    expect((await inbox(ctx)).entries[0].unread).toBe(2);
    const marked = await call(markRead, ctx, { kind: "task", root_key: String(TASK) });
    expect(marked.last_read_at).toBe(ctx.db._tables.task_comments[1].created_at);
    expect((await inbox(ctx)).entries[0].unread).toBe(0);
    // A second mark never moves it back.
    const again = await call(markRead, ctx, { kind: "task", root_key: String(TASK) });
    expect(again.last_read_at).toBe(marked.last_read_at);
    await call(webAddComment, bob, { short_id: "ct-1", text: "two" });
    expect((await inbox(ctx)).entries[0].unread).toBe(1);
    // A row the caller does not have is a no-op, not an error.
    expect(await call(markRead, ctx, { kind: "comment", root_key: "nope:global" })).toMatchObject({ last_read_at: null });
  });

  test("markAllRead sweeps the scope, optionally one kind", async () => {
    const ctx = await context(ALICE);
    const bob = as(ctx, BOB);
    await call(addConversationComment, bob, { conversation_id: CONVERSATION, content: "comment" });
    await call(webAddComment, bob, { short_id: "ct-1", text: "task" });
    expect(await forYouCount(ctx)).toBe(2);
    expect(await call(markAllRead, ctx, { team_id: TEAM, kind: "task" })).toEqual({ marked: 1 });
    expect((await inbox(ctx)).entries.map((e: any) => [e.kind, e.unread])).toEqual([["task", 0], ["comment", 1]]);
    expect(await call(markAllRead, ctx, { team_id: TEAM })).toEqual({ marked: 1 });
    expect(await forYouCount(ctx)).toBe(0);
  });
});

describe("purge", () => {
  test("leaving the team removes every kind of follow for that member only", async () => {
    const ctx = await context(ALICE);
    const bob = as(ctx, BOB);
    await call(addConversationComment, bob, { conversation_id: CONVERSATION, content: "comment" });
    await call(webAddComment, bob, { short_id: "ct-1", text: "task" });
    await call(addConversationComment, ctx, { conversation_id: PERSONAL_CONVERSATION, content: "mine" });
    expect(await purgeUserTeam(ctx, ALICE, TEAM)).toBe(2);
    expect(rows(ctx).filter((r) => r.user_id === ALICE).map((r) => r.team_id)).toEqual([undefined]);
    expect(rows(ctx).filter((r) => r.user_id === BOB).length).toBe(2);
  });
});

describe("migration and backfill", () => {
  test("the comment backfill seeds every thread READ for its authors and the owner", async () => {
    const ctx = await context(ALICE, {
      review_comments: [
        { _id: "c-1", conversation_id: CONVERSATION, user_id: BOB, content: "old", created_at: 100 },
        { _id: "c-2", conversation_id: CONVERSATION, user_id: CAROL, content: "older reply", created_at: 200, message_id: "messages_1" },
        { _id: "c-3", conversation_id: CONVERSATION, user_id: ALICE, content: "", created_at: 300, author_kind: "agent", agent_status: "thinking" },
      ].map(commentRow),
    });
    expect(await call(backfillThreadReads, ctx, { kind: "comment" })).toMatchObject({ scanned: 3, done: true });
    const keys = (userId: string) => rows(ctx).filter((r) => r.user_id === userId).map((r) => r.root_key).sort();
    expect(keys(ALICE)).toEqual([`${CONVERSATION}:global`, `${CONVERSATION}:msg:messages_1`]);
    expect(keys(BOB)).toEqual([`${CONVERSATION}:global`]);
    expect(keys(CAROL)).toEqual([`${CONVERSATION}:msg:messages_1`]);
    for (const r of rows(ctx)) expect(r.last_read_at).toBe(r.last_activity_at);
    expect(await forYouCount(ctx)).toBe(0);
    // Re-running changes nothing.
    const before = rows(ctx).length;
    await call(backfillThreadReads, ctx, { kind: "comment" });
    expect(rows(ctx).length).toBe(before);
  });

  test("the task backfill seeds subscribers, creator and assignee READ; muted and watching rows do not follow", async () => {
    const ctx = await context(ALICE, {
      task_comments: [
        { _id: "tc-1", task_id: TASK, author: "cast", text: "old", comment_type: "note", created_at: 100 },
        { _id: "tc-2", task_id: TASK, author: "Bob", author_user_id: BOB, text: "older", comment_type: "note", created_at: 200 },
      ],
      entity_subscriptions: [
        { _id: "es-1", user_id: CAROL, entity_type: "task", entity_id: String(TASK), reason: "mentioned", muted: false, created_at: 1 },
        { _id: "es-2", user_id: BOT, entity_type: "task", entity_id: String(TASK), reason: "commenter", muted: false, created_at: 1 },
      ],
    });
    expect(await call(backfillThreadReads, ctx, { kind: "task" })).toMatchObject({ scanned: 2, done: true });
    expect(rows(ctx).map((r) => r.user_id).sort()).toEqual([ALICE, BOB, CAROL].sort());
    for (const r of rows(ctx)) {
      expect(r).toMatchObject({ kind: "task", root_key: String(TASK), task_id: TASK, team_id: TEAM, last_activity_at: 200, last_read_at: 200 });
    }
    expect((await inbox(ctx)).entries[0].unread).toBe(0);
  });

  test("a long source reschedules itself with the page cursor", async () => {
    const comments = Array.from({ length: 401 }, (_, i) => ({
      _id: `c-${i}`, conversation_id: CONVERSATION, user_id: BOB, content: "x", created_at: i + 1,
    }));
    const ctx = await context(ALICE, { review_comments: comments.map(commentRow) });
    const result = await call(backfillThreadReads, ctx, { kind: "comment" });
    expect(result).toMatchObject({ scanned: 400, done: false });
    expect(ctx._scheduled[0].args).toMatchObject({ kind: "comment", cursor: "400" });
  });
});
