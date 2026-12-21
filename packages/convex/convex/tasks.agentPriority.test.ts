// An agent files and raises tasks at high or urgent only with its why
// (lib/agentPriority): the real create and update refuse it without one, keep
// it as a note on the task with one, and leave people and lowerings alone.
import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { hashToken } from "./apiTokens";
import { agentPriorityNote } from "./lib/agentPriority";

const api = anyApi as any;
const TOKEN = "a".repeat(64);
const T0 = 1_790_000_000_000;
const SESSION = "agent-session-1";

const modules = {
  "./_generated/server.ts": () => import("./_generated/server"),
  "./syncOutbox.ts": () => import("./syncOutbox"),
  "./workflow_runs.ts": () => import("./workflow_runs"),
  "./tasks.ts": () => import("./tasks"),
  "./notificationRouter.ts": () => import("./notificationRouter"),
  "./sessionDecisions.ts": () => import("./sessionDecisions"),
  "./issueSync.ts": () => import("./issueSync"),
};

async function setup() {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    const owner = await ctx.db.insert("users", { name: "Founder" } as any);
    await ctx.db.insert("api_tokens", { user_id: owner, token_hash: await hashToken(TOKEN), name: "cli", created_at: T0, last_used_at: T0 } as any);
    await ctx.db.insert("conversations", { user_id: owner, session_id: SESSION, title: "Agent work", agent_type: "claude_code", status: "active", is_private: true, created_at: T0, updated_at: T0 } as any);
    const base = { user_id: owner, workspace: `user:${owner}`, task_type: "task", source: "agent", created_at: T0, updated_at: T0, status: "open" };
    await ctx.db.insert("tasks", { ...base, short_id: "ct-901", title: "Medium work", priority: "medium" } as any);
    await ctx.db.insert("tasks", { ...base, short_id: "ct-902", title: "Urgent work", priority: "urgent" } as any);
  });
  const task = (short_id: string) => t.run(async (ctx) => (await ctx.db.query("tasks").collect()).find((r: any) => r.short_id === short_id) as any);
  const notes = (short_id: string) => t.run(async (ctx) => {
    const row = (await ctx.db.query("tasks").collect()).find((r: any) => r.short_id === short_id) as any;
    return (await ctx.db.query("task_comments").collect()).filter((c: any) => c.task_id === row._id).map((c: any) => c.text);
  });
  return { t, task, notes };
}

test("an agent filing high without a reason is refused and nothing is filed", async () => {
  const { t } = await setup();
  await expect(t.mutation(api.tasks.create, { api_token: TOKEN, title: "Rush this", source: "agent", priority: "high" })).rejects.toThrow("--because");
  const titles = await t.run(async (ctx) => (await ctx.db.query("tasks").collect()).map((r: any) => r.title));
  expect(titles).not.toContain("Rush this");
});

test("an agent filing urgent with a reason files it and keeps the reason as a note", async () => {
  const { t, task, notes } = await setup();
  const { short_id } = await t.mutation(api.tasks.create, { api_token: TOKEN, title: "Sign-in broken", source: "agent", priority: "urgent", priority_reason: "every member gets a 500 at sign-in since 09:00Z" });
  expect((await task(short_id)).priority).toBe("urgent");
  expect(await notes(short_id)).toEqual(["Priority urgent because: every member gets a 500 at sign-in since 09:00Z"]);
});

test("a person files high with no reason, and an agent files medium with none", async () => {
  const { t, task, notes } = await setup();
  const person = await t.mutation(api.tasks.create, { api_token: TOKEN, title: "Mine first", source: "human", priority: "high" });
  const agent = await t.mutation(api.tasks.create, { api_token: TOKEN, title: "Routine", source: "agent" });
  expect((await task(person.short_id)).priority).toBe("high");
  expect((await task(agent.short_id)).priority).toBe("medium");
  expect(await notes(person.short_id)).toEqual([]);
});

test("a session raising a task to high needs a reason; with one it lands with the note", async () => {
  const { t, task, notes } = await setup();
  await expect(t.mutation(api.tasks.update, { api_token: TOKEN, short_id: "ct-901", priority: "high", conversation_id: SESSION })).rejects.toThrow("--because");
  expect((await task("ct-901")).priority).toBe("medium");
  await t.mutation(api.tasks.update, { api_token: TOKEN, short_id: "ct-901", priority: "high", priority_reason: "Jason: \"this goes first\"", conversation_id: SESSION });
  expect((await task("ct-901")).priority).toBe("high");
  expect(await notes("ct-901")).toEqual(["Priority high because: Jason: \"this goes first\""]);
});

test("lowering needs no reason, and a terminal update without a session is a person's", async () => {
  const { t, task } = await setup();
  await t.mutation(api.tasks.update, { api_token: TOKEN, short_id: "ct-902", priority: "high", conversation_id: SESSION });
  expect((await task("ct-902")).priority).toBe("high");
  await t.mutation(api.tasks.update, { api_token: TOKEN, short_id: "ct-901", priority: "urgent" });
  expect((await task("ct-901")).priority).toBe("urgent");
});

test("the rule itself: only a raise to high or urgent by an agent asks for a reason", () => {
  expect(agentPriorityNote({ agent: false, to: "urgent" })).toBeNull();
  expect(agentPriorityNote({ agent: true, to: "medium" })).toBeNull();
  expect(agentPriorityNote({ agent: true, from: "urgent", to: "high" })).toBeNull();
  expect(agentPriorityNote({ agent: true, from: "high", to: "high" })).toBeNull();
  expect(() => agentPriorityNote({ agent: true, from: "high", to: "urgent", reason: "  " })).toThrow("--because");
  expect(agentPriorityNote({ agent: true, from: "low", to: "high", reason: " she said first " })).toBe("Priority high because: she said first");
});
