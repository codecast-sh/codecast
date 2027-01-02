import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { makeFakeDb } from "./testDb";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { getDueTasks } from "./agentTasks";

const task = (i: number, device?: string) => ({
  _id: `agent_tasks_${device ?? "none"}_${i}`,
  user_id: "users_one",
  created_device_id: device,
  title: `t${i}`,
  prompt: "p",
  short_id: `tr-${i}`,
  status: "scheduled",
  schedule_type: "recurring",
  interval_ms: 60_000,
  run_at: i,
  run_count: 0,
  retry_count: 0,
  max_retries: 3,
});

async function due(rows: any[], limit: number) {
  const tables: any = {
    agent_tasks: rows,
    users: [{ _id: "users_one" }],
    api_tokens: [{ _id: "api_tokens_one", user_id: "users_one", token_hash: await hashToken("test") }],
  };
  const ctx = { db: makeFakeDb(tables), auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => null } } as any;
  return ((await (getDueTasks as any)._handler(ctx, { api_token: "test", limit })) as any[]).map((t) => t._id);
}

test("an offline device's backlog cannot hide another device's due triggers (ct-95422)", async () => {
  const offline = Array.from({ length: 12 }, (_, i) => task(i + 1, "dev_offline"));
  const ids = await due([...offline, task(100, "dev_mini"), task(101)], 10);
  expect(ids).toContain("agent_tasks_dev_mini_100");
  expect(ids).toContain("agent_tasks_none_101");
  expect(ids.filter((id) => id.includes("dev_offline"))).toHaveLength(10);
  expect(ids.slice(0, 10)).toEqual(offline.slice(0, 10).map((t) => t._id));
});

test("runs held for room cannot hide a trigger that only messages a session, nor the other way round", async () => {
  const held = Array.from({ length: 12 }, (_, i) => task(i + 1, "dev"));
  const messages = Array.from({ length: 12 }, (_, i) => ({ ...task(i + 20, "dev"), originating_conversation_id: "conversations_home" }));
  const ids = await due([...held, ...messages, task(40, "dev")], 10);
  expect(ids.filter((id) => held.some((t) => t._id === id))).toHaveLength(10);
  expect(ids.filter((id) => messages.some((t) => t._id === id))).toHaveLength(10);
});

test("a poll reads the due triggers alone, not finished, future or event ones", async () => {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  await t.run(async (ctx) => {
    const user_id = await ctx.db.insert("users", { name: "Owner" });
    await ctx.db.insert("api_tokens", { user_id, token_hash: await hashToken("test"), name: "test", created_at: 1, last_used_at: 1 });
    const { _id, ...base } = task(1);
    const add = (title: string, fields: Record<string, unknown>) => ctx.db.insert("agent_tasks", { ...base, title, user_id, created_at: 1, ...fields } as any);
    for (const status of ["completed", "failed", "paused", "running"]) await add(status, { status, run_at: now - 5000 });
    await add("event", { schedule_type: "event", run_at: undefined });
    await add("future", { run_at: now + 3_600_000 });
    await add("due later", { run_at: now - 1000 });
    await add("due first", { run_at: now - 2000 });
  });
  const { titles, read } = await t.run(async (ctx) => {
    const read: string[] = [];
    const db = new Proxy(ctx.db, {
      get: (target: any, prop) => prop !== "query" ? target[prop] : (table: string) => {
        const q = target.query(table);
        if (table !== "agent_tasks") return q;
        return { withIndex: (name: string, range: any) => ({ collect: async () => {
          const rows = await q.withIndex(name, range).collect();
          read.push(...rows.map((r: any) => r.title));
          return rows;
        } }) };
      },
    });
    const rows = await (getDueTasks as any)._handler({ ...ctx, db }, { api_token: "test" });
    return { titles: rows.map((r: any) => r.title), read };
  });
  expect(titles).toEqual(["due first", "due later"]);
  expect(read).toEqual(["due first", "due later"]);
});

test("each device still gets its oldest due triggers first, up to the limit", async () => {
  const ids = await due([task(1, "a"), task(2, "b"), task(3, "a"), task(4, "a"), task(5, "b")], 2);
  expect(ids).toEqual(["agent_tasks_a_1", "agent_tasks_b_2", "agent_tasks_a_3", "agent_tasks_b_5"]);
});
