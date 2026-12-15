// A card every queue hides while its run still waits on it tells the run's
// session, once per card and reason (hiddenCards.ts).
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);

const api = anyApi as any;
const TOKEN = "e".repeat(64);
const backends: any[] = [];
afterEach(async () => {
  for (const t of backends.splice(0)) await t.finishAllScheduledFunctions?.(() => {}).catch?.(() => {});
});

async function seed(opts: { task?: Record<string, unknown>; run?: Record<string, unknown>; graph?: string[] } = {}) {
  const t = convexTest(schema, allModules);
  backends.push(t);
  const now = Date.now();
  const ids = await t.run(async (ctx: any) => {
    const ana = await ctx.db.insert("users", { name: "Ana" });
    await ctx.db.insert("api_tokens", { user_id: ana, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now });
    const session = await ctx.db.insert("conversations", {
      user_id: ana, agent_type: "claude_code", session_id: "sess-1", short_id: "jx7hid1", title: "Change",
      started_at: now, updated_at: now, message_count: 3, is_private: true, status: "active", project_path: "/repo",
    } as any);
    const task = await ctx.db.insert("tasks", { short_id: "ct-9", title: "Fee", status: "in_progress", task_type: "task", priority: "medium", source: "human", user_id: ana, workspace: `user:${ana}`, created_at: now, updated_at: now, ...opts.task } as any);
    const workflow = await ctx.db.insert("workflows", {
      user_id: ana, name: "change", slug: "change",
      nodes: (opts.graph ?? ["decide__decide"]).map((id) => ({ id, label: id, type: "human" })), edges: [], created_at: now, updated_at: now,
    } as any);
    return { ana, session, task, workflow };
  });
  const asked = await t.mutation(api.sessionDecisions.ask, { api_token: TOKEN, session_id: "sess-1", question: "Ship it?", options: [{ label: "Ship", description: "x" }, { label: "Drop", description: "y" }] });
  expect(asked.error).toBeUndefined();
  await t.run(async (ctx: any) => {
    const run = await ctx.db.insert("workflow_runs", {
      user_id: ids.ana, workflow_name: "change", workflow_id: ids.workflow, status: "paused", node_statuses: [], task_id: ids.task,
      gate_node_id: "decide__decide", gate_decision_id: asked.id, spawner_conversation_id: ids.session, created_at: now, updated_at: now, ...opts.run,
    } as any);
    await ctx.db.patch(asked.id, { workflow_run_id: run, gate_node_id: "decide__decide" });
  });
  const sweep = () => t.mutation(api.hiddenCards.tellHiddenCards, {});
  const told = () => t.run((ctx: any): Promise<any[]> => ctx.db.query("pending_messages").collect()).then((rows) => rows.filter((r) => String(r.client_id ?? "").startsWith("card-hidden:")));
  return { t, ...ids, sweep, told };
}

test("a waiting card hidden because its step left the flow tells the run's session to re-ask it, once", async () => {
  const { sweep, told, session } = await seed({ graph: ["ship__decide"] });
  expect((await sweep()).told).toHaveLength(1);
  const [line] = await told();
  expect(String(line.conversation_id)).toBe(String(session));
  expect(line.content).toContain("hidden from every queue: its flow step is gone");
  expect(line.content).toContain("cast workflow reask ct-9");
  expect((await sweep()).told).toHaveLength(0);
  expect(await told()).toHaveLength(1);
});

test("a card hidden because its problem closed says how to take it back", async () => {
  const { sweep, told } = await seed({ task: { status: "done" } });
  expect((await sweep()).told).toHaveLength(1);
  const [line] = await told();
  expect(line.content).toContain("problem closed");
  expect(line.content).toMatch(/cast decide cancel sd-\d+/);
});

test("a current card, or one whose run left the gate, tells nobody", async () => {
  const current = await seed();
  expect((await current.sweep()).told).toHaveLength(0);
  const moved = await seed({ graph: ["ship__decide"], run: { status: "running" } });
  expect((await moved.sweep()).told).toHaveLength(0);
  expect(await moved.told()).toHaveLength(0);
});
