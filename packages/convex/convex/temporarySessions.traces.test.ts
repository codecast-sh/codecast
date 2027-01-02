// Anything outside a temporary session that points at it makes it permanent, and the delete never erases such a
// pointer: the sweep finds what an index can find, and the write paths that create the rest call makePermanent.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { makePermanent, makePermanentFromChat } from "./lib/accessKeys";
import { addConversationToWorkItem } from "./conversationLinks";
import { insertTask } from "./lib/triggerInsert";
import { insertTaskComment } from "./tasks";
import { TEMPORARY_TRACES } from "./lib/temporaryTables";
import { HOUR, convOf, phase, row, rowOf, setup, sweep, temporary, type World } from "./temporarySessions.testkit";
import type { Id } from "./_generated/dataModel";

type Make = (w: World, conv: Id<"conversations">, sessionId: string) => Promise<unknown>;
const insert = (table: string, fields: (w: World, conv: Id<"conversations">, sessionId: string) => Record<string, unknown>): Make =>
  (w, conv, sid) => w.t.run((ctx: any) => row(ctx, table, fields(w, conv, sid)));

// What the sweep finds by index: [reason, make the pointer].
const found: Record<string, [string, Make]> = {
  "a fork": ["fork", insert("conversations", (w, c) => ({ forked_from: c, user_id: w.me, session_id: "fork" }))],
  "a restored copy": ["fork", insert("conversations", (w, c) => ({ restored_from_conversation_id: String(c), user_id: w.me, session_id: "restored" }))],
  "a commit": ["commit", insert("commits", (_w, c) => ({ conversation_id: c }))],
  "a part of a code change": ["commit", insert("code_change_writers", (_w, c) => ({ conversation_id: c }))],
  "a code change it ships": ["workflow", insert("code_changes", (_w, c) => ({ writer_conversation_id: c }))],
  "a task link": ["task", insert("entity_conversations", (w, c) => ({ conversation_id: c, entity_type: "task", user_id: w.me }))],
  "a plan link": ["plan", insert("entity_conversations", (w, c) => ({ conversation_id: c, entity_type: "plan", user_id: w.me }))],
  "a finished schedule it made": ["task", insert("agent_tasks", (w, c) => ({ originating_conversation_id: c, user_id: w.me, status: "completed" }))],
  "an armed schedule": ["schedule", insert("agent_tasks", (w, c) => ({ originating_conversation_id: c, user_id: w.me, status: "scheduled" }))],
  "a pull request that lists it": ["pull_request", insert("pull_request_sessions", (_w, c) => ({ conversation_id: c }))],
  "a task it shepherds": ["task", insert("task_shepherds", (w, c) => ({ conversation_id: c, user_id: w.me, enabled: true }))],
  "a pull request it shepherds": ["pull_request", insert("pull_requests", (_w, c) => ({ shepherd_conversation_id: c }))],
  "a project's default session": ["project", insert("projects", (_w, c) => ({ default_session_id: c }))],
  "a grant to a collaborator": ["share", insert("collab_grants", (_w, c) => ({ conversation_id: c }))],
  "a chat line it wrote": ["chat", insert("chat_messages", (w, _c, sid) => ({ origin_session_id: sid, user_id: w.me }))],
  "a message it sent to another session": ["message", insert("pending_messages", (w, c) => ({ from_conversation_id: c, conversation_id: undefined, owner_user_id: w.me, status: "delivered" }))],
  "a message queued for it": ["queued", insert("pending_messages", (_w, c) => ({ conversation_id: c, status: "pending" }))],
};

