// A session started to review a task (`cast spawn --review`, review_of_task_id) never holds it and is never taken for
// the author of its change, unless it wrote part of it (ct-120204: a reviewer approved, then set the task to in
// progress, and the landing refused its approval as the author's own).
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { conversationFromSessionTrailer } from "./lib/gitRefs";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);
const TOKEN = "r".repeat(64);
const ROOT = "/home/dev/src/app";
const TREE = `${ROOT}/.codecast/worktrees/change`;

async function setup(opts: { author?: boolean } = {}) {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Owner" } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    await ctx.db.insert("devices", { user_id: user, device_id: "laptop", label: "laptop", platform: "darwin", last_seen: now, local_project_roots: [ROOT] } as any);
    const task = (short_id: string) => ctx.db.insert("tasks", {
      user_id: user, workspace: `user:${user}`, short_id, title: `task ${short_id}`, task_type: "task", status: "in_review", priority: "medium",
      blocks: [], source: "human", attempt_count: 0, retry_count: 0, max_retries: 3, created_at: now, updated_at: now,
    } as any);
    const taskId = await task("ct-1");
    const otherTaskId = await task("ct-2");
    const author = await ctx.db.insert("conversations", {
      user_id: user, agent_type: "claude_code", session_id: "sess-author", short_id: "jx7aaaa", title: "the author", started_at: now, updated_at: now,
      message_count: 3, is_private: true, status: "active", project_path: TREE, git_root: TREE,
      ...(opts.author === false ? {} : { active_task_id: taskId }),
    } as any);
    return { user, taskId, otherTaskId, author };
  });
  const authed = t.withIdentity({ subject: `${ids.user}|session` });
  const get = (id: any) => t.run((ctx) => ctx.db.get(id)) as Promise<any>;
  const spawn = async (extra: Record<string, unknown> = {}) => (await t.mutation(api.spawn.createSessionFromCli, {
    api_token: TOKEN, agent_type: "claude_code", project_path: TREE, git_root: TREE, prompt: "review it", spawner_session: "sess-author", parent_session: "sess-author", ...extra,
  } as any) as any).conversation_id;
  const update = (conversation: any, fields: Record<string, unknown>, short_id = "ct-1") =>
    t.mutation(api.tasks.update, { api_token: TOKEN, short_id, conversation_id: String(conversation), ...fields } as any) as Promise<any>;
  const approve = (conversation: any) => update(conversation, { review_verdict: "approve" });
  const shown = () => t.query(api.tasks.get, { api_token: TOKEN, short_id: "ct-1" }) as Promise<any>;
  /** The landing's rule (Union's line.ts): the approving session is refused when change_session names it. */
  const refusedAsWriter = async () => {
    const task = await shown();
    return String(task.change_session?.conversation_id) === String(task.review_verdict.by_conversation_id);
  };
  const edited = (conversation: any, file_path: string, change_type: "edit" | "commit" = "edit") => t.run(async (ctx) => {
    const message_id = await ctx.db.insert("messages", { conversation_id: conversation, role: "assistant", content: "", timestamp: now } as any);
    await ctx.db.insert("file_changes", { conversation_id: conversation, change_key: "k1", message_id, seq: 0, file_path, change_type, timestamp: now } as any);
  });
  const handoff = (conversation: any) => t.mutation(api.tasks.addComment, { api_token: TOKEN, short_id: "ct-1", text: "Handoff: done\n\nverified", comment_type: "review", conversation_id: String(conversation) } as any);
  return { t, authed, ...ids, get, spawn, update, approve, shown, refusedAsWriter, edited, handoff };
}

