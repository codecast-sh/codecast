// A change sent to ship stays owed until it is live (owedChanges.ts, ct-120767), through the cancel a session makes and
// the runner's own failed report, under convex-test. Synthetic data.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

const api = anyApi as any;
const internal = anyApi as any;
const TOKEN = "o".repeat(64);
const GB = 1024 ** 3;
const SHIPS = 'digraph change {\n  graph [label="Change", kind="line", takes="branch"]\n  start [shape=Mdiamond]\n  check [label="Check", shape=parallelogram]\n  exit [shape=Msquare]\n  start -> check\n  check -> exit\n}';
const READS = 'digraph review {\n  graph [label="Review", kind="segment"]\n  start [shape=Mdiamond]\n  exit [shape=Msquare]\n  start -> exit\n}';

async function world(over: { reserved_for?: string } = {}) {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const ids = await t.run(async (ctx: any) => {
    const user = await ctx.db.insert("users", { name: "Ada" });
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now });
    await ctx.db.insert("devices", { user_id: user, device_id: "w7", label: "Worker 7", platform: "linux", last_seen: now, ...over });
    const sample = { at: now, memoryTotal: 64 * GB, memoryAvailable: 40 * GB, memoryAvailableIsEstimate: false, pressure: "normal", load1: 1, logicalCpus: 8, diskFreeBytes: 60 * GB };
    await ctx.db.insert("machine_resources", { user_id: user, device_id: "w7", received_at: now, history: [], snapshot: { version: 1, deviceId: "w7", platform: "linux", sample, processes: [], groups: [], omittedProcessCount: 0, collectionDurationMs: 1, limitations: [] } });
    const nodes = [{ id: "start", type: "start", label: "Start" }, { id: "check", type: "command", label: "Check" }, { id: "exit", type: "exit", label: "Exit" }];
    const flow = (slug: string, source: string) => ctx.db.insert("workflows", { user_id: user, name: slug, slug, label: slug, source, nodes, edges: [{ from: "start", to: "check" }, { from: "check", to: "exit" }], created_at: now, updated_at: now });
    const change = await flow("change", SHIPS), review = await flow("review", READS);
    const conv = await ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", session_id: "s-1", status: "active", message_count: 1, started_at: now, updated_at: now });
    const task = await ctx.db.insert("tasks", { user_id: user, workspace: `user:${user}`, short_id: "ct-1", title: "A change", status: "in_progress", task_type: "task", priority: "high", source: "human", created_at: now, updated_at: now });
    await ctx.db.patch(conv, { short_id: String(conv).slice(0, 7), active_task_id: task });
    return { user, change, review, conv, task };
  });
  const newRun = (extra: Record<string, unknown> = {}) => t.run((ctx: any) => ctx.db.insert("workflow_runs", {
    user_id: ids.user, workflow_id: ids.change, task_id: ids.task, workspace: `user:${ids.user}`, status: "running", current_node_id: "check",
    node_statuses: [{ node_id: "start", status: "completed", completed_at: now }, { node_id: "check", status: "running", started_at: now }],
    spawner_conversation_id: ids.conv, runner_device: "w7", project_path: "/home/ubuntu/src/app", created_at: Date.now(), updated_at: Date.now(), ...extra,
  }));
  const get = (id: any) => t.run((ctx: any) => ctx.db.get(id)) as Promise<any>;
  const settle = async () => { for (let i = 0; i < 4; i++) { await new Promise((done) => setTimeout(done, 20)); await t.finishInProgressScheduledFunctions(); } };
  const cancel = async (run: any, extra: Record<string, unknown> = {}) => { await t.mutation(api.workflow_runs.cancelFromCli, { api_token: TOKEN, run_id: run, from_session: String(ids.conv), ...extra }); await settle(); };
  const messages = () => t.run((ctx: any) => ctx.db.query("pending_messages").collect()) as Promise<any[]>;
  return { t, ids, newRun, get, settle, cancel, messages };
}