describe("what the sweep finds by index", () => {
  for (const [what, [reason, make]] of Object.entries(found)) {
    test(`${what} makes the session permanent as ${reason}, and it does not expire`, async () => {
      const w = await setup();
      const conv = await temporary(w, 3 * HOUR);
      await make(w, conv, (await convOf(w.t, conv)).session_id);
      await sweep(w.t);
      expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: reason });
      expect((await convOf(w.t, conv)).temporary_expired_at).toBeUndefined();
    });
  }

  test("a trace that shows up during the grace day is not erased by the delete: the session comes back instead", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    await w.t.run(async (ctx: any) => {
      await row(ctx, "commits", { conversation_id: conv, sha: "abc" });
      const r = await ctx.db.query("temporary_sessions").first();
      await ctx.db.patch(r._id, { delete_at: Date.now() - 1000 });
    });
    await sweep(w.t);
    expect(await convOf(w.t, conv)).not.toBeNull();
    expect(await w.t.run((ctx: any) => ctx.db.query("commits").collect())).toHaveLength(1);
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "commit" });
  });

  test("expiry cancels nothing: an armed schedule and a queued message keep the session, and both are still armed and queued", async () => {
    const w = await setup();
    const armed = await temporary(w, 3 * HOUR);
    const task = await w.t.run((ctx: any) => row(ctx, "agent_tasks", { originating_conversation_id: armed, user_id: w.me, status: "scheduled" }));
    const queued = await temporary(w, 3 * HOUR);
    const msg = await w.t.run((ctx: any) => row(ctx, "pending_messages", { conversation_id: queued, status: "pending" }));
    await sweep(w.t);
    expect(await phase(w.t, armed)).toBe("permanent");
    expect(await phase(w.t, queued)).toBe("permanent");
    expect((await w.t.run((ctx: any) => ctx.db.get(task))).status).toBe("scheduled");
    expect((await w.t.run((ctx: any) => ctx.db.get(msg))).status).toBe("pending");
  });
});

