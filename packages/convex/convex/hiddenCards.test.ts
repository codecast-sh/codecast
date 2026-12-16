// A card every queue hides while its run still waits on it tells the run's
// session, once per card and reason; a card still waiting after its task closed
// tells the session that asked it, once (hiddenCards.ts).
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";
import { moveTaskStatus } from "./tasks";

setDefaultTimeout(60_000);

const api = anyApi as any;
const TOKEN = "e".repeat(64);
const backends: any[] = [];
afterEach(async () => {
  for (const t of backends.splice(0)) await t.finishAllScheduledFunctions?.(() => {}).catch?.(() => {});
});

async function seed(opts: { task?: Record<string, unknown>; run?: Record<string, unknown> | false; graph?: string[]; session?: Record<string, unknown> } = {}) {
  const t = convexTest(schema, allModules);
  backends.push(t);
  const now = Date.now();
  const ids = await t.run(async (ctx: any) => {
    const ana = await ctx.db.insert("users", { name: "Ana" });
    await ctx.db.insert("api_tokens", { user_id: ana, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now });
    const session = await ctx.db.insert("conversations", {
      user_id: ana, agent_type: "claude_code", session_id: "sess-1", short_id: "jx7hid1", title: "Change",
      started_at: now, updated_at: now, message_count: 3, is_private: true, status: "active", project_path: "/repo", ...opts.session,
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
    if (opts.run === false) return void (await ctx.db.patch(asked.id, { task_id: ids.task }));
    const run = await ctx.db.insert("workflow_runs", {
      user_id: ids.ana, workflow_name: "change", workflow_id: ids.workflow, status: "paused", node_statuses: [], task_id: ids.task,
      gate_node_id: "decide__decide", gate_decision_id: asked.id, spawner_conversation_id: ids.session, created_at: now, updated_at: now, ...opts.run,
    } as any);
    await ctx.db.patch(asked.id, { workflow_run_id: run, gate_node_id: "decide__decide" });
  });
  const sweep = () => t.mutation(api.hiddenCards.tellHiddenCards, {});
  const told = () => t.run((ctx: any): Promise<any[]> => ctx.db.query("pending_messages").collect()).then((rows) => rows.filter((r) => String(r.client_id ?? "").startsWith("card-hidden:")));
  const closed = () => t.run((ctx: any): Promise<any[]> => ctx.db.query("pending_messages").collect()).then((rows) => rows.filter((r) => String(r.client_id ?? "").startsWith("card-task-closed:")));
  return { t, ...ids, sweep, told, closed };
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

test("a session's card still waiting after its task closed tells that session, once, how to withdraw or move it", async () => {
  const { sweep, closed, session } = await seed({ run: false, task: { status: "done" } });
  const first = await sweep();
  expect(first.told).toHaveLength(1);
  expect(first.unreached).toHaveLength(0);
  const [line] = await closed();
  expect(String(line.conversation_id)).toBe(String(session));
  expect(line.content).toContain("its task ct-9 is done");
  expect(line.content).toMatch(/cast decide cancel sd-\d+/);
  expect(line.content).toMatch(/cast decide edit sd-\d+ --task <ct-N>/);
  expect((await sweep()).told).toHaveLength(0);
  expect(await closed()).toHaveLength(1);
});

test("a run's card on a dropped task, its run gone past the gate, tells the run's session", async () => {
  const { sweep, closed, session } = await seed({ task: { status: "dropped" }, run: { status: "running" } });
  expect((await sweep()).told).toHaveLength(1);
  const [line] = await closed();
  expect(String(line.conversation_id)).toBe(String(session));
  expect(line.content).toContain("its task ct-9 is dropped");
  // The run is not paused on this card, so taking it back does not end the run (withdrawCore).
  expect(line.content).not.toContain("which ends the run");
});

test("closing a task takes back its session's pending card at once and tells that session, so no card waits on it", async () => {
  const { t, ana, task, session, sweep, closed } = await seed({ run: false });
  await t.run(async (ctx: any) => moveTaskStatus(ctx, await ctx.db.get(task), "done", { actorUserId: ana }));
  const cards = await t.run((ctx: any): Promise<any[]> => ctx.db.query("session_decisions").collect());
  expect(cards.map((c) => c.status)).toEqual(["withdrawn"]);
  expect(cards[0].withdrawn_reason).toBe("its task ct-9 is done");
  const [line] = await closed();
  expect(String(line.conversation_id)).toBe(String(session));
  expect(line.content).toMatch(/Decision sd-\d+ \("Ship it\?"\) was withdrawn: its task ct-9 is done/);
  expect(line.content).toContain("--no-task");
  expect((await sweep()).told).toHaveLength(0);
});

test("closing a task takes back the card of a killed session without telling it, and leaves a run's card to its run", async () => {
  const killed = await seed({ run: false, session: { inbox_killed_at: Date.now() } });
  await killed.t.run(async (ctx: any) => moveTaskStatus(ctx, await ctx.db.get(killed.task), "dropped", { actorUserId: killed.ana }));
  expect((await killed.t.run((ctx: any): Promise<any[]> => ctx.db.query("session_decisions").collect())).map((c) => c.status)).toEqual(["withdrawn"]);
  expect(await killed.closed()).toHaveLength(0);
  const ran = await seed({ graph: ["decide__decide"] });
  await ran.t.run(async (ctx: any) => ctx.db.patch(ran.task, { status: "in_progress" }));
  await ran.t.run(async (ctx: any) => moveTaskStatus(ctx, await ctx.db.get(ran.task), "done", { actorUserId: ran.ana }));
  expect((await ran.t.run((ctx: any): Promise<any[]> => ctx.db.query("session_decisions").collect())).map((c) => c.status)).toEqual(["pending"]);
});

test("a session asking a card onto a done task is refused, so it never enters the queue", async () => {
  const { t } = await seed({ run: false, task: { status: "done" } });
  const asked = await t.mutation(api.sessionDecisions.ask, { api_token: TOKEN, session_id: "sess-1", question: "Deploy too?", task: "ct-9", options: [{ label: "Yes", description: "x" }, { label: "No", description: "y" }] });
  expect(asked.error).toContain("ct-9 is done");
  expect(asked.error).toContain("--no-task");
});

test("a card on a closed task whose session was killed or ended tells nobody and is counted", async () => {
  for (const gone of [{ inbox_killed_at: Date.now() }, { ended_at: Date.now() }]) {
    const { sweep, closed } = await seed({ run: false, task: { status: "done" }, session: gone });
    const out = await sweep();
    expect(out.told).toHaveLength(0);
    expect(out.unreached).toHaveLength(1);
    expect(await closed()).toHaveLength(0);
  }
});

test("a card on an open task tells nobody", async () => {
  const { sweep, closed, told } = await seed({ run: false });
  const out = await sweep();
  expect(out.told).toHaveLength(0);
  expect(out.unreached).toHaveLength(0);
  expect(await closed()).toHaveLength(0);
  expect(await told()).toHaveLength(0);
});