describe("a stopped change stays owed", () => {
  test("cancelled for room, it starts again where it stood", async () => {
    const w = await world();
    const run = await w.newRun();
    await w.cancel(run, { reason: "makes room", then: "requeue" });
    expect(await w.get(run)).toMatchObject({ status: "running", current_node_id: "check", owed: { restarts: 1 } });
  });

  test("on a reserved machine it waits, and says why", async () => {
    const w = await world({ reserved_for: "records" });
    const run = await w.newRun();
    await w.cancel(run, { then: "requeue" });
    const after = await w.get(run);
    expect(after).toMatchObject({ status: "failed", owed: { step: "restart" } });
    expect(after.owed.why).toContain("reserved");
  });

  test("a cancel that says nothing does not restart; its session is asked once", async () => {
    const w = await world();
    const run = await w.newRun();
    await w.cancel(run, { reason: "no idea" });
    await w.t.mutation(internal.owedChanges.look, { run_id: run });
    expect(await w.get(run)).toMatchObject({ status: "failed", owed: { step: "session" } });
    expect((await w.messages()).filter((m) => String(m.content).includes("is not live"))).toHaveLength(1);
  });

  test("a person's own stop, and one another change replaced, are left alone", async () => {
    for (const extra of [{ from_session: undefined }, { then: "replaced", reason: "ct-2 carries it" }]) {
      const w = await world();
      const run = await w.newRun();
      await w.cancel(run, extra);
      expect((await w.get(run)).owed).toBeUndefined();
    }
  });

  test("a task that waits for something holds its change", async () => {
    const w = await world();
    const run = await w.newRun();
    await w.t.run((ctx: any) => ctx.db.insert("tasks", { user_id: w.ids.user, workspace: `user:${w.ids.user}`, short_id: "ct-9", title: "First", status: "open", task_type: "task", priority: "high", source: "human", created_at: 1, updated_at: 1 }));
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.task, { blocked_by: ["ct-9"] }));
    await w.cancel(run, { then: "requeue" });
    expect(await w.get(run)).toMatchObject({ status: "failed", owed: { step: "blocked", why: "Waits for ct-9" } });
  });

  test("a run that stopped before this existed is never picked up, not even once its task's date has passed (ct-118709)", async () => {
    const w = await world();
    const run = await w.newRun({ status: "failed", fail_reason: "Cancelled by user (session jx70000): superseded", updated_at: Date.now() - 86_400_000 });
    const before = await w.get(run);
    for (const at of [Date.now() + 3_600_000, Date.now() - 1000]) {
      await w.t.run((ctx: any) => ctx.db.patch(w.ids.task, { waits: [{ id: "w1", kind: "time", at, state: at > Date.now() ? "waiting" : "met", created_at: 1 }] }));
      expect(await w.t.mutation(internal.owedChanges.sweep, {})).toBe(0);
      expect(await w.t.mutation(internal.owedChanges.look, { run_id: run })).toBe("gone");
      await w.settle();
    }
    expect(await w.get(run)).toEqual(before);
    expect(await w.messages()).toHaveLength(0);
  });

  test("a newer change run settles it; a later review on the task does not", async () => {
    const w = await world({ reserved_for: "records" });
    const run = await w.newRun();
    await w.cancel(run, { then: "requeue" });
    await w.newRun({ workflow_id: w.ids.review });
    expect(await w.t.mutation(internal.owedChanges.look, { run_id: run })).not.toBe("settled");
    await w.newRun();
    expect(await w.t.mutation(internal.owedChanges.look, { run_id: run })).toBe("settled");
  });

  test("still stopped after four hours, the person who asked is told once", async () => {
    const w = await world({ reserved_for: "records" });
    const run = await w.newRun();
    await w.cancel(run, { then: "requeue" });
    await w.t.run(async (ctx: any) => { const r = await ctx.db.get(run); await ctx.db.patch(run, { owed: { ...r.owed, since: r.owed.since - 5 * 3_600_000 } }); });
    await w.t.mutation(internal.owedChanges.look, { run_id: run });
    await w.t.mutation(internal.owedChanges.look, { run_id: run });
    const told = (await w.t.run((ctx: any) => ctx.db.query("notifications").collect())) as any[];
    expect(told.filter((n) => n.type === "task_failed" && String(n.message).startsWith("Not live after"))).toHaveLength(1);
  });
});
