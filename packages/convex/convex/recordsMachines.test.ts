// A machine reserved for its records (devices.reserved_for starting "records") takes no new work, whoever names it:
// no new session, run, move or line slot there, decided here so every installed CLI is covered. What already lives
// there goes on: its sessions' restarts and reconfigures, its own triggers, the runs already started.

import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { ORIGIN, PATH, RECORDS, setup, TOKEN } from "./recordsMachines.testkit";
import { drainStartQueue, enqueueStartSession, startQueuedOn } from "./lib/startQueue";
import { admitSubagent, drainFleet } from "./subagentFleet";
import { internal } from "./_generated/api";
import { createRunCore, queueRunOnDaemon, resumeRunCore, unplacedRunMachine } from "./workflow_runs";
import { queueTrialRun } from "./lineTrial";
import { startRoleRun } from "./orgLine";
import { findLinePool, lineHeld, slotRuns } from "./lib/linePlacement";
import { normalizeGitOrigin } from "@codecast/shared/contracts";
import { RECORDS_KEPT_NOTE } from "./lib/blockedWorkers";
import { performMoveSessionToDevice, performReassignToDevice, performReparentSessionToDevice } from "./devices";
import { performBeginSession, performCreateBatch, performFinishSession } from "./sessionMigrations";

describe("a new session", () => {
  test("named on a records machine is refused, and no empty session stays behind", async () => {
    const { create, starts, rows } = await setup();
    await expect(create({ target_device_id: "rec" })).rejects.toThrow(/records.*--device <another machine>/s);
    expect(await rows()).toEqual([]);
    expect(await starts()).toEqual([]);
  });

  test("on an open machine, or one reserved for anything else, starts as before", async () => {
    const { create, starts } = await setup();
    await create({ target_device_id: "lap" });
    await create({ target_device_id: "ci" });
    await create({ target_device_id: "line" });
    expect(await starts()).toEqual(["lap", "ci", "line"]);
  });
});

describe("a session that lives on a records machine goes on", () => {
  test("its restart starts there", async () => {
    const { t, user, starts, livingOn } = await setup();
    const id = await livingOn("rec");
    await t.run((ctx) => enqueueStartSession(ctx, user, { conversationId: id, agentType: "claude", targetDeviceId: "rec" }));
    expect((await starts()).at(-1)).toBe("rec");
  });

  test("its restart with no machine named stays there", async () => {
    const { t, user, starts, livingOn } = await setup();
    const id = await livingOn("rec");
    await t.run((ctx) => enqueueStartSession(ctx, user, { conversationId: id, agentType: "claude" }));
    expect((await starts()).at(-1)).toBe("rec");
  });

  test("it is reconfigured and restarts there", async () => {
    const { authed, starts, livingOn } = await setup();
    const id = await livingOn("rec");
    await authed.mutation(api.conversations.reconfigureSession, { conversation_id: id, effort: "high" });
    expect((await starts()).at(-1)).toBe("rec");
  });
});

describe("a new session born owned by its machine", () => {
  test("a fork of a session that lives on a records machine is refused, and no fork stays behind", async () => {
    const { authed, rows, livingOn } = await setup();
    const id = await livingOn("rec");
    await expect(authed.mutation(api.conversations.forkFromMessage, { conversation_id: String(id) })).rejects.toThrow(/reserved for its records/);
    expect((await rows()).map((r) => String(r._id))).toEqual([String(id)]);
  });

  test("a quick session on a cloud host reserved for its records is refused, and no row stays behind", async () => {
    const { authed, rows } = await setup();
    await expect(authed.mutation(api.conversations.createQuickSession, { project_path: PATH, git_root: PATH, cloud_device_id: "box" })).rejects.toThrow(/reserved for its records/);
    expect(await rows()).toEqual([]);
  });

  test("a session created to run on such a cloud host is refused, and no row stays behind", async () => {
    const { create, rows } = await setup();
    await expect(create({ cloud_device_id: "box", target_device_id: "box" })).rejects.toThrow(/reserved for its records/);
    expect(await rows()).toEqual([]);
  });

  test("a shared spawn parked on such a cloud host is refused, and no row stays behind", async () => {
    const { t, rows } = await setup();
    await expect(t.mutation(api.spawn.createSessionFromCli, { api_token: TOKEN, agent_type: "claude_code", project_path: PATH, git_root: PATH, cloud_workspace: "shared", cloud_device_id: "box", cloud_checkout_path: PATH } as any)).rejects.toThrow(/reserved for its records/);
    expect(await rows()).toEqual([]);
  });

  test("a session parked on the host before the reservation is not placed there after it", async () => {
    const { authed, t, reserve } = await setup();
    await reserve("box", null);
    const id = await authed.mutation(api.conversations.createQuickSession, { project_path: PATH, git_root: PATH, cloud_device_id: "box" });
    await reserve("box");
    await expect(t.mutation(api.cloud.placeConversation, { api_token: TOKEN, conversation_id: id as any, device_id: "box", project_path: PATH, start: true } as any)).rejects.toThrow(/reserved for its records/);
    await expect(t.mutation(api.cloud.claimSharedCheckout, { api_token: TOKEN, conversation_id: id as any, device_id: "box", project_path: PATH } as any)).rejects.toThrow(/reserved for its records/);
  });

  test("a session is not parked on such a cloud host", async () => {
    const { t, user, create } = await setup();
    const id = await create({ target_device_id: "lap" });
    const { parkOnCloudHost } = await import("./cloudPlacement");
    await expect(t.run(async (ctx) => parkOnCloudHost(ctx as any, user, await ctx.db.get(id as any), "box", {}))).rejects.toThrow(/kept for its records/);
  });
});