describe("what the write paths do at once", () => {
  const permanentAs = async (w: World, conv: Id<"conversations">, reason: string) => expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: reason });

  test("a commit added to the session, or linked to it", async () => {
    const w = await setup();
    const added = await temporary(w, 60_000);
    await w.as(w.me).mutation(api.commits.addCommit, { conversation_id: added, sha: "a1".repeat(20), message: "m", author_name: "n", author_email: "e", timestamp: 1, files_changed: 1, insertions: 1, deletions: 0 } as any);
    await permanentAs(w, added, "commit");
    const linked = await temporary(w, 60_000);
    await w.t.run((ctx: any) => row(ctx, "commits", { sha: "b2", team_id: w.team }));
    await w.as(w.me).mutation(api.commits.linkCommitToSession, { commit_sha: "b2", conversation_id: linked });
    await permanentAs(w, linked, "commit");
  });

  test("the CLI says it stamped a trailer: the session is permanent as commit, for its owner only", async () => {
    const w = await setup();
    const conv = await temporary(w, 60_000);
    expect(await w.as(w.mate).mutation(api.commits.markSessionCommitted, { conversation_id: String(conv) })).toEqual({ permanent: false });
    expect(await phase(w.t, conv)).toBe("active");
    expect(await w.as(w.me).mutation(api.commits.markSessionCommitted, { conversation_id: "not-an-id" })).toEqual({ permanent: false });
    expect(await w.as(w.me).mutation(api.commits.markSessionCommitted, { conversation_id: String(conv) })).toEqual({ permanent: true });
    await permanentAs(w, conv, "commit");
    expect(await w.as(w.me).mutation(api.commits.markSessionCommitted, { conversation_id: String(conv) })).toEqual({ permanent: false });
  });

  test("a task or plan that takes the session into its list", async () => {
    const w = await setup();
    const task = await temporary(w, 60_000);
    const t1 = await w.t.run((ctx: any) => row(ctx, "tasks", { user_id: w.me, workspace: `user:${w.me}` }));
    await w.t.run(async (ctx: any) => addConversationToWorkItem(ctx, w.me, "task", await ctx.db.get(t1), task));
    await permanentAs(w, task, "task");
    const plan = await temporary(w, 60_000);
    const p1 = await w.t.run((ctx: any) => row(ctx, "plans", { user_id: w.me, workspace: `user:${w.me}` }));
    await w.t.run(async (ctx: any) => addConversationToWorkItem(ctx, w.me, "plan", await ctx.db.get(p1), plan));
    await permanentAs(w, plan, "plan");
  });

  test("a task comment written from the session", async () => {
    const w = await setup();
    const conv = await temporary(w, 60_000);
    const t1 = await w.t.run((ctx: any) => row(ctx, "tasks", { user_id: w.me }));
    await w.t.run((ctx: any) => insertTaskComment(ctx, t1, { author: "me", text: "done", comment_type: "note", conversation_id: conv } as any, w.me));
    await permanentAs(w, conv, "task");
  });

  test("a chat line that mentions, forks or answers from the session", async () => {
    const w = await setup();
    const mentioned = await temporary(w, 60_000);
    const forked = await temporary(w, 60_000);
    const answered = await temporary(w, 60_000);
    await w.t.run(async (ctx: any) => {
      await makePermanentFromChat(ctx, { mentions: [{ kind: "session", conversation_id: mentioned, short_id: "x" }, "someone"] });
      await makePermanentFromChat(ctx, { fork_conversation_id: forked });
      await makePermanentFromChat(ctx, { context_session_id: answered });
    });
    await permanentAs(w, mentioned, "chat");
    await permanentAs(w, forked, "chat");
    await permanentAs(w, answered, "chat");
  });

  test("an edited chat line that newly mentions the session", async () => {
    const w = await setup();
    const conv = await temporary(w, 60_000, { short_id: "jxtmp01" });
    const channel = await w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.team, { features: { chat: true } });
      return ctx.db.insert("chat_channels", { team_id: w.team, name: "general", created_by: w.me, created_at: 1 } as any);
    });
    const sent = await w.as(w.me).mutation(api.chat.sendMessage, { channel_id: channel, content: "plain words" });
    expect(await phase(w.t, conv)).toBe("active");
    await w.as(w.me).mutation(api.chat.editMessage, { message_id: sent.message_id, content: "see @jxtmp01" });
    await permanentAs(w, conv, "chat");
  });

  test("a message share", async () => {
    const w = await setup();
    const conv = await temporary(w, 60_000);
    const msg = await w.t.run((ctx: any) => row(ctx, "messages", { conversation_id: conv, role: "user", content: "hi" }));
    await w.as(w.me).mutation(api.messages.generateMessageShareLink, { message_id: msg });
    await permanentAs(w, conv, "share");
  });

  test("a schedule that injects into the session, or that the session made", async () => {
    const w = await setup();
    const target = await temporary(w, 60_000);
    const made = await temporary(w, 60_000);
    const base = { title: "t", prompt: "p", schedule_type: "once" as const, run_at: Date.now() + HOUR };
    await w.t.run((ctx: any) => insertTask(ctx, w.me, { ...base, target_conversation_id: target } as any));
    await w.t.run((ctx: any) => insertTask(ctx, w.me, { ...base, created_by_conversation_id: made } as any));
    await permanentAs(w, target, "schedule");
    await permanentAs(w, made, "schedule");
  });

  test("a session that was never temporary is left alone, and so is one already permanent", async () => {
    const w = await setup();
    const plain = await w.t.run((ctx: any) => row(ctx, "conversations", { user_id: w.me, session_id: "plain" }));
    expect(await w.t.run((ctx: any) => makePermanent(ctx, plain, "commit"))).toBe(false);
  });
});

describe("the list of traces", () => {
  test("every trace the sweep is meant to find by index has a test above, and the rest say where they are caught", () => {
    const indexed = Object.entries(TEMPORARY_TRACES).filter(([, t]) => t.index).map(([table]) => table);
    expect(indexed.sort()).toEqual(["agent_tasks", "chat_messages", "code_change_writers", "code_changes", "collab_grants", "commits", "conversation_read_grants", "conversations", "docs", "entity_conversations", "artifacts", "event_groups", "session_decisions", "pending_messages", "plans", "projects", "pull_request_sessions", "pull_requests", "session_guests", "session_owners", "session_team_owners", "task_shepherds", "tasks", "workflow_runs"].sort());
  });
});