describe("a reviewer that sets the task's status", () => {
  test("the status takes effect, the author keeps the task, and the approval stands", async () => {
    const s = await setup();
    const reviewer = await s.spawn({ review_for_task: "ct-1" });
    expect(String((await s.get(reviewer)).review_of_task_id)).toBe(String(s.taskId));
    await s.approve(reviewer);
    const out = await s.update(reviewer, { status: "in_progress" });
    expect(out.released_owners).toBeUndefined();
    expect((await s.get(s.taskId)).status).toBe("in_progress");
    expect((await s.get(reviewer)).active_task_id).toBeUndefined();
    expect(String((await s.get(s.author)).active_task_id)).toBe(String(s.taskId));
    expect((await s.shown()).change_session).toEqual({ short_id: "jx7aaaa", conversation_id: s.author });
    expect(await s.refusedAsWriter()).toBe(false);
  });

  test("without the mark, the same reviewer takes the task from a quiet author and is refused, as before", async () => {
    const s = await setup();
    const reviewer = await s.spawn();
    await s.t.run((ctx) => ctx.db.patch(s.author, { updated_at: 1 } as any));
    await s.approve(reviewer);
    await s.update(reviewer, { status: "in_progress" });
    expect(await s.refusedAsWriter()).toBe(true);
  });

  test("a start by it is refused with one line, with and without --take, and nothing moves", async () => {
    const s = await setup();
    const reviewer = await s.spawn({ review_for_task: "ct-1" });
    for (const take of [false, true]) {
      const err = await s.update(reviewer, { status: "in_progress", take }).then(() => null, (e) => e as Error);
      expect(err?.message).toContain("was started to review ct-1");
      expect(err?.message).not.toContain("\n");
    }
    expect((await s.get(s.taskId)).status).toBe("in_review");
    expect(String((await s.get(s.author)).active_task_id)).toBe(String(s.taskId));
  });

  test("its handoff comment does not make it the change's session either", async () => {
    const s = await setup();
    const reviewer = await s.spawn({ review_for_task: "ct-1" });
    await s.t.run((ctx) => ctx.db.patch(s.author, { active_task_id: s.otherTaskId } as any));
    await s.handoff(s.author);
    await s.handoff(reviewer);
    await s.approve(reviewer);
    expect((await s.shown()).change_session).toEqual({ short_id: "jx7aaaa", conversation_id: s.author });
  });

  test("a reviewer of another task holds and authors this one like anybody", async () => {
    const s = await setup({ author: false });
    const reviewer = await s.spawn({ review_for_task: "ct-2" });
    await s.approve(reviewer);
    await s.update(reviewer, { status: "in_progress", take: false });
    expect(String((await s.get(reviewer)).active_task_id)).toBe(String(s.taskId));
    expect((await s.shown()).change_session).toEqual({ short_id: String(reviewer).slice(0, 7), conversation_id: reviewer });
    expect(await s.refusedAsWriter()).toBe(true);
  });
});

describe("whoever wrote part of the change stays a writer in spite of the mark", () => {
  test("a commit whose Codecast-Session line names it, while the author still holds the task", async () => {
    const s = await setup();
    const reviewer = await s.spawn({ review_for_task: "ct-1" });
    await s.approve(reviewer);
    expect(await s.refusedAsWriter()).toBe(false);
    const message = `fix the thing\n\nCodecast-Session: ${reviewer}`;
    await s.t.run(async (ctx) => {
      const conversation_id = await conversationFromSessionTrailer(ctx as any, message, { userId: s.user } as any);
      expect(conversation_id).toBe(reviewer);
      await ctx.db.insert("commits", { conversation_id, sha: "a".repeat(40), message, author_name: "x", author_email: "x@example.com", timestamp: 1, files_changed: 1, insertions: 1, deletions: 0 } as any);
    });
    expect(await s.refusedAsWriter()).toBe(true);
  });

  test("the session bound to the task, marked, that edited the checkout", async () => {
    const s = await setup({ author: false });
    const writer = await s.spawn({ review_for_task: "ct-1" });
    await s.t.run((ctx) => ctx.db.patch(writer, { active_task_id: s.taskId } as any));
    await s.edited(writer, `${TREE}/src/a.ts`);
    await s.approve(writer);
    expect((await s.shown()).change_session).toEqual({ short_id: String(writer).slice(0, 7), conversation_id: writer, reviewer: true });
    expect(await s.refusedAsWriter()).toBe(true);
  });

  test("an edit in another checkout of the repository, a relative path or a commit it ran counts too", async () => {
    for (const [path, kind] of [[`${ROOT}/src/a.ts`, "edit"], [`${ROOT}/.codecast/worktrees/other/a.ts`, "edit"], ["src/a.ts", "edit"], ["/elsewhere", "commit"]] as const) {
      const s = await setup();
      const reviewer = await s.spawn({ review_for_task: "ct-1" });
      await s.edited(reviewer, path, kind);
      await s.approve(reviewer);
      expect(await s.refusedAsWriter()).toBe(true);
    }
  });

  test("a scratch file, or the author's commit guessed to be its own from the shared branch, does not", async () => {
    const s = await setup();
    const reviewer = await s.spawn({ review_for_task: "ct-1" });
    await s.edited(reviewer, "/tmp/notes.md");
    await s.t.run((ctx) => ctx.db.insert("commits", { conversation_id: reviewer, sha: "b".repeat(40), message: `x\n\nCodecast-Session: ${s.author}`, author_name: "x", author_email: "x@example.com", timestamp: 1, files_changed: 1, insertions: 1, deletions: 0 } as any));
    await s.approve(reviewer);
    expect(await s.refusedAsWriter()).toBe(false);
  });
});