describe("a new run", () => {
  const runs = (t: any) => t.run((ctx: any) => ctx.db.query("workflow_runs").collect());
  const cli = (t: any, o: Record<string, unknown>) => t.mutation(api.workflow_runs.createFromCli, { api_token: TOKEN, workflow_name: "a-flow", project_path: PATH, ...o });

  test("placed on a records machine by name is refused before anything starts, and the placement question says why", async () => {
    const { t } = await setup();
    const asked = await t.query(api.runPlacement.check, { api_token: TOKEN, place_device: "rec", place_origin: ORIGIN, workflow_name: "a-flow", nodes: [] });
    expect(asked).toMatchObject({ refusal: expect.stringMatching(/reserved for its records.*--device <another machine>/s) });
    expect(await t.query(api.runPlacement.check, { api_token: TOKEN, place_device: "lap", place_origin: ORIGIN, workflow_name: "a-flow", nodes: [] })).toEqual({ project_path: PATH });
    await expect(cli(t, { detach: true, run_on_device: "lap", place_device: "rec", place_origin: ORIGIN })).rejects.toThrow(/reserved for its records/);
    expect(await runs(t)).toEqual([]);
  });

  test("started on a records machine (detached there) is refused, and no run stays behind", async () => {
    const { t } = await setup();
    await expect(cli(t, { detach: true, run_on_device: "rec" })).rejects.toThrow(/a-flow did not start: .*reserved for its records/);
    expect(await runs(t)).toEqual([]);
  });

  test("started by a session that lives on a records machine is refused", async () => {
    const { t, livingOn } = await setup();
    const spawner = await livingOn("rec");
    await expect(cli(t, { spawner_session: String(spawner) })).rejects.toThrow(/reserved for its records/);
  });

  test("placed from a records machine on another machine starts", async () => {
    const { t } = await setup();
    const out = await cli(t, { detach: true, run_on_device: "rec", place_device: "lap", place_origin: ORIGIN });
    expect(out).toMatchObject({ runner_device: "lap" });
  });

  test("a run with a stand-in starter starts where it is asked from, whatever machine the stand-in lives on", () => {
    expect(unplacedRunMachine({}, { owner_device_id: "rec" })).toBeUndefined();
    expect(unplacedRunMachine({ spawner_session: "s" }, { owner_device_id: "rec" })).toBe("rec");
    expect(unplacedRunMachine({ run_on_device: "lap", spawner_session: "s" }, { owner_device_id: "rec" })).toBe("lap");
  });

  test("a trial run queued on a records machine is refused before its run is made", async () => {
    const { t, user } = await setup();
    await expect(t.run((ctx) => queueTrialRun(ctx as any, user, { short_id: "ct-1" } as any, {} as any, "rec", Date.now()))).rejects.toThrow(/ct-1 did not start: .*reserved for its records/);
    expect(await runs(t)).toEqual([]);
  });

  test("made from the web, with no machine named, never goes to a records machine, even one that alone holds its checkout", async () => {
    // Routing by path skips every reserved machine, and this path names no starter: nothing of its own to check.
    const { t, user, authed } = await setup();
    const only = "/home/u/only-there";
    const workflow = await t.run(async (ctx) => {
      for (const d of await ctx.db.query("devices").collect()) await ctx.db.patch(d._id, { local_project_roots: d.device_id === "rec" ? [only] : [] });
      return ctx.db.insert("workflows", { user_id: user, name: "a-flow", slug: "a-flow", nodes: [], edges: [], created_at: 1, updated_at: 1 } as any);
    });
    await authed.mutation(api.workflow_runs.create, { workflow_id: workflow, project_path: only });
    const sent = await t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect()).filter((c) => c.command === "run_workflow").map((c) => c.target_device_id));
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toBe("rec");
  });

  test("a new role run without a pool cannot inherit its anchor's reserved machine", async () => {
    const { t, user, livingOn } = await setup();
    const spawner = await livingOn("rec");
    await expect(t.run(async (ctx) => {
      const { run_id } = await createRunCore(ctx, user, { workflow_name: "a-flow", project_path: PATH, spawner_conversation_id: spawner });
      await queueRunOnDaemon(ctx, user, run_id);
    })).rejects.toThrow(/reserved for its records/);
    expect(await runs(t)).toEqual([]);
    expect(await t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect()).filter((c) => c.command === "run_workflow"))).toEqual([]);
  });

  test("startRoleRun without a pool refuses its standing session's records machine", async () => {
    const { t, user, livingOn } = await setup();
    const standing = await livingOn("rec");
    const anchor = await t.run((ctx) => ctx.db.insert("anchors", { scope_type: "user", scope_user_id: user, host_user_id: user, bot_user_id: user, conversation_id: standing, name: "A role", status: "active", created_at: 1 }));
    await expect(t.run((ctx) => startRoleRun(ctx, { anchor_id: anchor, host_user_id: user }, { slug: "a-flow", goal: "check", now: Date.now() }))).rejects.toThrow(/reserved for its records/);
    expect(await runs(t)).toEqual([]);
  });

  test("new role runs still use an open anchor, and existing runs can resume on records machines", async () => {
    const { t, user, livingOn } = await setup();
    const spawner = await livingOn("lap");
    const run = await t.run(async (ctx) => {
      const { run_id } = await createRunCore(ctx, user, { workflow_name: "a-flow", project_path: PATH, spawner_conversation_id: spawner });
      await queueRunOnDaemon(ctx, user, run_id);
      return run_id;
    });
    await t.run(async (ctx) => {
      await ctx.db.patch(run, { status: "paused", runner_device: "rec" });
      await resumeRunCore(ctx, user, run);
    });
    const targets = await t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect()).filter((c) => c.command === "run_workflow").map((c) => c.target_device_id));
    expect(targets).toEqual(["lap", "rec"]);
    await expect(t.run((ctx) => queueRunOnDaemon(ctx, user, run, { device: "rec" }))).rejects.toThrow(/reserved for its records/);
  });

  test("a records machine offers no line slot, as a machine held from line runs", () => {
    expect(slotRuns({ reserved_for: RECORDS }, { runs: 3 })).toBe(0);
    expect(lineHeld({ reserved_for: RECORDS })).toBe(true);
    expect(slotRuns({ reserved_for: "ci: a pool" }, { runs: 3 })).toBe(3);
    expect(slotRuns({}, { runs: 3 })).toBe(3);
  });
});

