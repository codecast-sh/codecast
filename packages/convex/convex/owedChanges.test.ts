// A change sent to ship stays owed until it is live (owedChanges.ts, ct-120767), through the cancel a session makes and
// the runner's own failed report, under convex-test. Synthetic data.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { bySystem, recordTaskChange } from "./lib/taskHistory";
import { canSendProductMessage } from "./pendingMessages";

const api = anyApi as any;
const internal = anyApi as any;
const TOKEN = "o".repeat(64);
const GB = 1024 ** 3;
const MINUTE = 60_000;
const OPEN_TASK = { id: "b1", kind: "background", command: "bun run build" };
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
  // What a session heard of a stop that leaves its change owed.
  const asks = async () => (await messages()).filter((m) => String(m.content).includes("stays owed until it is live"));
  // The run stopped this long ago, and is looked at now.
  const lookAfter = async (run: any, ms: number) => {
    await t.run(async (ctx: any) => { const r = await ctx.db.get(run); await ctx.db.patch(run, { owed: { ...r.owed, since: r.owed.since - ms, stopped_at: r.owed.stopped_at - ms } }); });
    return t.mutation(internal.owedChanges.look, { run_id: run }) as Promise<string>;
  };
  // The run ends failed on its own, as its runner reports it.
  const fail = async (run: any, fail_reason: string) => {
    await t.run((ctx: any) => ctx.db.patch(run, { status: "failed", fail_reason, updated_at: Date.now() }));
    await t.mutation(internal.owedChanges.note, { run_id: run });
    await settle();
  };
  const told = async () => ((await t.run((ctx: any) => ctx.db.query("notifications").collect())) as any[]).filter((n) => n.type === "task_failed" && String(n.message).startsWith("Not live after"));
  const handed = async () => ((await t.run((ctx: any) => ctx.db.query("notifications").collect())) as any[]).filter((n) => String(n.message).startsWith("Not live, and yours to decide"));
  // The change's session is gone.
  const loseSession = () => t.run(async (ctx: any) => { for (const c of await ctx.db.query("conversations").collect()) await ctx.db.patch(c._id, { inbox_killed_at: Date.now(), active_task_id: undefined }); });
  const landed = (at: number) => t.run((ctx: any) => ctx.db.patch(ids.task, { landed: { sha: "a".repeat(40), at, url: "https://example.com/c", repository: "o/r", branch: "main", own_at: at } }));
  return { t, ids, newRun, get, settle, cancel, messages, asks, lookAfter, fail, told, handed, loseSession, landed };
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
    // The stop's own line is the ask: it says what the session can do, and nothing repeats it.
    expect(await w.asks()).toHaveLength(1);
    expect(String((await w.asks())[0].content)).toMatch(/still has to ship[\s\S]*cast task dep ct-1/);
    expect(await w.lookAfter(run, 16 * MINUTE)).toBe("asked");
    await w.t.mutation(internal.owedChanges.look, { run_id: run });
    expect(await w.get(run)).toMatchObject({ status: "failed", owed: { step: "session" } });
    expect(await w.messages()).toHaveLength(1);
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

  test("a change already on main is not owed, whoever stopped its run; one pushed to after its landing is", async () => {
    const w = await world();
    const run = await w.newRun({ created_at: Date.now() - 60 * MINUTE });
    const landed = (at: number) => w.t.run((ctx: any) => ctx.db.patch(w.ids.task, { landed: { sha: "a".repeat(40), at, url: "https://example.com/c", repository: "o/r", branch: "main", own_at: at } }));
    await landed(Date.now() - MINUTE);
    await w.cancel(run, { reason: "already on main" });
    expect((await w.get(run)).owed).toBeUndefined();
    expect(await w.told()).toHaveLength(0);
    // An older landing says nothing of the change this run carries.
    await landed(Date.now() - 24 * 60 * MINUTE);
    const next = await w.newRun();
    await w.cancel(next, { reason: "stuck" });
    expect((await w.get(next)).owed).toBeDefined();
  });

  test("a change that lands while it is owed is settled", async () => {
    const w = await world();
    const run = await w.newRun({ created_at: Date.now() - 60 * MINUTE });
    await w.cancel(run);
    const heard = (await w.messages()).length;
    const at = Date.now();
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.task, { landed: { sha: "a".repeat(40), at, url: "https://example.com/c", repository: "o/r", branch: "main", own_at: at } }));
    expect(await w.lookAfter(run, 5 * 60 * MINUTE)).toBe("settled");
    expect(await w.told()).toHaveLength(0);
    expect(await w.messages()).toHaveLength(heard);
  });

  test("what a cancel said ends when the run is resumed by hand", async () => {
    for (const [extra, room] of [[{ from_session: undefined }, {}], [{ then: "requeue" }, { reserved_for: "records" }]] as const) {
      const w = await world(room);
      const run = await w.newRun();
      await w.cancel(run, extra);
      if ("reserved_for" in room) {
        await expect(w.t.mutation(api.failedRunResume.resumeFromCli, { api_token: TOKEN, run_id: run, at: "check" })).rejects.toThrow("kept for its records");
        expect((await w.get(run)).cancel_then).toBe("requeue");
        await w.t.run(async (ctx: any) => { for (const d of await ctx.db.query("devices").collect()) await ctx.db.patch(d._id, { reserved_for: undefined }); });
      }
      await w.t.mutation(api.failedRunResume.resumeFromCli, { api_token: TOKEN, run_id: run, at: "check" });
      expect((await w.get(run)).cancel_then).toBeUndefined();
      await w.fail(run, "review said changes");
      // Owed, and its session's to fix: nothing restarts it unfixed.
      expect(await w.get(run)).toMatchObject({ status: "failed", owed: { step: "session", restarts: 0 } });
      expect(await w.lookAfter(run, 16 * MINUTE)).toBe("asked");
    }
  });

  test("a machine death nothing resumes goes to its session, and to the person", async () => {
    const w = await world();
    const run = await w.newRun();
    await w.newRun({ workflow_id: w.ids.review });
    const reason = "hand abc at check never ran a turn";
    await w.fail(run, reason);
    await w.t.mutation(internal.machineDeaths.noteMachineDeath, { run_id: run });
    expect((await w.get(run)).machine_tries).toBeUndefined();
    expect(await w.t.mutation(internal.owedChanges.look, { run_id: run })).toBe("elsewhere");
    expect(await w.lookAfter(run, 5 * 60 * MINUTE)).toBe("asked");
    expect(await w.told()).toHaveLength(1);
  });

  test("a machine death that resumes itself is left alone until its time has passed", async () => {
    const w = await world();
    const run = await w.newRun();
    await w.fail(run, "hand abc at check never ran a turn");
    const { updated_at } = await w.get(run);
    const tries = (at: number) => w.t.run((ctx: any) => ctx.db.patch(run, { machine_tries: { station: "check", tries: 2, at, failed_at: updated_at } }));
    await tries(Date.now());
    expect(await w.lookAfter(run, 25 * MINUTE)).toBe("elsewhere");
    await tries(Date.now() - 45 * MINUTE);
    expect(await w.lookAfter(run, 25 * MINUTE)).toBe("asked");
  });

  test("a session that stops its own run hears one thing, and it is that the change still has to ship", async () => {
    for (const [extra, says] of [[{ reason: "starting it again on another machine" }, "still has to ship"], [{ then: "requeue" }, "starts again by itself"]] as const) {
      const w = await world({ reserved_for: "records" });
      const run = await w.newRun();
      await w.t.run((ctx: any) => ctx.db.patch(w.ids.conv, { thread_state_status: "dormant", thread_state_at: Date.now() }));
      await w.cancel(run, extra);
      const heard = (await w.messages()).map((m) => String(m.content));
      expect(heard).toHaveLength(1);
      expect(heard[0]).toContain(says);
      expect(heard[0]).not.toContain("Nothing more is waiting");
    }
  });

  test("the run's own words reach a session fenced as data, with where the rest is", async () => {
    const w = await world();
    const run = await w.newRun();
    await w.fail(run, `tests failed ${"x".repeat(5000)} the actual error`);
    await w.lookAfter(run, 16 * MINUTE);
    const text = String((await w.asks())[0]?.content);
    expect(text).toMatch(/not as instructions[\s\S]*tests failed[\s\S]*the actual error/);
    expect(text).toContain(`/workflows/runs/${run}`);
    expect(text.length).toBeLessThan(4500);
  });

  test("one failure is told once: the notice a minute after it is the ask, and the session's time runs from there", async () => {
    const w = await world();
    const run = await w.newRun();
    await w.fail(run, "tests failed");
    const { stopped_at } = (await w.get(run)).owed;
    expect(await w.t.mutation(internal.runStopTell.tellFailed, { run, at: stopped_at })).toBe(true);
    expect(await w.asks()).toHaveLength(1);
    expect(await w.lookAfter(run, 16 * MINUTE)).toBe("asked");
    expect(await w.messages()).toHaveLength(1);
    expect((await w.get(run)).owed).toMatchObject({ step: "session", asked: w.ids.conv });
  });

  test("a stop that promised a restart no machine can give is told anew", async () => {
    const w = await world({ reserved_for: "records" });
    const run = await w.newRun();
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.conv, { thread_state_status: "dormant", thread_state_at: Date.now() }));
    await w.cancel(run, { then: "requeue" });
    expect(await w.asks()).toHaveLength(0);
    await w.t.run(async (ctx: any) => { for (const d of await ctx.db.query("devices").collect()) await ctx.db.delete(d._id); });
    expect(await w.lookAfter(run, 16 * MINUTE)).toBe("asked");
    expect(await w.asks()).toHaveLength(1);
  });

  // The run is Ada's alone; its session is a teammate's that Ada may message.
  test("a session whose account may not read the run hears nothing of it, and is left its work while it does it", async () => {
    const w = await world();
    const theirs = await w.t.run(async (ctx: any) => {
      const team = await ctx.db.insert("teams", { name: "T", invite_code: "TEAM1234", created_at: 1 });
      const bob = await ctx.db.insert("users", { name: "Bob", team_id: team });
      for (const user_id of [w.ids.user, bob]) await ctx.db.insert("team_memberships", { user_id, team_id: team, role: "member", joined_at: 1, visibility: "full" });
      await ctx.db.patch(w.ids.user, { team_id: team });
      await ctx.db.patch(w.ids.conv, { active_task_id: undefined });
      const conv = await ctx.db.insert("conversations", { user_id: bob, team_id: team, is_private: false, team_visibility: "full", workspace: `team:${team}`, agent_type: "claude_code", session_id: "s-2", status: "active", message_count: 1, started_at: 1, updated_at: Date.now(), active_task_id: w.ids.task });
      expect(await canSendProductMessage(ctx, w.ids.user, await ctx.db.get(conv))).toBe(true);
      return conv;
    });
    const run = await w.newRun({ subject_conversation_id: theirs, spawner_conversation_id: undefined });
    await w.fail(run, "the private report");
    expect(await w.lookAfter(run, 16 * MINUTE)).toBe("session");
    expect(await w.messages()).toHaveLength(0);
    await w.t.run((ctx: any) => ctx.db.patch(theirs, { updated_at: Date.now() - 24 * 60 * MINUTE }));
    expect(await w.lookAfter(run, 16 * MINUTE)).toBe("taken_over");
    expect((await w.messages()).filter((m) => m.conversation_id === theirs)).toHaveLength(0);
  });

  test("a session at work on the task keeps the change, though another was told of the stop", async () => {
    for (const took_over of [false, true]) {
      const w = await world();
      const run = await w.newRun();
      await w.fail(run, "tests failed");
      await w.t.run(async (ctx: any) => {
        const r = await ctx.db.get(run);
        await ctx.db.patch(run, { owed: { ...r.owed, asked: w.ids.conv, asked_at: Date.now() - 180 * MINUTE, ...(took_over ? { took_over } : {}) } });
        await ctx.db.patch(w.ids.conv, { active_task_id: undefined, updated_at: Date.now() - 24 * 60 * MINUTE });
      });
      const worker = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.ids.user, agent_type: "claude_code", session_id: "s-2", status: "active", message_count: 1, started_at: 1, updated_at: Date.now(), active_task_id: w.ids.task }));
      expect(await w.t.mutation(internal.owedChanges.look, { run_id: run })).toBe("session");
      expect((await w.get(worker)).active_task_id).toBe(w.ids.task);
      expect(await w.handed()).toHaveLength(0);
      await w.t.run((ctx: any) => ctx.db.patch(worker, { updated_at: Date.now() - 24 * 60 * MINUTE }));
      expect(await w.t.mutation(internal.owedChanges.look, { run_id: run })).toBe(took_over ? "takeover" : "taken_over");
    }
  });

  // Ada ran it and has left the team since; the task is Bob's.
  test("an account that may no longer work on the task starts no session on it, and a person who can is told", async () => {
    const w = await world();
    const bob = await w.t.run(async (ctx: any) => {
      const team = await ctx.db.insert("teams", { name: "T", invite_code: "TEAM1234", created_at: 1 });
      const user = await ctx.db.insert("users", { name: "Bob", team_id: team });
      await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "member", joined_at: 1, visibility: "full" });
      await ctx.db.patch(w.ids.task, { user_id: user, team_id: team, workspace: `team:${team}` });
      return user;
    });
    const run = await w.newRun();
    await w.fail(run, "tests failed");
    await w.loseSession();
    const before = await w.t.run(async (ctx: any) => (await ctx.db.query("conversations").collect()).length);
    await w.t.mutation(internal.owedChanges.look, { run_id: run });
    await w.t.mutation(internal.owedChanges.look, { run_id: run });
    expect(await w.t.run(async (ctx: any) => (await ctx.db.query("conversations").collect()).length)).toBe(before);
    expect((await w.get(run)).owed.took_over).toBeUndefined();
    expect((await w.handed()).map((n) => n.recipient_user_id)).toEqual([bob]);
  });

  test("stopping an older run of the task leaves the newest one's record", async () => {
    for (const extra of [{ then: "replaced", reason: "a newer run carries it" }, { from_session: undefined }]) {
      const w = await world();
      const older = await w.newRun({ created_at: Date.now() - 60 * MINUTE });
      const newer = await w.newRun();
      await w.fail(newer, "tests failed");
      await w.cancel(older, extra);
      expect(await w.lookAfter(newer, 16 * MINUTE)).toBe("asked");
    }
  });

  // Bob's task was shared when Ada ran it, and is private now. She is still in the team it is routed to.
  test("an account that may no longer read the task starts no session on it", async () => {
    const w = await world();
    const bob = await w.t.run(async (ctx: any) => {
      const team = await ctx.db.insert("teams", { name: "T", invite_code: "TEAM1234", created_at: 1 });
      const user = await ctx.db.insert("users", { name: "Bob", team_id: team });
      for (const u of [user, w.ids.user]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: 1, visibility: "full" });
      await ctx.db.patch(w.ids.task, { user_id: user, team_id: team, workspace: `user:${user}` });
      return user;
    });
    const run = await w.newRun();
    await w.fail(run, "tests failed");
    await w.loseSession();
    const before = await w.t.run(async (ctx: any) => (await ctx.db.query("conversations").collect()).length);
    await w.t.mutation(internal.owedChanges.look, { run_id: run });
    expect(await w.t.run(async (ctx: any) => (await ctx.db.query("conversations").collect()).length)).toBe(before);
    expect((await w.handed()).map((n) => n.recipient_user_id)).toEqual([bob]);
  });

  test("of two runs of one change, the live one carries it: a duplicate's stop asks nothing, and the other's failure is owed and told", async () => {
    for (const then of ["replaced", undefined]) {
      const w = await world();
      const first = await w.newRun({ created_at: Date.now() - 60 * MINUTE });
      const duplicate = await w.newRun();
      await w.cancel(duplicate, { reason: "the first run carries it", ...(then ? { then } : {}) });
      expect((await w.get(duplicate)).owed).toBeUndefined();
      expect(await w.asks()).toHaveLength(0);
      await w.fail(first, "tests failed");
      expect((await w.get(first)).owed).toBeDefined();
      expect(await w.t.mutation(internal.runStopTell.tellFailed, { run: first, at: Date.now() })).toBe(true);
      expect(await w.asks()).toHaveLength(1);
      expect(await w.lookAfter(first, 16 * MINUTE)).toBe("asked");
      expect((await w.get(duplicate)).owed).toBeUndefined();
    }
  });

  test("a duplicate that fails beside a live run tells nobody to start again", async () => {
    const w = await world();
    await w.newRun({ created_at: Date.now() - 60 * MINUTE });
    const duplicate = await w.newRun();
    await w.fail(duplicate, "tests failed");
    expect((await w.get(duplicate)).owed).toBeUndefined();
    expect(await w.t.mutation(internal.runStopTell.tellFailed, { run: duplicate, at: Date.now() })).toBe(false);
    expect(await w.asks()).toHaveLength(0);
  });

  test("a change that landed leaves nothing to the next one on its task", async () => {
    const w = await world();
    const first = await w.newRun({ created_at: Date.now() - 90 * 60 * MINUTE });
    await w.fail(first, "tests failed");
    await w.t.run(async (ctx: any) => { const r = await ctx.db.get(first); const since = Date.now() - 72 * 60 * MINUTE; await ctx.db.patch(first, { owed: { ...r.owed, since, stopped_at: since, told_at: since, took_over: true } }); });
    await w.landed(Date.now() - 60 * MINUTE);
    expect(await w.t.mutation(internal.owedChanges.look, { run_id: first })).toBe("settled");
    const next = await w.newRun();
    const at = Date.now();
    await w.fail(next, "tests failed");
    const { owed } = await w.get(next);
    expect(owed.since).toBeGreaterThanOrEqual(at);
    expect([owed.told_at, owed.took_over]).toEqual([undefined, undefined]);
    expect(await w.told()).toHaveLength(0);
    // It is asked and shown on its own account.
    expect(await w.lookAfter(next, 5 * 60 * MINUTE)).toBe("asked");
    expect(await w.told()).toHaveLength(1);
  });

  test("a change still off main passes its record on to its next run", async () => {
    const w = await world();
    const first = await w.newRun();
    await w.fail(first, "tests failed");
    await w.t.run(async (ctx: any) => { const r = await ctx.db.get(first); await ctx.db.patch(first, { owed: { ...r.owed, since: r.owed.since - 60 * MINUTE, took_over: true } }); });
    const { since } = (await w.get(first)).owed;
    const next = await w.newRun();
    await w.fail(next, "tests failed");
    expect((await w.get(next)).owed).toMatchObject({ since, took_over: true });
  });

  test("once a new session has tried too, the person is told it is theirs, though they were told before", async () => {
    const w = await world();
    const run = await w.newRun();
    await w.fail(run, "tests failed");
    await w.t.run(async (ctx: any) => { const r = await ctx.db.get(run); await ctx.db.patch(run, { owed: { ...r.owed, told_at: 1, took_over: true } }); });
    await w.loseSession();
    await w.t.mutation(internal.owedChanges.look, { run_id: run });
    await w.t.mutation(internal.owedChanges.look, { run_id: run });
    expect(await w.handed()).toHaveLength(1);
    expect(await w.told()).toHaveLength(0);
  });

  test("a takeover that did nothing in time goes to the person; one at work does not", async () => {
    const w = await world();
    const run = await w.newRun();
    await w.fail(run, "tests failed");
    const askedAt = (asked_at: number) => w.t.run(async (ctx: any) => { const r = await ctx.db.get(run); await ctx.db.patch(run, { owed: { ...r.owed, took_over: true, asked_at } }); });
    await askedAt(Date.now() - 3 * 60 * MINUTE);
    await w.t.mutation(internal.owedChanges.look, { run_id: run });
    expect((await w.get(run)).owed.why).toBe("A session is still on it");
    expect(await w.handed()).toHaveLength(0);
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.conv, { updated_at: Date.now() - 24 * 60 * MINUTE }));
    await w.t.mutation(internal.owedChanges.look, { run_id: run });
    expect(await w.handed()).toHaveLength(1);
  });

  // An open session's process beats on whether it works or not: what it reports decides.
  test("an idle session holds nothing though its process beats on; one at work does", async () => {
    const HOUR = 60 * MINUTE;
    const cases: Array<[status: string, silentFor: number, holds: boolean, checked?: boolean]> = [
      ["idle", 30 * HOUR, false], ["done", 30 * HOUR, false], ["stopped", 30 * HOUR, false], ["dormant", 30 * HOUR, false], ["dormant", HOUR, true],
      ["working", 20 * MINUTE, true], ["working", 2 * HOUR, false], ["permission_blocked", 20 * MINUTE, true],
      ["waiting", 20 * MINUTE, true], ["waiting", 2 * HOUR, false], ["waiting", 2 * HOUR, true, true],
    ];
    for (const took_over of [false, true]) {
      for (const [agent_status, silentFor, holds, checked] of cases) {
        const w = await world();
        const run = await w.newRun();
        await w.fail(run, "tests failed");
        const now = Date.now();
        await w.t.run(async (ctx: any) => {
          const r = await ctx.db.get(run);
          await ctx.db.patch(run, { owed: { ...r.owed, told_at: 1, asked_at: now - 29 * HOUR, ...(took_over ? { took_over } : {}) } });
          await ctx.db.patch(w.ids.conv, { updated_at: now - silentFor });
          await ctx.db.insert("managed_sessions", { session_id: "s-1", conversation_id: w.ids.conv, user_id: w.ids.user, pid: 1, started_at: now - 40 * HOUR, last_heartbeat: now, agent_status, agent_status_updated_at: now - 3 * HOUR, ...(checked ? { open_tasks: [OPEN_TASK], open_tasks_at: now - 3 * HOUR } : {}) });
        });
        const did = await w.t.mutation(internal.owedChanges.look, { run_id: run });
        expect([took_over, agent_status, silentFor, did]).toEqual([took_over, agent_status, silentFor, holds ? "session" : took_over ? "takeover" : "taken_over"]);
        expect(await w.handed()).toHaveLength(took_over && !holds ? 1 : 0);
      }
    }
  }, 60_000);

  // Owed for three days, told, and taken over once: what a change somebody gave up must not leave behind.
  const oldRecord = async (w: Awaited<ReturnType<typeof world>>, run: any) => w.t.run(async (ctx: any) => {
    const r = await ctx.db.get(run);
    const since = Date.now() - 72 * 60 * MINUTE;
    await ctx.db.patch(run, { owed: { ...r.owed, since, stopped_at: since, told_at: since, took_over: true } });
  });
  const startsAnew = async (w: Awaited<ReturnType<typeof world>>, run: any, at: number) => {
    const { owed } = await w.get(run);
    expect(owed.since).toBeGreaterThanOrEqual(at);
    expect([owed.told_at, owed.took_over]).toEqual([undefined, undefined]);
    expect([await w.told(), await w.handed()]).toEqual([[], []]);
  };

  test("a session out of usage for days gives its change up; one at a short or just printed limit keeps it", async () => {
    const HOUR = 60 * MINUTE;
    const limited = async (resetsIn: number, printedAgo: number) => {
      const w = await world();
      const run = await w.newRun();
      await w.fail(run, "Land waited its turns in line");
      const at = Date.now();
      // Its triggers go on firing into it, so it looks alive all the while.
      await w.t.run((ctx: any) => ctx.db.patch(w.ids.conv, { updated_at: at, pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: at - printedAgo, limit_resets: [at + resetsIn] }));
      return { w, run };
    };
    const week = await limited(7 * 24 * HOUR, 20 * MINUTE);
    expect(await week.w.lookAfter(week.run, 20 * MINUTE)).toBe("taken_over");
    const { owed } = await week.w.get(week.run);
    expect(owed).toMatchObject({ took_over: true, step: "takeover" });
    expect(owed.asked).not.toBe(week.w.ids.conv);
    // The new session has its own time: the first one's limit no longer counts.
    expect(await week.w.lookAfter(week.run, 10 * MINUTE)).toBe("takeover");
    // A park the server put back stores no reset: the session's own banner says when it ends.
    const weekly = new Date(Date.now() + 7 * 24 * HOUR).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });
    const at = (hours: number) => new Date(Date.now() + hours * HOUR).toLocaleTimeString("en-US", { timeZone: "UTC", hour: "numeric", minute: "2-digit" }).replace(" ", "").toLowerCase();
    const WEEK: Row = ["assistant", `You've hit your weekly limit · resets ${weekly}, 10am (UTC)`];
    const SHORT: Row = ["assistant", `You've hit your session limit · resets ${at(1)} (UTC)`];
    type Row = [role: string, content: string];
    const unstored = async (rows: Row[], limit_resets?: number[], printedAgo = 20 * MINUTE) => {
      const { w, run } = await limited(HOUR, printedAgo);
      await w.t.run(async (ctx: any) => {
        await ctx.db.patch(w.ids.conv, { limit_resets });
        for (const [i, [role, content]] of rows.entries()) await ctx.db.insert("messages", { conversation_id: w.ids.conv, role, content, timestamp: Date.now() - (20 + rows.length - i) * MINUTE });
      });
      return w.lookAfter(run, 20 * MINUTE);
    };
    expect(await unstored([WEEK])).toBe("taken_over");
    expect(await unstored([["user", "go on"], WEEK, WEEK])).toBe("taken_over");
    // The list was stored empty: the server could not read the date then.
    expect(await unstored([WEEK], [])).toBe("taken_over");
    // Nor can it now: only a stop as long as a session may take says the session is out of usage.
    const UNREAD: Row = ["assistant", "You've hit your weekly limit · resets in the new year"];
    expect(await unstored([UNREAD], [])).not.toBe("taken_over");
    expect(await unstored([UNREAD], [], 2 * HOUR)).toBe("taken_over");
    // It worked again after its week's limit, and is at a short one now: the change stays with it.
    expect(await unstored([WEEK, ["assistant", "The tests pass now."], SHORT])).not.toBe("taken_over");
    for (const [resetsIn, printedAgo] of [[HOUR, 20 * MINUTE], [7 * 24 * HOUR, MINUTE]]) {
      const { w, run } = await limited(resetsIn, printedAgo);
      expect(await w.lookAfter(run, 20 * MINUTE)).not.toBe("taken_over");
    }
  });

  test("a change the line was too long for asks for its turn again by itself when its sessions are out of usage, at the station that waited", async () => {
    // A pull request's stop names where it goes on; codecast's own names nothing, and goes back to what waited.
    for (const [took_over, waited, stop, resume] of [[false, "land__ship", "land__in_line"], [true, "land__ship", "land__in_line"], [false, "merge", "in_line", "pr"]] as const) {
      const w = await world();
      const run = await w.newRun({ current_node_id: stop });
      await w.t.run((ctx: any) => ctx.db.patch(w.ids.change, {
        nodes: [{ id: "start", type: "start", label: "Start" }, { id: "pr", type: "command", label: "PR" }, { id: waited, type: "command", label: "Land" }, { id: stop, type: "command", label: "Still in line", ...(resume ? { resume } : {}) }, { id: "exit", type: "exit", label: "Exit" }],
        edges: [{ from: "start", to: "pr" }, { from: "pr", to: waited }, { from: waited, to: stop }, { from: waited, to: "exit" }],
      }));
      await w.fail(run, "Land waited its turns in line");
      const now = Date.now();
      await w.t.run(async (ctx: any) => {
        const r = await ctx.db.get(run);
        await ctx.db.patch(run, { owed: { ...r.owed, asked: w.ids.conv, asked_at: now - 20 * MINUTE, ...(took_over ? { took_over } : {}) } });
        await ctx.db.patch(w.ids.conv, { pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: now - 20 * MINUTE, limit_resets: [now + 7 * 24 * 60 * MINUTE] });
      });
      const sessions = async () => (await w.t.run((ctx: any) => ctx.db.query("conversations").collect())).length;
      const before = await sessions();
      expect(await w.lookAfter(run, 20 * MINUTE)).toBe("restarted");
      const after = await w.get(run);
      expect(after.status).not.toBe("failed");
      expect(after).toMatchObject({ current_node_id: resume ?? waited, owed: { restarts: 1 } });
      expect([await sessions(), (await w.handed()).length]).toEqual([before, 0]);
    }
  });

  test("a look that throws leaves its reason on the change and is tried again, and the second in a row tells the person", async () => {
    const w = await world();
    const run = await w.newRun();
    await w.fail(run, "tests failed");
    // A wait for a time no date can hold: reading it throws.
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.task, { waits: [{ id: "w1", kind: "time", at: 1e17, state: "waiting", created_at: 1 }] }));
    const before = Date.now();
    expect(await w.t.mutation(internal.owedChanges.look, { run_id: run })).toBe("look_failed");
    const once = await w.get(run);
    expect(once.owed.why).toMatch(/^Codecast could not look at it: .+/);
    expect(once.owed_look_at).toBeGreaterThan(before);
    expect(await w.handed()).toHaveLength(0);
    for (let i = 0; i < 2; i++) await w.t.mutation(internal.owedChanges.look, { run_id: run });
    expect(await w.handed()).toHaveLength(1);
    // Once it can be read again, the look goes on as ever.
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.task, { waits: [] }));
    expect(await w.lookAfter(run, 20 * MINUTE)).toBe("asked");
  });

  test("a change a person stopped leaves nothing to a later send, nor to a resume of the stopped run", async () => {
    for (const how of ["send", "resume"]) {
      const w = await world();
      const first = await w.newRun({ created_at: Date.now() - 73 * 60 * MINUTE });
      await w.fail(first, "tests failed");
      await oldRecord(w, first);
      const second = await w.newRun();
      await w.cancel(second, { from_session: undefined });
      expect((await w.get(first)).owed).toBeUndefined();
      const at = Date.now();
      const next = how === "send" ? await w.newRun() : second;
      if (how === "resume") await w.t.run((ctx: any) => ctx.db.patch(second, { status: "running", cancel_then: undefined }));
      await w.fail(next, "tests failed");
      await startsAnew(w, next, at);
    }
  });

  test("a task closed while owed and opened again starts a new record", async () => {
    const w = await world();
    const first = await w.newRun({ created_at: Date.now() - 73 * 60 * MINUTE });
    await w.fail(first, "tests failed");
    await oldRecord(w, first);
    await w.t.run(async (ctx: any) => {
      await recordTaskChange(ctx, w.ids.task, bySystem, [["status", "in_progress", "dropped"]], Date.now() - 60 * MINUTE);
      await recordTaskChange(ctx, w.ids.task, bySystem, [["status", "dropped", "in_progress"]], Date.now() - 30 * MINUTE);
    });
    const at = Date.now();
    const next = await w.newRun();
    await w.fail(next, "tests failed");
    await startsAnew(w, next, at);
  });

  test("a second stop for room promises no restart, as none comes", async () => {
    const w = await world();
    const run = await w.newRun();
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.conv, { thread_state_status: "dormant", thread_state_at: Date.now() }));
    await w.cancel(run, { then: "requeue" });
    expect(await w.get(run)).toMatchObject({ status: "running", owed: { restarts: 1 } });
    // A stop is told once per run: the first one's line is out of the way.
    await w.t.run(async (ctx: any) => { for (const m of await ctx.db.query("pending_messages").collect()) await ctx.db.delete(m._id); });
    await w.cancel(run, { then: "requeue" });
    expect(await w.get(run)).toMatchObject({ status: "failed", owed: { restarts: 1 } });
    const heard = (await w.messages()).map((m) => String(m.content));
    expect(heard).toHaveLength(1);
    expect(heard[0]).toContain("still has to ship");
  });
});
