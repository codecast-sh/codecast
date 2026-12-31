// A session started on a task from the new-session composer (a task's Start
// caret, the palette's Start agent run, a compose link: dispatch createSession
// with linked_object task) starts the way tasks.spawnSessionForTask starts one:
// the task's brief under the person's first message (lib/startBrief
// withStartBrief), the task's model and effort hints, and the note on its issue.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { taskSpawnLead } from "@codecast/shared/tasks";

setDefaultTimeout(60_000);

// The brief buildTaskSpawnPrompt writes: the person's words lead, the task's record under them.
function expectBriefed(content: string, lead: string) {
  expect(taskSpawnLead(content)).toBe(lead);
  expect(content).toContain("Title: Fix the flaky test");
  expect(content).toContain("It fails one run in ten.");
}

async function setup(task: Record<string, unknown> = {}) {
  const t = convexTest(schema, allModules);
  const user = await t.run((ctx) => ctx.db.insert("users", { emailVerificationTime: 1, name: "Ada" } as any));
  const taskId = await t.run((ctx) => ctx.db.insert("tasks", {
    user_id: user, short_id: "ct-7", title: "Fix the flaky test", description: "It fails one run in ten.",
    status: "open", task_type: "task", priority: "high", created_at: Date.now(), updated_at: Date.now(),
    workspace: `user:${user}`, project_path: "/Users/ada/code/app", ...task,
  } as any));
  const authed = t.withIdentity({ subject: `${user}|s` });
  const start = async (sessionId: string, extra: Record<string, unknown> = {}) => {
    await authed.mutation(api.dispatch.dispatch, { action: "createSession", args: [{ agent_type: "claude_code", session_id: sessionId, project_path: "/Users/ada/code/app", linked_object: { type: "task", id: taskId }, task_start: true, ...extra }] });
    return (await t.run((ctx) => ctx.db.query("conversations").withIndex("by_session_id", (q) => q.eq("session_id", sessionId)).first()))!;
  };
  const send = (convId: string, content: string, clientId: string) =>
    authed.mutation(api.dispatch.dispatch, { action: "sendMessage", args: [convId, content, [], clientId] });
  const queued = (convId: any) => t.run(async (ctx) => (await ctx.db.query("pending_messages").withIndex("by_conversation_id", (q) => q.eq("conversation_id", convId)).collect()).map((r) => r.content));
  const task_ = () => t.run((ctx) => ctx.db.get(taskId));
  return { t, user, taskId, authed, start, send, queued, task: task_ };
}

describe("a composer start on a task", () => {
  test("its first message carries the task's brief under the person's words; later ones do not", async () => {
    const s = await setup();
    const conv = await s.start("stub-1");
    await s.send(String(conv._id), "Let's do this task ct-7", "c1");
    await s.send(String(conv._id), "and keep it small", "c2");
    const [first, second] = await s.queued(conv._id);
    expectBriefed(first, "Let's do this task ct-7");
    expect(second).toBe("and keep it small");
  });

  test("the receipt send briefs the first message, and a resend of it still matches", async () => {
    const s = await setup();
    const conv = await s.start("stub-r");
    const sendV2 = () => s.authed.mutation(api.pendingMessages.sendMessageV2, { command_id: "r1", client_id: "r1", conversation_id: conv._id, content: "Let's do this task ct-7" });
    expect((await sendV2()).status).toBe("acknowledged");
    expect((await sendV2()).status).toBe("acknowledged");
    const rows = await s.queued(conv._id);
    expect(rows.length).toBe(1);
    expectBriefed(rows[0], "Let's do this task ct-7");
  });

  test("ship it puts the brief inside the fire-and-forget request", async () => {
    const s = await setup();
    const conv = await s.start("stub-ff", { fire_and_forget: true, first_message: "Let's do this task ct-7" });
    const [content] = await s.queued(conv._id);
    expect(content).toContain("Let's do this task ct-7\n\nYou have been assigned the following task.");
    expect(content).toContain("It fails one run in ten.");
  });

  test("starts on the task's model and effort unless the composer picked its own", async () => {
    const s = await setup({ model: "sonnet", effort: "low" });
    const hinted = await s.start("stub-hint");
    expect({ model: hinted.model, effort: hinted.effort }).toEqual({ model: "claude-sonnet", effort: "low" });
    const picked = await s.start("stub-pick", { model: "opus", effort: "high" });
    expect({ model: picked.model, effort: picked.effort }).toEqual({ model: "claude-opus", effort: "high" });
  });

  test("tells an issue-synced task's issue that a session picked it up", async () => {
    const s = await setup({ external: { provider: "github", identifier: "acme/app#12", url: "https://github.com/acme/app/issues/12" } });
    const conv = await s.start("stub-ext");
    const notes = await s.t.run((ctx) => ctx.db.query("task_comments").withIndex("by_task_id", (q) => q.eq("task_id", s.taskId)).collect());
    expect(notes.map((n) => n.text)).toEqual([expect.stringContaining(`Codecast session ${String(conv._id).slice(0, 7)} picked this up`)]);
  });

  test("a task page's chat box links the task but is no start on it: no brief, no hints, no note on the issue", async () => {
    // ContextChatInput: the same create with the task as linked object, and no task_start.
    const s = await setup({ model: "sonnet", effort: "low", external: { provider: "github", identifier: "acme/app#12", url: "https://github.com/acme/app/issues/12" } });
    const conv = await s.start("stub-chat", { task_start: undefined });
    const question = `<context type="task">ct-7 Fix the flaky test</context>\n\nwhy does this matter?`;
    await s.send(String(conv._id), question, "q1");
    expect(await s.queued(conv._id)).toEqual([question]);
    expect({ model: conv.model, effort: conv.effort }).toEqual({ model: undefined, effort: undefined });
    expect(await s.t.run((ctx) => ctx.db.query("task_comments").withIndex("by_task_id", (q) => q.eq("task_id", s.taskId)).collect())).toEqual([]);
    expect(((await s.task()) as any).conversation_ids?.map(String)).toContain(String(conv._id));
  });

  test("a session the board's Start spawned is not briefed twice", async () => {
    const s = await setup();
    const { conversationId } = await s.authed.mutation(api.tasks.assignToAgent, { short_id: "ct-7", agent_type: "claude_code" });
    await s.send(String(conversationId), "one more thing", "c3");
    const rows = await s.queued(conversationId);
    expect(rows.length).toBe(2);
    expect(rows[1]).toBe("one more thing");
  });
});