describe("a station of a run", () => {
  /** A run on `device` and its session; `status` the run's. */
  const runOn = async (t: any, user: any, device: string, status: "running" | "completed") => t.run(async (ctx: any) => {
    const run = await ctx.db.insert("workflow_runs", { user_id: user, status, node_statuses: [], runner_device: device, workflow_name: "a-flow", created_at: 1, updated_at: 1 } as any);
    const conv = await ctx.db.insert("conversations", { user_id: user, session_id: `run-${String(run)}`, agent_type: "claude_code", status: "active", started_at: 1, updated_at: 1, message_count: 0, is_workflow_primary: true, workflow_run_id: run, owner_device_id: device } as any);
    return conv;
  });
  const station = (t: any, parent: any) => t.mutation(api.spawn.createSessionFromCli, { api_token: TOKEN, agent_type: "claude_code", project_path: PATH, git_root: PATH, device: "rec", parent_session: String(parent), workflow_station: true } as any);

  test("of a run going on on a records machine starts there", async () => {
    const { t, user, starts } = await setup();
    await station(t, await runOn(t, user, "rec", "running"));
    expect((await starts()).at(-1)).toBe("rec");
  });

  test("of a run that has ended is refused there", async () => {
    const { t, user } = await setup();
    await expect(station(t, await runOn(t, user, "rec", "completed"))).rejects.toThrow(/reserved for its records/);
  });

  test("a run already going on there is resumed there (cast workflow resume)", async () => {
    const { t, user } = await setup();
    const primary = await runOn(t, user, "rec", "running");
    const run = await t.run(async (ctx: any) => (await ctx.db.get(primary)).workflow_run_id);
    const { resumeRunCore } = await import("./workflow_runs");
    await t.run(async (ctx: any) => { await resumeRunCore(ctx, user, run); });
    const sent = await t.run(async (ctx: any) => (await ctx.db.query("daemon_commands").collect()).filter((c: any) => c.command === "run_workflow").map((c: any) => c.target_device_id));
    expect(sent).toEqual(["rec"]);
  });

  test("named a station without a run behind it is refused there", async () => {
    const { t, livingOn } = await setup();
    await expect(station(t, await livingOn("lap"))).rejects.toThrow(/reserved for its records/);
  });
});

// Moves are lib/machineChange's rule, in its words (heldMachineClaims.test.ts, devices.heldMoves.test.ts).
describe("a move", () => {
  test("of a session to a records machine is refused before anything is written, three ways", async () => {
    const { t, user, livingOn } = await setup();
    const id = await livingOn("lap");
    await expect(t.run((ctx) => performMoveSessionToDevice(ctx as any, user, { conversation_id: id, owner_device_id: "rec", project_path: PATH }))).rejects.toThrow(/kept for its records/);
    await expect(t.run((ctx) => performReassignToDevice(ctx as any, user, { conversation_id: id, device_id: "rec" }))).rejects.toThrow(/kept for its records/);
    await expect(t.run((ctx) => performReparentSessionToDevice(ctx as any, user, { session_id: String(id), device_id: "rec" }))).rejects.toThrow(/kept for its records/);
    expect((await t.run((ctx) => ctx.db.get(id)))?.owner_device_id).toBe("lap");
  });

  test("of a session to the machine it lives on, a records machine, is no new work", async () => {
    const { t, user, livingOn } = await setup();
    const id = await livingOn("rec");
    await t.run((ctx) => performReassignToDevice(ctx as any, user, { conversation_id: id, device_id: "rec" }));
  });

  test("from a records machine to another machine goes through", async () => {
    const { t, user, livingOn } = await setup();
    const id = await livingOn("rec");
    await t.run((ctx) => performReassignToDevice(ctx as any, user, { conversation_id: id, device_id: "lap" }));
    expect((await t.run((ctx) => ctx.db.get(id)))?.owner_device_id).toBe("lap");
  });
});

describe("a migration", () => {
  const sessionWithTranscript = async (t: any, livingOn: any) => {
    const id = await livingOn("lap");
    return id;
  };

  test("to a records machine is left out when it is asked for, with the reason", async () => {
    const { t, user, livingOn } = await setup();
    const id = await sessionWithTranscript(t, livingOn);
    const batch = await t.run((ctx: any) => performCreateBatch(ctx, user, { conversation_ids: [String(id)], to_device_id: "box" }));
    expect(batch).toMatchObject({ rows: [], skipped: [{ reason: expect.stringMatching(/kept for its records/) }] });
  });

  test("not begun when the machine is reserved is refused at its start, with nothing stopped at its source", async () => {
    const { t, user, livingOn, reserve } = await setup();
    const id = await sessionWithTranscript(t, livingOn);
    await reserve("box", null);
    const batch = await t.run((ctx: any) => performCreateBatch(ctx, user, { conversation_ids: [String(id)], to_device_id: "box" }));
    await reserve("box");
    const row: any = batch.rows[0];
    const begun = await t.run((ctx: any) => performBeginSession(ctx, user, { migration_id: row.migration_id, device_id: row.executor_device_id ?? "lap" }));
    expect(begun).toMatchObject({ ok: false, reason: expect.stringMatching(/kept for its records/) });
    expect(await t.run((ctx: any) => ctx.db.query("daemon_commands").collect()).then((c: any[]) => c.filter((x) => /quiesce|stop/.test(x.command)))).toEqual([]);
  });

  test("begun before the machine was reserved does not finish there, and the session stays where it was", async () => {
    const { t, user, livingOn, reserve } = await setup();
    const id = await sessionWithTranscript(t, livingOn);
    await reserve("box", null);
    const batch = await t.run((ctx: any) => performCreateBatch(ctx, user, { conversation_ids: [String(id)], to_device_id: "box" }));
    const row: any = batch.rows[0];
    const begun = await t.run((ctx: any) => performBeginSession(ctx, user, { migration_id: row.migration_id, device_id: row.executor_device_id ?? "lap" }));
    expect(begun).toMatchObject({ ok: true });
    await reserve("box");
    const finished = await t.run((ctx: any) => performFinishSession(ctx, user, { migration_id: row.migration_id, project_path: PATH }));
    expect(finished).toMatchObject({ ok: false, reason: expect.stringMatching(/kept for its records/) });
    expect((await t.run((ctx: any) => ctx.db.get(id))).owner_device_id).toBe("lap");
  });
});

