// What an automatic restart of a hung host asks and says (ct-118748), through the real functions.
import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";

const api = anyApi as any;
const [MINE, THEIRS] = ["e".repeat(64), "f".repeat(64)];
const T0 = 1_790_000_000_000;

async function setup() {
  const t = convexTest(schema, allModules);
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
    const untold = await run({ spawner_conversation_id: killed });
    await run({ status: "paused", spawner_conversation_id: spawner });
    await run({ status: "completed", spawner_conversation_id: spawner });
    await run({ runner_device: "dev-9", spawner_conversation_id: spawner });
    return { owner, spawner, task, untold };
  });
  return { t, ids };
}

const notificationsOf = (t: Awaited<ReturnType<typeof setup>>["t"]) => t.run(async (ctx) => ctx.db.query("notifications").collect());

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
  // The run with no task, started by a session since killed, tells its owner itself; the one with a task has its note.
  const notices = (await notificationsOf(t)).filter((n) => n.type === "daemon_down");
  expect(notices).toMatchObject([{ recipient_user_id: ids.owner, link: `/workflows/runs/${ids.untold}` }]);
  expect(notices[0]!.message).toContain("Worker 4 stopped answering while the change run was running there");
  for (const text of [messages[0]!.content, comments[0]!.text]) {
    expect(text).toContain("Worker 4 stopped answering while");
    expect(text).toContain("unresponsive for 11 minutes");
    expect(text).toContain("cast workflow show ct-1");
  }
});

test("a role's run and a stand-in's wake no session: the task's note or a notice to the owner carries it", async () => {
  const { t, ids } = await setup();
  const own = await t.run(async (ctx) => {
    const db = ctx.db as any;
    for (const r of await db.query("workflow_runs").collect()) await db.delete(r._id);
    const role = await db.insert("org_roles", { name: "Release", handle: "release", host_user_id: ids.owner, scope: { project_ids: [], plan_ids: [] }, status: "active", created_at: T0, updated_at: T0 });
    const run = (over: object) => db.insert("workflow_runs", { user_id: ids.owner, workspace: `user:${ids.owner}`, workflow_name: "change", status: "running", runner_device: "dev-1", node_statuses: [], created_at: T0, updated_at: T0, spawner_conversation_id: ids.spawner, ...over });
    await run({ org_role_id: role, task_id: ids.task });
    return [await run({ org_role_id: role }), await run({ spawner_stand_in: true })];
  });
  expect(await t.mutation(api.hostReboots.tellRunOwners, { api_token: MINE, device_ids: ["dev-1"], machine: "Worker 4" })).toEqual({ runs: 3 });
  expect(await t.run(async (ctx) => ctx.db.query("pending_messages").collect())).toEqual([]);
  expect((await t.run(async (ctx) => ctx.db.query("task_comments").collect())).map((c) => String(c.task_id))).toEqual([String(ids.task)]);
  expect((await notificationsOf(t)).filter((n) => n.type === "daemon_down").map((n) => n.link)).toEqual(own.map((id: string) => `/workflows/runs/${id}`));
});