describe("nobody is left once the reviewer is passed over: who wrote it is unknown, which is not independent", () => {
  test("a status change names it, as it did before the mark, also on a task already in progress", async () => {
    for (const status of ["in_review", "in_progress"]) {
      const s = await setup({ author: false });
      await s.t.run((ctx) => ctx.db.patch(s.taskId, { status } as any));
      const reviewer = await s.spawn({ review_for_task: "ct-1" });
      await s.update(reviewer, { status: "in_progress" });
      await s.approve(reviewer);
      expect((await s.shown()).change_session).toMatchObject({ conversation_id: reviewer, reviewer: true });
      expect(await s.refusedAsWriter()).toBe(true);
      expect((await s.get(reviewer)).active_task_id).toBeUndefined();
    }
  });

  test("a verdict alone names nobody, as before", async () => {
    const s = await setup({ author: false });
    const reviewer = await s.spawn({ review_for_task: "ct-1" });
    await s.approve(reviewer);
    expect((await s.shown()).change_session).toBeNull();
  });
});

describe("the mark comes from the spawn alone", () => {
  test("a fork or handoff of a reviewer is unmarked and holds nothing; the reviewer keeps its mark", async () => {
    const s = await setup();
    const reviewer = await s.spawn({ review_for_task: "ct-1" });
    // A reviewer bound before this rule: its successor must not become the task's holder.
    await s.t.run((ctx) => ctx.db.patch(reviewer, { active_task_id: s.taskId } as any));
    await s.authed.mutation(api.conversations.forkFromMessage, { conversation_id: reviewer, api_token: TOKEN } as any);
    const child = await s.spawn({ handoff_from_session: String(reviewer), spawner_session: undefined, parent_session: undefined });
    const rows = await s.t.run((ctx) => ctx.db.query("conversations").collect());
    const others = rows.filter((c) => ![String(reviewer), String(s.author)].includes(String(c._id)));
    expect(others.map((c) => String(c._id))).toContain(String(child));
    expect(others).toHaveLength(2);
    for (const c of others) expect([c.review_of_task_id, c.active_task_id]).toEqual([undefined, undefined]);
    expect(String((await s.get(reviewer)).review_of_task_id)).toBe(String(s.taskId));
    expect(String((await s.get(s.author)).active_task_id)).toBe(String(s.taskId));
  });

  test("a fork of the author gets no mark", async () => {
    const s = await setup();
    await s.spawn({ review_for_task: "ct-1" });
    await s.authed.mutation(api.conversations.forkFromMessage, { conversation_id: s.author, api_token: TOKEN } as any);
    const forks = await s.t.run(async (ctx) => (await ctx.db.query("conversations").collect()).filter((c) => String(c.forked_from) === String(s.author)));
    expect(forks).toHaveLength(1);
    expect(forks[0].review_of_task_id).toBeUndefined();
  });

  test("a resume, a model switch and another account keep it, on the same session", async () => {
    const s = await setup();
    const reviewer = await s.spawn({ review_for_task: "ct-1" });
    await s.authed.mutation(api.conversations.switchSessionAgent, { conversation_id: reviewer, model: "opus" } as any);
    await s.authed.mutation(api.conversations.restartSession, { conversation_id: reviewer } as any);
    await s.t.run((ctx) => ctx.db.patch(reviewer, { cc_account: "second" } as any));
    expect(String((await s.get(reviewer)).review_of_task_id)).toBe(String(s.taskId));
    await s.approve(reviewer);
    await s.update(reviewer, { status: "in_progress" });
    expect(await s.refusedAsWriter()).toBe(false);
  });
});