describe("the start queue", () => {
  /** Two sessions waiting in the queue for `first` and `second`, queued before any reservation. */
  const queued = async (t: any, create: any, first: string, second: string) => {
    const a = await create({ target_device_id: "lap" });
    const b = await create({ target_device_id: "lap" });
    await t.run(async (ctx: any) => {
      for (const [id, device, key] of [[a, first, 1], [b, second, 2]] as const) {
        await ctx.db.patch(id, { owner_device_id: undefined, start_queue_key: key, start_queue: { at: key, rank: 0, device, start: { agentType: "claude", projectPath: PATH, targetDeviceId: device } } });
      }
      for (const c of await ctx.db.query("daemon_commands").collect()) await ctx.db.delete(c._id);
    });
    return { a, b };
  };

  test("a row for a records machine leaves the queue with the refusal when drawn, and the row behind it starts", async () => {
    const { t, user, create, starts } = await setup();
    const { a, b } = await queued(t, create, "rec", "lap");
    await t.run(async (ctx: any) => { await drainStartQueue(ctx, user); });
    const [rowA, rowB] = await t.run(async (ctx: any) => [await ctx.db.get(a), await ctx.db.get(b)]);
    expect(rowA).toMatchObject({ session_error: expect.stringMatching(/reserved for its records/) });
    expect(rowA.start_queue_key).toBeUndefined();
    expect(rowB.start_queue_key).toBeUndefined();
    expect(await starts()).toEqual(["lap"]);
  });

  test("a person who starts or moves a queued row onto a records machine is refused, and the row stays queued as it was", async () => {
    const { t, create } = await setup();
    const { a } = await queued(t, create, "lap", "lap");
    await expect(t.run((ctx: any) => startQueuedOn(ctx, a, "rec"))).rejects.toThrow(/reserved for its records/);
    const row = await t.run((ctx: any) => ctx.db.get(a));
    expect(row.start_queue_key).toBe(1);
    expect(row.start_queue.device).toBe("lap");
  });
});

describe("a trigger fired on a records machine", () => {
  const trigger = (t: any, user: any, fields: Record<string, unknown>) => t.run((ctx: any) => ctx.db.insert("agent_tasks", {
    user_id: user, title: "a check", prompt: "look", schedule_type: "once", mode: "apply", status: "scheduled", retry_count: 0, run_count: 0,
    created_at: 1, run_at: 1, created_device_id: "rec", ...fields,
  } as any));
  const due = (t: any) => t.query(api.agentTasks.getDueTasks, { api_token: TOKEN }).then((r: any[]) => r.map((x) => String(x._id)));
  const claim = (t: any, task: any) => t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: task, daemon_id: "d1" });

  test("fires for a session that lives there, its own and a --spawn one", async () => {
    const { t, user, livingOn } = await setup();
    const there = await livingOn("rec");
    const own = await trigger(t, user, { originating_conversation_id: there });
    const spawned = await trigger(t, user, { created_by_conversation_id: there });
    expect((await due(t)).sort()).toEqual([String(own), String(spawned)].sort());
    expect(await claim(t, own)).toMatchObject({ status: "running" });
    expect(await claim(t, spawned)).toMatchObject({ status: "running" });
  });

  test("starting a session for one that lives elsewhere, or for none, does not fire", async () => {
    const { t, user, livingOn } = await setup();
    const elsewhere = await livingOn("lap");
    const theirs = await trigger(t, user, { created_by_conversation_id: elsewhere });
    const nobodys = await trigger(t, user, {});
    expect(await claim(t, theirs)).toBeNull();
    expect(await claim(t, nobodys)).toBeNull();
    expect(await due(t)).toEqual([]);
  });

  test("on another reservation fires as before", async () => {
    const { t, user, livingOn } = await setup();
    const elsewhere = await livingOn("lap");
    const task = await trigger(t, user, { originating_conversation_id: elsewhere, created_device_id: "ci" });
    expect(await claim(t, task)).toMatchObject({ status: "running" });
  });
});

describe("what lives on a records machine goes on", () => {
  test("a message reaches a session that lives there", async () => {
    const { t, livingOn } = await setup();
    const id = await livingOn("rec");
    await t.mutation(api.pendingMessages.sendMessageToSession, { api_token: TOKEN, conversation_id: id, content: "hello" } as any);
    const pending = await t.run((ctx: any) => ctx.db.query("pending_messages").collect());
    expect(pending.map((p: any) => String(p.conversation_id))).toContain(String(id));
  });

  test("a session there starts work on another machine", async () => {
    const { t, starts, livingOn } = await setup();
    const there = await livingOn("rec");
    await t.mutation(api.spawn.createSessionFromCli, { api_token: TOKEN, agent_type: "claude_code", project_path: PATH, git_root: PATH, device: "lap", spawner_session: String(there) } as any);
    expect((await starts()).at(-1)).toBe("lap");
  });
});

describe("the lead of a reserved machine", () => {
  const set = (t: any, purpose: string, lead?: string) => t.mutation(api.deviceReservation.setDeviceReservation, { api_token: TOKEN, device_id: "rec", purpose, ...(lead ? { lead } : {}) });
  const rec = (t: any) => t.run(async (ctx: any) => (await ctx.db.query("devices").collect()).find((d: any) => d.device_id === "rec"));

  test("is set by full session id, kept by a reservation made again without one, and cleared when the machine opens", async () => {
    const { t, livingOn } = await setup();
    const lead = await livingOn("rec");
    await set(t, RECORDS, String(lead));
    expect((await rec(t)).lead_session_id).toBe(lead);
    await set(t, RECORDS);
    expect((await rec(t)).lead_session_id).toBe(lead);
    await set(t, "");
    const opened = await rec(t);
    expect([opened.reserved_for, opened.lead_session_id]).toEqual([undefined, undefined]);
  });

  test("the repair pass reaches every machine kept for its records, and leaves the reservation", async () => {
    const { t, livingOn } = await setup();
    const id = await livingOn("rec");
    await set(t, RECORDS);
    await t.run((ctx) => ctx.db.patch(id, { pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: Date.now(), session_error: RECORDS_KEPT_NOTE } as any));
    await t.mutation(internal.deviceReservation.repairKeptMachines, {});
    await new Promise((r) => setTimeout(r, 50));
    await t.finishInProgressScheduledFunctions();
    expect((await t.run((ctx) => ctx.db.get(id)))?.session_error).toBeUndefined();
    expect((await rec(t)).reserved_for).toBe(RECORDS);
  });

  test("a list of allowed sessions from an older command line is refused with the reason, and the reservation stands", async () => {
    const { t, livingOn } = await setup();
    const lead = await livingOn("rec");
    const allow = [{ conversation_id: lead, move: true }];
    await set(t, RECORDS, String(lead));
    await expect(t.mutation(api.deviceReservation.setDeviceReservation, { api_token: TOKEN, device_id: "rec", allow })).rejects.toThrow("is retired");
    expect(await rec(t)).toMatchObject({ lead_session_id: lead, reserved_for: RECORDS });
    expect((await rec(t)).records_allow).toBeUndefined();
    await set(t, "");
    expect((await rec(t)).lead_session_id).toBeUndefined();
  });

  test("is refused for a session that does not exist", async () => {
    const { t } = await setup();
    await expect(set(t, RECORDS, "jx0000000")).rejects.toThrow(/No session matches/);
  });

  test("is no exception: the lead starts nothing new there, and with the field empty its own work goes on", async () => {
    const { t, user, create, starts, livingOn } = await setup();
    const lead = await livingOn("rec");
    await set(t, RECORDS, String(lead));
    await expect(create({ target_device_id: "rec" })).rejects.toThrow(/reserved for its records/);
    await set(t, "");
    await set(t, RECORDS);
    expect((await rec(t)).lead_session_id).toBeUndefined();
    await t.run((ctx) => enqueueStartSession(ctx, user, { conversationId: lead, agentType: "claude" }));
    expect((await starts()).at(-1)).toBe("rec");
  });
});

