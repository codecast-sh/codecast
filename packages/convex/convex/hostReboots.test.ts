// What an automatic restart of a hung host asks and says (ct-118748), through the real functions.
import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { hashToken } from "./apiTokens";

const api = anyApi as any;
const [MINE, THEIRS] = ["e".repeat(64), "f".repeat(64)];
const T0 = 1_790_000_000_000;
const modules = {
  "./_generated/server.ts": () => import("./_generated/server"),
  "./syncOutbox.ts": () => import("./syncOutbox"),
  "./notificationRouter.ts": () => import("./notificationRouter"),
  "./pendingMessages.ts": () => import("./pendingMessages"),
  "./hostReboots.ts": () => import("./hostReboots"),
};

async function setup() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const db = ctx.db as any;
    const person = async (name: string, token: string, device: string) => {
      const user = await db.insert("users", { name });
      await db.insert("api_tokens", { user_id: user, token_hash: await hashToken(token), name: "cli", created_at: T0, last_used_at: T0 });
      await db.insert("devices", { user_id: user, device_id: device, label: device, platform: "linux", last_seen: T0, created_at: T0 });
      return user;
    };
    const owner = await person("Founder", MINE, "dev-1");
    await person("Mate", THEIRS, "dev-2");
    const conversation = (killed?: number) => db.insert("conversations", { user_id: owner, agent_type: "claude_code", session_id: `s${killed ?? 0}`, started_at: T0, updated_at: T0, message_count: 1, is_private: true, status: "active", ...(killed ? { inbox_killed_at: killed } : {}) });
    const [spawner, killed] = [await conversation(), await conversation(T0)];
    const task = await db.insert("tasks", { user_id: owner, short_id: "ct-1", title: "Fix", task_type: "task", status: "in_progress", priority: "medium", source: "agent", workspace: `user:${owner}`, created_at: T0, updated_at: T0 });
    const run = (over: object) => db.insert("workflow_runs", { user_id: owner, workspace: `user:${owner}`, workflow_name: "change", status: "running", runner_device: "dev-1", node_statuses: [], created_at: T0, updated_at: T0, ...over });
    await run({ task_id: task, spawner_conversation_id: spawner });
    await run({ spawner_conversation_id: killed });
    await run({ status: "paused", spawner_conversation_id: spawner });
    await run({ status: "completed", spawner_conversation_id: spawner });
    await run({ runner_device: "dev-9", spawner_conversation_id: spawner });
    return { spawner, killed, task };
  });
  return { t, ids };
}

test("counts the flows working on the caller's machine, and no one else reads it", async () => {
  const { t } = await setup();
  const running = (api_token: string, ...device_ids: string[]) => t.query(api.hostReboots.runningFlows, { api_token, device_ids });
  expect(await running(MINE, "dev-1")).toEqual({ running: 2 });
  expect(await running(THEIRS, "dev-2")).toEqual({ running: 0 });
  await expect(running(THEIRS, "dev-1")).rejects.toThrow("not one of your machines");
  await expect(running("0".repeat(64), "dev-1")).rejects.toThrow("Unauthorized");
});

test("tells the session that started each run there, and notes it on the task", async () => {
  const { t, ids } = await setup();
  expect(await t.mutation(api.hostReboots.tellRunOwners, { api_token: MINE, device_ids: ["dev-1"], machine: "Worker 4", impaired_since: Date.now() - 11 * 60_000 })).toEqual({ runs: 2 });
  const { messages, comments } = await t.run(async (ctx) => ({ messages: await ctx.db.query("pending_messages").collect(), comments: await ctx.db.query("task_comments").collect() }));
  expect(messages.map((m) => String(m.conversation_id))).toEqual([String(ids.spawner)]);
  expect(comments.map((c) => String(c.task_id))).toEqual([String(ids.task)]);
  for (const text of [messages[0]!.content, comments[0]!.text]) {
    expect(text).toContain("Worker 4 stopped answering while");
    expect(text).toContain("unresponsive for 11 minutes");
    expect(text).toContain("cast workflow show ct-1");
  }
});