describe("review points", () => {
  const queueOn = (t: any, user: any) => t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "T", created_at: 1, features: { work_queue: true } } as any);
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "member", joined_at: 1 } as any);
  });
  const commands = (t: any, kind: string) => t.run(async (ctx: any) => (await ctx.db.query("daemon_commands").collect()).filter((c: any) => c.command === kind));

  test("a move to a records machine is refused before it is queued: no command, no divider, owner unchanged", async () => {
    const { t, livingOn } = await setup();
    const id = await livingOn("lap");
    const before = await t.run((ctx: any) => ctx.db.query("messages").collect());
    await expect(t.mutation(api.devices.moveToRemote, { api_token: TOKEN, conversation_id: String(id), to_device_id: "rec" })).rejects.toThrow(/kept for its records/);
    expect(await commands(t, "move_to_device")).toEqual([]);
    expect((await t.run((ctx: any) => ctx.db.query("messages").collect())).length).toBe(before.length);
    expect((await t.run((ctx: any) => ctx.db.get(id))).owner_device_id).toBe("lap");
  });

  test("work queue on: a start naming a records machine is refused before it joins, and no row stays behind", async () => {
    const { t, user, create, rows } = await setup();
    await queueOn(t, user);
    await expect(create({ target_device_id: "rec" })).rejects.toThrow(/reserved for its records/);
    expect(await rows()).toEqual([]);
  });

  test("work queue off: a default that is a records machine is refused", async () => {
    const { t, user, livingOn } = await setup();
    const id = await livingOn("lap");
    await t.run((ctx: any) => ctx.db.patch(id, { owner_device_id: undefined }));
    await expect(t.run((ctx: any) => enqueueStartSession(ctx, user, { conversationId: id, agentType: "claude", targetDeviceId: "rec", targetIsDefault: true }))).rejects.toThrow(/reserved for its records/);
  });

  test("work queue on: a default that is a records machine queues and starts elsewhere", async () => {
    const { t, user, livingOn } = await setup();
    await queueOn(t, user);
    const id = await livingOn("lap");
    await t.run((ctx: any) => ctx.db.patch(id, { owner_device_id: undefined }));
    await t.run(async (ctx: any) => { await enqueueStartSession(ctx, user, { conversationId: id, agentType: "claude", targetDeviceId: "rec", targetIsDefault: true, queueable: true }); });
    const row = await t.run((ctx: any) => ctx.db.get(id));
    const sent = (await commands(t, "start_session")).map((c: any) => c.target_device_id);
    expect(row.session_error).toBeUndefined();
    expect(sent.at(-1)).not.toBe("rec");
    expect(sent.length).toBe(2);
  });

  test("a trigger that runs into its session fires, wherever that session lives now", async () => {
    const { t, user, livingOn } = await setup();
    const elsewhere = await livingOn("lap");
    const task = await t.run((ctx: any) => ctx.db.insert("agent_tasks", { user_id: user, title: "a check", prompt: "look", schedule_type: "once", mode: "apply", status: "scheduled", retry_count: 0, run_count: 0, created_at: 1, run_at: 1, created_device_id: "rec", originating_conversation_id: elsewhere } as any));
    expect(await t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: task, daemon_id: "d1" })).toMatchObject({ status: "running" });
  });

  test("a --spawn trigger refused there says why once, where cast trigger show reads it, and is then not handed out", async () => {
    const { t, user, livingOn } = await setup();
    const elsewhere = await livingOn("lap");
    const task = await t.run((ctx: any) => ctx.db.insert("agent_tasks", { user_id: user, title: "a check", prompt: "look", schedule_type: "once", mode: "apply", status: "scheduled", retry_count: 0, run_count: 0, created_at: 1, run_at: 1, created_device_id: "rec", created_by_conversation_id: elsewhere } as any));
    expect((await t.query(api.agentTasks.getDueTasks, { api_token: TOKEN })).map((x: any) => String(x._id))).toEqual([String(task)]);
    expect(await t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: task, daemon_id: "d1" })).toBeNull();
    expect((await t.run((ctx: any) => ctx.db.get(task))).last_run_summary).toMatch(/^Not started: .*reserved for its records/);
    expect(await t.query(api.agentTasks.getDueTasks, { api_token: TOKEN })).toEqual([]);
  });

  test("a fleet worker started while another session's slot settles is refused on its own row, and the rest of the mutation stands", async () => {
    const { t, user, livingOn } = await setup();
    const waiting = await livingOn("lap");
    const other = await livingOn("lap");
    await t.run((ctx: any) => ctx.db.patch(waiting, { owner_device_id: undefined, subagent_slot: "queued", subagent_slot_at: 1, subagent_caps: {}, subagent_slot_device: "rec", subagent_queued_start: { agentType: "claude", projectPath: PATH, targetDeviceId: "rec", createdAt: 1 } }));
    await t.run(async (ctx: any) => {
      await ctx.db.patch(other, { title: "settled" });
      await drainFleet(ctx, user);
    });
    const [w, o] = await t.run(async (ctx: any) => [await ctx.db.get(waiting), await ctx.db.get(other)]);
    expect(w.session_error).toMatch(/reserved for its records/);
    expect(o.title).toBe("settled");
    expect((await commands(t, "start_session")).map((c: any) => c.target_device_id)).not.toContain("rec");
  });

  test("placing a session that is not pending on a records cloud host is refused too", async () => {
    const { t, livingOn } = await setup();
    const id = await livingOn("lap");
    await expect(t.mutation(api.cloud.placeConversation, { api_token: TOKEN, conversation_id: id, device_id: "box", project_path: PATH, start: true } as any)).rejects.toThrow(/kept for its records/);
  });

  test("a fork of a session that lives there, run on another cloud host, starts", async () => {
    const { authed, livingOn, rows } = await setup();
    const id = await livingOn("rec");
    await authed.mutation(api.conversations.forkFromMessage, { conversation_id: String(id), cloud_device_id: "box2" } as any);
    expect((await rows()).length).toBe(2);
  });
});

describe("more refused paths", () => {
  test("a person's Run here to a records machine is refused", async () => {
    const { t, user, livingOn } = await setup();
    const id = await livingOn("lap");
    const { performRunHere } = await import("./sessionMigrations");
    await expect(t.run((ctx: any) => performRunHere(ctx, user, { conversation_id: String(id), device_id: "rec" }))).rejects.toThrow(/kept for its records/);
  });

  test("a move back from a cloud host that never began cannot go on without its source", async () => {
    const { t, user, livingOn, reserve } = await setup();
    const id = await livingOn("box2");
    await reserve("rec", null);
    const batch = await t.run((ctx: any) => performCreateBatch(ctx, user, { conversation_ids: [String(id)], to_device_id: "rec" }));
    await reserve("rec");
    const row: any = batch.rows[0];
    const { performResumeWithoutSource } = await import("./sessionMigrationResume");
    expect(await t.run((ctx: any) => performResumeWithoutSource(ctx, user, { migration_id: row.migration_id, reason: "source gone" }))).toMatchObject({ ok: false, reason: "row is queued" });
    expect((await t.run((ctx: any) => ctx.db.get(id))).owner_device_id).toBe("box2");
  });

  test("a worker of a session that lives on a records machine, sent there by its starter's machine, is refused", async () => {
    const { t, rows, livingOn } = await setup();
    const there = await livingOn("rec");
    const before = (await rows()).length;
    await expect(t.mutation(api.spawn.createSessionFromCli, { api_token: TOKEN, agent_type: "claude_code", project_path: PATH, git_root: PATH, spawner_session: String(there), spawn_device_id: "rec" } as any)).rejects.toThrow(/reserved for its records/);
    expect((await rows()).length).toBe(before);
  });
});

describe("after a refusal nothing is left to start the session another way", () => {
  const pendingOf = (t: any, id: any) => t.run(async (ctx: any) => (await ctx.db.query("pending_messages").collect()).filter((m: any) => String(m.conversation_id) === String(id)));

  test("a refused fleet worker keeps its first message on the row, leaves nothing to claim, and gives its slot to the next one waiting", async () => {
    const { t, user, livingOn, starts } = await setup();
    const parent = await livingOn("lap");
    const refused = await livingOn("lap");
    const next = await livingOn("lap");
    const before = (await starts()).length;
    await t.run(async (ctx: any) => {
      for (const [id, device, at] of [[refused, "rec", 1], [next, "lap", 2]] as const) {
        await ctx.db.patch(id, { owner_device_id: undefined, parent_conversation_id: parent, subagent_slot: "queued", subagent_slot_at: at, subagent_caps: { per_session: 1 }, subagent_slot_device: device, subagent_queued_start: { agentType: "claude", projectPath: PATH, targetDeviceId: device, createdAt: at, prompt: "do the thing" } });
      }
    });
    await t.run(async (ctx: any) => { await drainFleet(ctx, user); });
    const row = await t.run((ctx: any) => ctx.db.get(refused));
    expect(row.session_error).toMatch(/reserved for its records/);
    expect(row.session_error).not.toMatch(/do the thing/);
    expect((await pendingOf(t, refused)).map((m: any) => [m.content, m.status])).toEqual([["do the thing", "undeliverable"]]);
    expect(row.has_pending_messages).toBeFalsy();
    expect(await t.run(async (ctx: any) => (await ctx.db.query("subagent_slots").collect()).map((r: any) => String(r.conversation_id)))).toEqual([String(next)]);
    expect((await starts()).slice(before)).toEqual(["lap"]);
  });

  test("a queued row refused when drawn keeps its waiting message on the row, and no machine can claim it", async () => {
    const { t, user, create } = await setup();
    const id = await create({ target_device_id: "lap" });
    await t.run(async (ctx: any) => {
      await ctx.db.patch(id, { owner_device_id: undefined, start_queue_key: 1, start_queue: { at: 1, rank: 0, device: "rec", start: { agentType: "claude", projectPath: PATH, targetDeviceId: "rec" } } });
      await ctx.db.insert("pending_messages", { conversation_id: id, from_user_id: user, content: "the brief", status: "pending", created_at: 1, retry_count: 0 } as any);
      await ctx.db.patch(id, { has_pending_messages: true });
    });
    await t.run(async (ctx: any) => { await drainStartQueue(ctx, user); });
    const pending = await pendingOf(t, id);
    expect(pending.map((m: any) => [m.content, m.status])).toEqual([["the brief", "undeliverable"]]);
    expect((await t.run((ctx: any) => ctx.db.get(id))).has_pending_messages).toBe(false);
  });
});

test("a --spawn trigger's last summary survives its refusals and reaches its next run", async () => {
  const { t, user, livingOn, reserve } = await setup();
  const elsewhere = await livingOn("lap");
  const task = await t.run((ctx: any) => ctx.db.insert("agent_tasks", { user_id: user, title: "a check", prompt: "look", schedule_type: "recurring", mode: "apply", status: "scheduled", retry_count: 0, run_count: 3, created_at: 1, run_at: 1, created_device_id: "rec", created_by_conversation_id: elsewhere, last_run_summary: "found two things" } as any));
  const claim = () => t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: task, daemon_id: "d1" });
  const summary = async () => (await t.run((ctx: any) => ctx.db.get(task))).last_run_summary;
  expect(await claim()).toBeNull();
  expect(await summary()).toMatch(/^Not started: rec is reserved for its records \(records, until further notice\).*\nfound two things$/);
  await reserve("rec", "records, kept until the review ends");
  expect(await claim()).toBeNull();
  expect(await summary()).toMatch(/^Not started: rec is reserved for its records \(records, kept until the review ends\).*\nfound two things$/);
  await reserve("rec", null);
  const run = await claim();
  expect(run).toMatchObject({ status: "running", last_run_summary: "found two things" });
  expect(await summary()).toBe("found two things");
});

test("a pinned trigger polled by an older daemon says the machine's refusal first, once, and the daemon's when the machine opens", async () => {
  const { t, user, livingOn, reserve } = await setup();
  const elsewhere = await livingOn("lap");
  const task = await t.run((ctx: any) => ctx.db.insert("agent_tasks", { user_id: user, title: "a check", prompt: "look", schedule_type: "recurring", mode: "apply", agent_type: "claude", cc_account: "work", status: "scheduled", retry_count: 0, run_count: 1, created_at: 1, run_at: 1, created_device_id: "rec", created_by_conversation_id: elsewhere, last_run_summary: "found two things" } as any));
  const due = async (pins = {}) => (await t.query(api.agentTasks.getDueTasks, { api_token: TOKEN, ...pins })).length;
  const claim = (pins = {}) => t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: task, daemon_id: "d1", ...pins });
  const row = () => t.run((ctx: any) => ctx.db.get(task));
  expect(await due()).toBe(1);
  expect(await claim()).toBeNull();
  expect((await row()).last_run_summary).toMatch(/^Not started: rec is reserved for its records.*\nfound two things$/);
  expect([await due(), await due({ run_pins: true })]).toEqual([0, 0]);
  expect(await claim({ run_pins: true })).toBeNull();
  await reserve("rec", null);
  expect(await claim()).toBeNull();
  const told = await row();
  expect(told).toMatchObject({ status: "scheduled", last_run_failed: true, last_run_summary: expect.stringMatching(/^Failed: /) });
  expect(told.records_refusal_line).toBeUndefined();
  expect(await due()).toBe(0);
  expect(await claim({ run_pins: true })).toMatchObject({ status: "running", cc_account: "work" });
});

describe("the last review points", () => {
  test("a purpose with a line break still makes a one-line refusal, so a repeated claim changes nothing", async () => {
    const { t, user, livingOn, reserve } = await setup();
    await reserve("rec", "records\nuntil the review\tends");
    const elsewhere = await livingOn("lap");
    const task = await t.run((ctx: any) => ctx.db.insert("agent_tasks", { user_id: user, title: "a check", prompt: "look", schedule_type: "recurring", mode: "apply", status: "scheduled", retry_count: 0, run_count: 1, created_at: 1, run_at: 1, created_device_id: "rec", created_by_conversation_id: elsewhere, last_run_summary: "earlier" } as any));
    const claim = () => t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: task, daemon_id: "d1" });
    const summary = async () => (await t.run((ctx: any) => ctx.db.get(task))).last_run_summary;
    await claim();
    const once = await summary();
    expect(once).toBe("Not started: rec is reserved for its records (records until the review ends) and takes no new work. Choose another machine with --device <another machine>.\nearlier");
    await claim();
    expect(await summary()).toBe(once);
  });

  test("thirty workers waiting for a records machine are turned away in one drain, the open one behind them starts, and the rest of the mutation stands", async () => {
    const { t, user, livingOn, starts } = await setup();
    const parent = await livingOn("lap");
    const other = await livingOn("lap");
    const waiting: any[] = [];
    for (let i = 0; i < 30; i++) waiting.push(await livingOn("lap"));
    const open = await livingOn("lap");
    const before = (await starts()).length;
    await t.run(async (ctx: any) => {
      for (const [n, id] of waiting.entries()) await ctx.db.patch(id, { owner_device_id: undefined, parent_conversation_id: parent, subagent_slot: "queued", subagent_slot_at: n + 1, subagent_caps: { per_session: 1 }, subagent_slot_device: "rec", subagent_queued_start: { agentType: "claude", projectPath: PATH, targetDeviceId: "rec", createdAt: n + 1, prompt: `brief ${n}` } });
      await ctx.db.patch(open, { owner_device_id: undefined, parent_conversation_id: parent, subagent_slot: "queued", subagent_slot_at: 100, subagent_caps: { per_session: 1 }, subagent_slot_device: "lap", subagent_queued_start: { agentType: "claude", projectPath: PATH, targetDeviceId: "lap", createdAt: 100 } });
    });
    const started = await t.run(async (ctx: any) => {
      await ctx.db.patch(other, { title: "settled" });
      return drainFleet(ctx, user);
    });
    expect(started).toEqual([String(open)]);
    const rows = await t.run(async (ctx: any) => Promise.all(waiting.map((id) => ctx.db.get(id))));
    expect(rows.every((r: any) => /reserved for its records/.test(r.session_error) && r.subagent_slot === undefined)).toBe(true);
    expect((await t.run((ctx: any) => ctx.db.get(other))).title).toBe("settled");
    expect((await starts()).slice(before)).toEqual(["lap"]);
    const kept = await t.run(async (ctx: any) => (await ctx.db.query("pending_messages").collect()).filter((m: any) => m.status === "undeliverable").length);
    expect(kept).toBe(30);
  });

  test("an immediate worker refusal reaches its admission caller", async () => {
    const { t, user, livingOn } = await setup();
    const id = await livingOn("lap");
    await t.run((ctx: any) => ctx.db.patch(id, { owner_device_id: undefined }));
    await expect(t.run((ctx: any) => admitSubagent(ctx, id, user, { device: "rec", caps: { per_session: 4, per_machine: 4 } as any, start: { agentType: "claude", projectPath: PATH, targetDeviceId: "rec", createdAt: 1 } as any }))).rejects.toThrow(/reserved for its records/);
    expect((await t.run((ctx: any) => ctx.db.get(id))).subagent_slot).toBeUndefined();
  });

  test("a session held for a cast machine that is reserved for its records keeps its waiting message on the row", async () => {
    const { t, user, livingOn } = await setup();
    const id = await livingOn("lap");
    const machine = await t.run(async (ctx: any) => {
      await ctx.db.patch(id, { owner_device_id: undefined, has_pending_messages: true });
      await ctx.db.insert("pending_messages", { conversation_id: id, from_user_id: user, content: "start here", status: "pending", created_at: 1, retry_count: 0 } as any);
      return ctx.db.insert("cast_machines", { user_id: user, region: "r", status: "ready", device_id: "rec", held_conversation_ids: [id], launch_attempts: 0, created_at: 1, updated_at: 1 } as any);
    });
    await t.mutation(internal.castMachines.startHeld, { machine_id: machine, tries: 0 } as any);
    const row = await t.run((ctx: any) => ctx.db.get(id));
    expect(row.session_error).toMatch(/reserved for its records/);
    expect(row.has_pending_messages).toBe(false);
    const msgs = await t.run(async (ctx: any) => (await ctx.db.query("pending_messages").collect()).filter((m: any) => String(m.conversation_id) === String(id)));
    expect(msgs.map((m: any) => m.status)).toEqual(["undeliverable"]);
  });
});

for (const blockedFirst of [false, true]) {
  test(`a real summary with refusal-like wording survives a claim (previously blocked: ${blockedFirst})`, async () => {
    const { t, user, livingOn, reserve } = await setup();
    const elsewhere = await livingOn("lap");
    const summary = "Not started: laptop is reserved for its records until Friday.\nKeep this run's actual result.";
    if (!blockedFirst) await reserve("rec", null);
    const task = await t.run((ctx) => ctx.db.insert("agent_tasks", { user_id: user, title: "a check", prompt: "look", schedule_type: "recurring", mode: "apply", status: "scheduled", retry_count: 0, run_count: 1, created_at: 1, run_at: 1, created_device_id: "rec", created_by_conversation_id: elsewhere, last_run_summary: summary }));
    const claim = () => t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: task, daemon_id: "d1" });
    if (blockedFirst) {
      expect(await claim()).toBeNull();
      expect((await t.run((ctx) => ctx.db.get(task)))?.last_run_summary).toEndWith(`\n${summary}`);
      await reserve("rec", "records, another reason");
      expect(await claim()).toBeNull();
      expect((await t.run((ctx) => ctx.db.get(task)))?.last_run_summary).toEndWith(`\n${summary}`);
      await reserve("rec", null);
    }
    expect(await claim()).toMatchObject({ status: "running", last_run_summary: summary });
    const row = await t.run((ctx) => ctx.db.get(task));
    expect(row?.last_run_summary).toBe(summary);
    expect(row?.records_refusal_line).toBeUndefined();
  });
}

for (const full of [false, true]) {
  test(`public worker spawn on a records machine is refused even with a full fleet: ${full}`, async () => {
    const { t, livingOn, rows, starts } = await setup();
    const parent = await livingOn("lap");
    const spawn = (device: string) => t.mutation(api.spawn.createSessionFromCli, { api_token: TOKEN, agent_type: "claude_code", project_path: PATH, git_root: PATH, parent_session: String(parent), device, subagent_caps: { per_session: 1 }, spawn_device_id: "lap" });
    if (full) await spawn("lap");
    const before = (await rows()).map((r) => String(r._id));
    const sent = await starts();
    await expect(spawn("rec")).rejects.toThrow(/reserved for its records/);
    expect((await rows()).map((r) => String(r._id))).toEqual(before);
    expect(await starts()).toEqual(sent);
  });
}
for (const hasSpawner of [false, true]) {
  test(`foreground registration refuses the actual machine with spawner: ${hasSpawner}`, async () => {
    const { t, livingOn } = await setup();
    const spawner = hasSpawner ? await livingOn("lap") : undefined;
    await expect(t.mutation(api.workflow_runs.createFromCli, { api_token: TOKEN, workflow_name: "script", project_path: PATH, run_on_device: "rec", ...(spawner ? { spawner_session: String(spawner) } : {}) })).rejects.toThrow(/reserved for its records/);
    expect(await t.run((ctx) => ctx.db.query("workflow_runs").collect())).toEqual([]);
  });
}

describe("a session that has not run anywhere yet", () => {
  test("is not pointed at a records machine by a reconfigure, and nothing changes", async () => {
    const { t, authed, livingOn } = await setup();
    const id = await livingOn("lap");
    for (const more of [{ owner_device_id: undefined }, { owner_device_id: "box", cloud_placement: "pending", cloud_placement_token: "t" }]) {
      await t.run((ctx: any) => ctx.db.patch(id, more));
      const before = await t.run((ctx: any) => ctx.db.get(id));
      for (const field of ["target_device_id", "cloud_device_id"]) {
        await expect(authed.mutation(api.conversations.reconfigureSession, { conversation_id: id, [field]: "box", project_path: "/home/u/other" })).rejects.toThrow(/reserved for its records/);
        expect(await t.run((ctx: any) => ctx.db.get(id))).toEqual(before);
      }
    }
  });

  test("starts on a machine that is switched off when that one is named, as before", async () => {
    const { create, starts, reserve } = await setup();
    await reserve("ci", "off: account blocked");
    await create({ target_device_id: "ci" });
    expect(await starts()).toEqual(["ci"]);
  });
});

test("a cloud machine kept for its records under an older device id takes no new session, run or line slot under its new one", async () => {
  const { t, user, create, rows } = await setup();
  await t.run(async (ctx: any) => {
    const cloud_host = { managed_by: "lap", instance_id: "i-1", provider: "aws", state: "running", images: [], logins_held: [], at: Date.now() };
    for (const d of await ctx.db.query("devices").collect()) {
      if (d.device_id === "rec") await ctx.db.patch(d._id, { cloud_host });
      if (d.device_id === "lap") await ctx.db.patch(d._id, { git_plane: [] });
      if (d.device_id === "box2") await ctx.db.patch(d._id, { cloud_host, cli_version: "1.1.768", git_plane: [{ root: PATH, origin: ORIGIN, origin_ok: true }], line_slots: [{ origin: normalizeGitOrigin(ORIGIN), root: PATH, runs: 3 }] });
    }
  });
  await expect(create({ target_device_id: "box2" })).rejects.toThrow(/reserved for its records/);
  expect(await rows()).toEqual([]);
  expect(await t.query(api.runPlacement.check, { api_token: TOKEN, place_device: "box2", place_origin: ORIGIN, workflow_name: "a-flow", nodes: [] })).toMatchObject({ refusal: expect.stringMatching(/reserved for its records/) });
  const pool = await t.run((ctx: any) => findLinePool(ctx, { runner: String(user), project_path: PATH, now: Date.now() } as any));
  expect((pool as any).slots).toMatchObject([{ device: "box2", runs: 0, held: true }]);
});
