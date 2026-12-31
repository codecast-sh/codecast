// A run outlives its runner (cli workflow/runResume.ts): Resume hands a live
// run to the daemon of the machine that drove it, and a daemon's sweep reads
// the live runs it drove. Driven against the fake db like the gate tests.
import { describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { makeFakeDb } from "./testDb";
import { resumeFailedRunCore, resumeQueuedRun } from "./failedRunResume";
import { failStrandedPendingRuns, liveRunsForDevice, reaskRunCore, reportPreparing, resumeRunCore } from "./workflow_runs";
import { PREPARING_GONE_MS, RUN_WORKTREE_WAIT_MS, STRANDED_PENDING_MS } from "@codecast/shared/contracts/runStart";
import { hashToken } from "./apiTokens";

const HOST = "users_host" as any;
const MATE = "users_mate" as any;
const TEAM = "teams_acme" as any;
const RUN = "workflow_runs_run" as any;
const TOKEN = "resume-test-token";
const NOW = 1_800_000_000_000;

async function seed(run: Record<string, any> = {}) {
  const tables: Record<string, any[]> = {
    users: [{ _id: HOST, name: "Host" }, { _id: MATE, name: "Mate" }],
    teams: [{ _id: TEAM, name: "Acme" }],
    team_memberships: [
      { _id: "m1", user_id: HOST, team_id: TEAM, role: "admin" },
      { _id: "m2", user_id: MATE, team_id: TEAM, role: "member" },
    ],
    api_tokens: [{ _id: "token_host", user_id: HOST, token_hash: await hashToken(TOKEN) }],
    conversations: [{ _id: "conversations_hand", short_id: "jxhand1", session_id: "uuid-hand", user_id: HOST, team_id: TEAM, owner_device_id: "dev-laptop" }],
    managed_sessions: [],
    session_decisions: [],
    daemon_commands: [],
    workflow_runs: [{
      _id: RUN, user_id: HOST, status: "running", current_node_id: "decide", gate_node_id: "decide", gate_response: "S",
      node_statuses: [{ node_id: "card_write", status: "completed", outcome: "success", session_id: "jxhand1" }, { node_id: "decide", status: "running" }],
      workspace: `team:${TEAM}`, team_id: TEAM, created_at: NOW, updated_at: NOW,
      ...run,
    }],
  };
  const db = makeFakeDb(tables);
  return { ctx: { db } as any, tables };
}

const commandArgs = (tables: Record<string, any[]>) => tables.daemon_commands.map((c) => ({ command: c.command, device: c.target_device_id, args: JSON.parse(c.args) }));

describe("resumeRunCore", () => {
  test("hands a live run to the daemon of the machine its runner named", async () => {
    const { ctx, tables } = await seed({ runner_device: "dev-mini" });
    expect(await resumeRunCore(ctx, HOST, RUN)).toEqual({ ok: true });
    expect(commandArgs(tables)).toEqual([{ command: "run_workflow", device: "dev-mini", args: { workflow_run_id: RUN } }]);
    // The gate's answer stays on the row for the resumed runner to take.
    expect(tables.workflow_runs[0]).toMatchObject({ status: "running", gate_response: "S" });
    expect(tables.workflow_runs[0].resume_requested_at).toBeGreaterThan(0);
  });

  test("a run from before runners named their machine resumes where its last station ran", async () => {
    const { ctx, tables } = await seed();
    await resumeRunCore(ctx, HOST, RUN);
    expect(commandArgs(tables)[0].device).toBe("dev-laptop");
  });

  test("only the owner resumes, and only a live run", async () => {
    const { ctx, tables } = await seed({ runner_device: "dev-mini" });
    await expect(resumeRunCore(ctx, MATE, RUN)).rejects.toThrow("owner");
    const ended = await seed({ status: "failed" });
    await expect(resumeRunCore(ended.ctx, HOST, RUN)).rejects.toThrow("nothing to resume");
    expect(tables.daemon_commands).toEqual([]);
  });
});

describe("reaskRunCore", () => {
  const SD = "session_decisions_old" as any;
  const WF = "workflows_line" as any;
  async function waiting(run: Record<string, any> = {}, task: Record<string, any> = {}) {
    const w = await seed({ status: "paused", runner_device: "dev-mini", task_id: "tasks_cause", workflow_id: WF, gate_decision_id: SD, gate_prompt: "Ship this change?", gate_response: undefined, ...run });
    w.tables.tasks = [{ _id: "tasks_cause", short_id: "ct-9", title: "A problem", status: "in_review", user_id: HOST, team_id: TEAM, workspace: `team:${TEAM}`, created_at: NOW, updated_at: NOW, ...task }];
    w.tables.projects = [{ _id: "projects_trial", title: "Trial", line_trial: { by: HOST } }];
    w.tables.workflows = [{ _id: WF, slug: "line", nodes: [{ id: "card_write", type: "prompt" }, { id: "decide", type: "human" }] }];
    w.tables.session_decisions = [{ _id: SD, short_id: "sd-1", status: "pending", user_id: HOST, workflow_run_id: RUN, conversation_id: "conversations_hand", question: "Ship this change?", options: [], created_at: NOW }];
    return w;
  }

  test("records machines refuse a failed gate reask before writes, but keep a paused gate going", async () => {
    for (const check of [true, false]) {
      const { ctx, tables } = await waiting({ status: "failed" });
      tables.devices = [{ _id: "devices_mini", user_id: HOST, device_id: "dev-mini", label: "Mini", reserved_for: "records, until released" }];
      const before = structuredClone(tables);
      await expect(reaskRunCore(ctx, HOST, RUN, { check }, NOW + 1)).rejects.toThrow("Mini is kept for its records");
      expect(tables).toEqual(before);
      tables.workflow_runs[0].status = "paused";
      expect(await reaskRunCore(ctx, HOST, RUN, { check }, NOW + 1)).toMatchObject({ resumed_at: "decide" });
      expect(tables.daemon_commands.length).toBe(check ? 0 : 1);
    }
  });

  test("a waiting decision is asked again by the station that presents it, and the old one is withdrawn without failing the run", async () => {
    const { ctx, tables } = await waiting();
    expect(await reaskRunCore(ctx, HOST, RUN, { asker: "card_write" }, NOW + 1)).toEqual({ run_id: RUN, task: "ct-9", resumed_at: "card_write", replaced: "sd-1" });
    expect(tables.workflow_runs[0]).toMatchObject({ status: "running", current_node_id: "card_write", fresh_branch: true });
    expect(tables.workflow_runs[0].gate_decision_id).toBeUndefined();
    expect(tables.workflow_runs[0].gate_node_id).toBeUndefined();
    expect(tables.session_decisions[0].status).toBe("withdrawn");
    expect(commandArgs(tables)).toEqual([{ command: "run_workflow", device: "dev-mini", args: { workflow_run_id: RUN } }]);
  });

  test("a named station wins over the asker, and a gate with no asker is asked again where it stands", async () => {
    const named = await waiting();
    expect((await reaskRunCore(named.ctx, HOST, RUN, { at: "analyze", asker: "card_write" }, NOW + 1)).resumed_at).toBe("analyze");
    const bare = await waiting();
    expect((await reaskRunCore(bare.ctx, HOST, RUN, {}, NOW + 1)).resumed_at).toBe("decide");
  });

  test("a run that failed standing at its gate is asked again, and its blocked problem is unblocked", async () => {
    const { ctx, tables } = await waiting({ status: "failed", fail_reason: "hand killed", gate_node_id: undefined, gate_decision_id: undefined }, { status: "open", execution_status: "blocked", execution_concerns: "hand killed" });
    expect(await reaskRunCore(ctx, HOST, RUN, { asker: "card_write" }, NOW + 1)).toMatchObject({ resumed_at: "card_write", replaced: null });
    expect(tables.workflow_runs[0]).toMatchObject({ status: "running", current_node_id: "card_write" });
    expect(tables.workflow_runs[0].fail_reason).toBeUndefined();
    expect(tables.tasks[0].execution_status).toBeUndefined();
  });

  test("a run that failed inside the station presenting its gate, before the card was posted, is asked again there", async () => {
    const presenting = { status: "failed", current_node_id: "card_write", fail_reason: "Cancelled by user", gate_node_id: undefined, gate_decision_id: undefined };
    const { ctx, tables } = await waiting(presenting);
    tables.workflows[0].nodes = [{ id: "card_write", type: "prompt" }, { id: "decide", type: "human", asker: "card_write" }];
    expect(await reaskRunCore(ctx, HOST, RUN, {}, NOW + 1)).toMatchObject({ resumed_at: "card_write", replaced: null });
    expect(tables.workflow_runs[0]).toMatchObject({ status: "running", current_node_id: "card_write" });
    expect(commandArgs(tables)).toEqual([{ command: "run_workflow", device: "dev-mini", args: { workflow_run_id: RUN } }]);
  });

  test("a run whose runner never named its machine is asked again on the machine its command was sent to, and refused with none", async () => {
    const unnamed = { runner_device: undefined, node_statuses: [] };
    const sent = await waiting(unnamed);
    sent.tables.daemon_commands.push({ _id: "cmd_sent", user_id: HOST, command: "run_workflow", args: JSON.stringify({ workflow_run_id: RUN }), target_device_id: "dev-mini", created_at: NOW, executed_at: NOW + 3_000 });
    await reaskRunCore(sent.ctx, HOST, RUN, {}, NOW + 1);
    expect(commandArgs(sent.tables).slice(1)).toEqual([{ command: "run_workflow", device: "dev-mini", args: { workflow_run_id: RUN } }]);
    const none = await waiting(unnamed);
    await expect(reaskRunCore(none.ctx, HOST, RUN, {}, NOW + 1)).rejects.toThrow("The run names no machine to pick it up");
    expect(none.tables.daemon_commands).toEqual([]);
  });

  test("refused, or only checked, writes nothing: another person, a run not at a decision, a closed problem, a trial problem", async () => {
    const mate = await waiting();
    await expect(reaskRunCore(mate.ctx, MATE, RUN)).rejects.toThrow("owner");
    const working = await waiting({ status: "running", current_node_id: "implement", gate_node_id: undefined, gate_decision_id: undefined });
    await expect(reaskRunCore(working.ctx, HOST, RUN)).rejects.toThrow("not waiting on a decision");
    const midway = await waiting({ status: "failed", current_node_id: "card_write", gate_node_id: undefined, gate_decision_id: undefined });
    await expect(reaskRunCore(midway.ctx, HOST, RUN)).rejects.toThrow("did not end at one");
    const closed = await waiting({}, { status: "done" });
    await expect(reaskRunCore(closed.ctx, HOST, RUN)).rejects.toThrow("closed problem");
    const trial = await waiting({}, { project_id: "projects_trial" });
    await expect(reaskRunCore(trial.ctx, HOST, RUN)).rejects.toThrow("cast flow trial rerun ct-9 --reask");
    const checked = await waiting();
    expect(await reaskRunCore(checked.ctx, HOST, RUN, { asker: "card_write", check: true })).toMatchObject({ resumed_at: "card_write", replaced: null });
    expect(checked.tables.workflow_runs[0]).toMatchObject({ status: "paused", gate_decision_id: SD });
    for (const w of [mate, working, midway, closed, trial, checked]) expect(w.tables.daemon_commands).toEqual([]);
    expect(trial.tables.session_decisions[0].status).toBe("pending");
  });
});

describe("resumeFailedRunCore (cast workflow resume)", () => {
  async function failed(run: Record<string, any> = {}, task: Record<string, any> = {}) {
    const w = await seed({ status: "failed", current_node_id: "implement", gate_node_id: undefined, gate_response: undefined, fail_reason: "max_visits=3 exceeded on implement", runner_device: "dev-mini", task_id: "tasks_cause", ...run });
    w.tables.tasks = [{ _id: "tasks_cause", short_id: "ct-9", title: "A problem", status: "open", execution_status: "blocked", execution_concerns: "max_visits", user_id: HOST, team_id: TEAM, workspace: `team:${TEAM}`, created_at: NOW, updated_at: NOW, ...task }];
    w.tables.projects = [{ _id: "projects_trial", title: "Trial", line_trial: { by: HOST } }];
    return w;
  }

  test("a failed run goes on from the named station on its machine, as a new attempt, its problem unblocked", async () => {
    const { ctx, tables } = await failed();
    expect(await resumeFailedRunCore(ctx, HOST, RUN, "verify", {}, NOW + 1)).toEqual({ run_id: RUN, task: "ct-9", resumed_at: "verify", queued: false, from_start: false });
    expect(tables.workflow_runs[0]).toMatchObject({ status: "running", current_node_id: "verify", visits_reset_at: NOW + 1, fresh_branch: true });
    expect(tables.workflow_runs[0].fail_reason).toBeUndefined();
    expect(tables.tasks[0].execution_status).toBeUndefined();
    expect(commandArgs(tables)).toEqual([{ command: "run_workflow", device: "dev-mini", args: { workflow_run_id: RUN } }]);
  });

  // ct-94073 and ct-97432 (2026-12-15): cancelled and resumed within half a minute, each sat an hour at Cleared behind
  // its cancelled attempt's runner. The run's machine reads the new attempt, so it can tell that runner is left over.
  test("its machine's sweep reads the new attempt the resume started", async () => {
    const { ctx } = await failed();
    const handler = (liveRunsForDevice as any)._handler ?? (liveRunsForDevice as any).handler;
    await resumeFailedRunCore(ctx, HOST, RUN, "verify", {}, NOW + 60_000);
    expect((await handler(ctx, { api_token: TOKEN, device: "dev-mini" })).runs.map((r: any) => [r.status, r.attempt])).toEqual([["running", NOW + 60_000]]);
  });

  test("a station the run stood at when its runner stopped no longer reads running once the run goes on from another", async () => {
    // ct-97276: a reboot stopped the runner at Hold; resumed at Guard, Hold still read "running" beside it.
    const { ctx, tables } = await failed({ node_statuses: [{ node_id: "guard", status: "completed", outcome: "failure", started_at: NOW - 9 }, { node_id: "hold", status: "running", started_at: NOW - 5, visits: 1 }] });
    await resumeFailedRunCore(ctx, HOST, RUN, "guard", {}, NOW + 1);
    expect(tables.workflow_runs[0].node_statuses).toEqual([{ node_id: "guard", status: "completed", outcome: "failure", started_at: NOW - 9 }, { node_id: "hold", status: "pending", started_at: undefined, activity: undefined, visits: 1 }]);
  });

  // ct-105890: the run's pane died before its runner started (a shell prompt ate the launch line's first key), so no
  // runner ever named its machine; the daemon that took its run_workflow command did.
  test("a run no runner claimed resumes on the machine its command was sent to; one with no machine recorded still refuses", async () => {
    const neverClaimed = { runner_device: undefined, node_statuses: [], fail_reason: "No runner started it: a machine took the run 10 minutes ago and nothing claimed it. Rerun it." };
    const sent = await failed(neverClaimed);
    sent.tables.daemon_commands.push({ _id: "cmd_sent", user_id: HOST, command: "run_workflow", args: JSON.stringify({ workflow_run_id: RUN }), target_device_id: "dev-mini", claimed_device: "dev-mini", created_at: NOW, executed_at: NOW + 3_000 });
    expect(await resumeFailedRunCore(sent.ctx, HOST, RUN, "verify", {}, NOW + 1)).toMatchObject({ resumed_at: "verify", queued: false, from_start: true });
    expect(commandArgs(sent.tables).slice(1)).toEqual([{ command: "run_workflow", device: "dev-mini", args: { workflow_run_id: RUN } }]);

    // Another run's command, or another person's, says nothing about this run's machine.
    const none = await failed(neverClaimed);
    none.tables.daemon_commands.push({ _id: "cmd_other", user_id: HOST, command: "run_workflow", args: JSON.stringify({ workflow_run_id: "workflow_runs_other" }), target_device_id: "dev-mini", created_at: NOW, executed_at: NOW + 3_000 });
    none.tables.daemon_commands.push({ _id: "cmd_mate", user_id: MATE, command: "run_workflow", args: JSON.stringify({ workflow_run_id: RUN }), target_device_id: "dev-mate", created_at: NOW, executed_at: NOW + 3_000 });
    await expect(resumeFailedRunCore(none.ctx, HOST, RUN, "verify", {}, NOW + 1)).rejects.toThrow("The run names no machine to pick it up");
    expect(none.tables.daemon_commands).toHaveLength(2);
    expect(none.tables.workflow_runs[0].status).toBe("failed");
  });

  test("on a machine kept for its records a failed run is refused, checked or not, and may only be queued", async () => {
    const { ctx, tables } = await failed();
    tables.devices = [{ _id: "devices_mini", user_id: HOST, device_id: "dev-mini", label: "Mini", reserved_for: "records, until released" }];
    for (const opts of [{}, { check: true }]) await expect(resumeFailedRunCore(ctx, HOST, RUN, "verify", opts, NOW + 1)).rejects.toThrow("Mini is kept for its records");
    expect(tables.workflow_runs[0].status).toBe("failed");
    expect(commandArgs(tables)).toEqual([]);
    expect(await resumeFailedRunCore(ctx, HOST, RUN, "verify", { queue: true }, NOW + 1)).toMatchObject({ queued: true });
    expect(await resumeQueuedRun(ctx, RUN, NOW + 2)).toBeNull();
    expect(tables.workflow_runs[0]).toMatchObject({ status: "failed", resume_queued: { at: "verify" } });
    expect(commandArgs(tables)).toEqual([]);
    tables.devices[0].reserved_for = "Union line";
    expect(await resumeQueuedRun(ctx, RUN, NOW + 3)).toBe(RUN);
    expect(commandArgs(tables)).toHaveLength(1);
  });

  test("queued, a resume is recorded for the line's sweep and starts nothing yet", async () => {
    const { ctx, tables } = await failed();
    expect(await resumeFailedRunCore(ctx, HOST, RUN, "verify", { queue: true }, NOW + 1)).toMatchObject({ resumed_at: "verify", queued: true });
    expect(tables.workflow_runs[0]).toMatchObject({ status: "failed", resume_queued: { at: "verify", by: HOST, since: NOW + 1 } });
    expect(commandArgs(tables)).toEqual([]);
  });

  test("a run that ended through one of its graph's failure stations resumes like a failed one; one that ended well does not", async () => {
    // Oct 26: ct-61693's Revise ended at failed_at_build, then exit, so the run read completed and could not be resumed.
    const ended = (last: string) => failed({
      status: "completed", fail_reason: undefined, current_node_id: "exit",
      node_statuses: [{ node_id: "build", status: "completed", completed_at: NOW - 2 }, { node_id: last, status: "completed", completed_at: NOW - 1 }, { node_id: "exit", status: "completed", completed_at: NOW }],
    });
    const stopped = await ended("failed_at_build");
    expect(await resumeFailedRunCore(stopped.ctx, HOST, RUN, "decide", {}, NOW + 1)).toMatchObject({ resumed_at: "decide" });
    expect(stopped.tables.workflow_runs[0]).toMatchObject({ status: "running", current_node_id: "decide", visits_reset_at: NOW + 1 });
    const shipped = await ended("watch");
    await expect(resumeFailedRunCore(shipped.ctx, HOST, RUN, "decide")).rejects.toThrow("only a failed run");
  });

  test("an approved run whose merge station left the merge to a person resumes at its merge station, now or queued; one that merged does not", async () => {
    // Oct 27: 31 of Union's approved fixes walked on from a merge left to a person (merge was off) to watch and exit.
    const ended = (merge: string) => failed({
      status: "completed", fail_reason: undefined, current_node_id: "exit",
      node_statuses: [{ node_id: "push", status: "completed", completed_at: NOW - 3 }, { node_id: "merge", status: "completed", completed_at: NOW - 2, result_preview: merge }, { node_id: "watch", status: "completed", completed_at: NOW - 1 }, { node_id: "exit", status: "completed", completed_at: NOW }],
    }, { status: "in_review", execution_status: undefined, execution_concerns: undefined });
    const left = await ended("merge left to a person: merge is off for this flow; a person turns it on with cast role line --merge on");
    expect(await resumeFailedRunCore(left.ctx, HOST, RUN, "merge", {}, NOW + 1)).toMatchObject({ resumed_at: "merge", queued: false });
    expect(left.tables.workflow_runs[0]).toMatchObject({ status: "running", current_node_id: "merge", visits_reset_at: NOW + 1 });
    expect(commandArgs(left.tables)).toEqual([{ command: "run_workflow", device: "dev-mini", args: { workflow_run_id: RUN } }]);
    const queued = await ended("merge left to a person: the role has reached its daily merge limit (25 of 25)");
    expect(await resumeFailedRunCore(queued.ctx, HOST, RUN, "merge", { queue: true }, NOW + 1)).toMatchObject({ queued: true });
    expect(await resumeQueuedRun(queued.ctx, RUN, NOW + 2)).toBe(RUN);
    expect(queued.tables.workflow_runs[0]).toMatchObject({ status: "running", current_node_id: "merge" });
    const merged = await ended("merged codecast/agentwatch-ct-9 into main at 0123456789 (3 of 25 today)");
    await expect(resumeFailedRunCore(merged.ctx, HOST, RUN, "merge")).rejects.toThrow("only a failed run, or an approved one whose merge was left to a person");
  });

  test("refused, or only checked, writes nothing: another person, a run that is not failed, a closed problem, a trial problem, no station", async () => {
    const mate = await failed();
    await expect(resumeFailedRunCore(mate.ctx, MATE, RUN, "verify")).rejects.toThrow("owner");
    const waiting = await failed({ status: "paused", gate_node_id: "decide" });
    await expect(resumeFailedRunCore(waiting.ctx, HOST, RUN, "verify")).rejects.toThrow("cast workflow reask");
    const closed = await failed({}, { status: "done" });
    await expect(resumeFailedRunCore(closed.ctx, HOST, RUN, "verify")).rejects.toThrow("ct-9 is done, so this run is not resumed");
    const trial = await failed({}, { project_id: "projects_trial" });
    await expect(resumeFailedRunCore(trial.ctx, HOST, RUN, "verify")).rejects.toThrow("cast flow trial rerun ct-9 --at <station>");
    const blank = await failed();
    await expect(resumeFailedRunCore(blank.ctx, HOST, RUN, " ")).rejects.toThrow("Name the station");
    const checked = await failed();
    expect(await resumeFailedRunCore(checked.ctx, HOST, RUN, "verify", { check: true })).toMatchObject({ resumed_at: "verify" });
    expect(checked.tables.workflow_runs[0]).toMatchObject({ status: "failed", current_node_id: "implement" });
    for (const w of [mate, waiting, closed, trial, blank, checked]) expect(w.tables.daemon_commands).toEqual([]);
  });
});

describe("liveRunsForDevice", () => {
  test("lists the caller's live runs a machine drove, for its daemon's sweep", async () => {
    const { ctx } = await seed({ runner_device: "dev-mini", status: "paused" });
    const handler = (liveRunsForDevice as any)._handler ?? (liveRunsForDevice as any).handler;
    const mine = await handler(ctx, { api_token: TOKEN, device: "dev-mini" });
    // `attempt`: which attempt of the run its runner must be driving (cli runResume.ts leftoverClaim), when it was made until a resume starts another.
    expect(mine.runs.map((r: any) => [r.run_id, r.status, r.current_node_id, r.attempt])).toEqual([[RUN, "paused", "decide", NOW]]);
    expect((await handler(ctx, { api_token: TOKEN, device: "dev-other" })).runs).toEqual([]);
  });
});

describe("failStrandedPendingRuns", () => {
  const pending = { status: "pending", current_node_id: undefined, gate_node_id: undefined, gate_response: undefined, node_statuses: [] };
  const took = (tables: Record<string, any[]>, at: number) =>
    tables.daemon_commands.push({ _id: "cmd1", user_id: HOST, command: "run_workflow", args: JSON.stringify({ workflow_run_id: RUN }), created_at: NOW, executed_at: at });

  test("a run a daemon took that no runner claimed fails once its worktree wait is over, naming why, as its machine's death", async () => {
    const { ctx, tables } = await seed(pending);
    const scheduled: string[] = [];
    ctx.scheduler = { runAfter: async (_ms: number, fn: any, args: any) => { scheduled.push(`${getFunctionName(fn)} ${args.run_id}`); } };
    took(tables, NOW + 3_000);
    expect(await failStrandedPendingRuns(ctx, HOST, NOW + 3_000 + STRANDED_PENDING_MS)).toEqual([]);
    expect(await failStrandedPendingRuns(ctx, HOST, NOW + 3_000 + STRANDED_PENDING_MS + 1)).toEqual([RUN]);
    expect(tables.workflow_runs[0].status).toBe("failed");
    expect(tables.workflow_runs[0].fail_reason).toContain("No runner started it");
    // It starts again by itself, from its own transaction (machineDeaths.ts).
    expect(scheduled.filter((s) => s.startsWith("machineDeaths:"))).toEqual([`machineDeaths:noteMachineDeath ${RUN}`]);
  });

  test("a run whose machine is still inside its wait for a worktree is not failed (ct-121887)", async () => {
    const { ctx, tables } = await seed(pending);
    took(tables, NOW + 3_000);
    // The wait begins once the daemon took the run, and a runner has yet to start after it.
    expect(await failStrandedPendingRuns(ctx, HOST, NOW + 3_000 + RUN_WORKTREE_WAIT_MS + 60_000)).toEqual([]);
    expect(tables.workflow_runs[0].status).toBe("pending");
  });

  test("a command its daemon took late has the whole wait from then, and the reason counts from then", async () => {
    const { ctx, tables } = await seed(pending);
    ctx.scheduler = { runAfter: async () => {} };
    const at = NOW + 290_000;
    took(tables, at);
    expect(await failStrandedPendingRuns(ctx, HOST, at + 45_000 + RUN_WORKTREE_WAIT_MS)).toEqual([]);
    expect(await failStrandedPendingRuns(ctx, HOST, at + STRANDED_PENDING_MS + 1)).toEqual([RUN]);
    expect(tables.workflow_runs[0].fail_reason).toContain(`took the run ${STRANDED_PENDING_MS / 60_000} minutes ago`);
  });

  test("a row that moved after the machine took it counts from its last move", async () => {
    const moved = NOW + 10 * 60_000;
    const { ctx, tables } = await seed({ ...pending, updated_at: moved });
    ctx.scheduler = { runAfter: async () => {} };
    took(tables, NOW + 3_000);
    expect(await failStrandedPendingRuns(ctx, HOST, moved + STRANDED_PENDING_MS)).toEqual([]);
    expect(await failStrandedPendingRuns(ctx, HOST, moved + STRANDED_PENDING_MS + 1)).toEqual([RUN]);
  });

  test("a machine that says it is still making the worktree keeps its run; ten minutes after its last word the run fails", async () => {
    const said = NOW + 40 * 60_000;
    const { ctx, tables } = await seed({ ...pending, preparing_at: said });
    ctx.scheduler = { runAfter: async () => {} };
    took(tables, NOW + 3_000);
    expect(await failStrandedPendingRuns(ctx, HOST, said + PREPARING_GONE_MS - 1)).toEqual([]);
    expect(await failStrandedPendingRuns(ctx, HOST, said + PREPARING_GONE_MS + 1)).toEqual([RUN]);
    expect(tables.workflow_runs[0].fail_reason).toContain("took the run 50 minutes ago, was last heard from 10 minutes ago and nothing claimed it");
  });

  test("a word from an earlier attempt does not count for the next one", async () => {
    const again = NOW + 60 * 60_000;
    const { ctx, tables } = await seed({ ...pending, preparing_at: NOW + 60_000, visits_reset_at: again, updated_at: again });
    ctx.scheduler = { runAfter: async () => {} };
    took(tables, again + 3_000);
    expect(await failStrandedPendingRuns(ctx, HOST, again + RUN_WORKTREE_WAIT_MS)).toEqual([]);
    expect(await failStrandedPendingRuns(ctx, HOST, again + 3_000 + STRANDED_PENDING_MS + 1)).toEqual([RUN]);
  });

  test("a command taken late has the whole wait, whatever an earlier word said", async () => {
    const at = NOW + 20 * 60_000;
    const { ctx, tables } = await seed({ ...pending, preparing_at: NOW + 60_000 });
    ctx.scheduler = { runAfter: async () => {} };
    took(tables, at);
    expect(await failStrandedPendingRuns(ctx, HOST, at + RUN_WORKTREE_WAIT_MS)).toEqual([]);
    expect(await failStrandedPendingRuns(ctx, HOST, at + STRANDED_PENDING_MS + 1)).toEqual([RUN]);
  });

  test("reportPreparing: the owner's pending run is marked, one that started is left alone", async () => {
    const handler = (reportPreparing as any)._handler ?? (reportPreparing as any).handler;
    const waiting = await seed(pending);
    expect(await handler(waiting.ctx, { api_token: TOKEN, run_id: RUN })).toEqual({ ok: true });
    expect(waiting.tables.workflow_runs[0].preparing_at).toBeGreaterThan(0);
    expect(waiting.tables.workflow_runs[0].updated_at).toBe(NOW);
    const started = await seed({ status: "running" });
    await handler(started.ctx, { api_token: TOKEN, run_id: RUN });
    expect(started.tables.workflow_runs[0].preparing_at).toBeUndefined();
    // A machine the run moved off does not keep it alive for the one that has it now.
    const moved = await seed({ ...pending, runner_device: "second", anywhere: { origin: "acme/app", needs: [], tried: ["first"] } });
    expect(await handler(moved.ctx, { api_token: TOKEN, run_id: RUN, runner_device: "first" })).toMatchObject({ ended: { status: "failed" } });
    expect(moved.tables.workflow_runs[0].preparing_at).toBeUndefined();
    await handler(moved.ctx, { api_token: TOKEN, run_id: RUN, runner_device: "second" });
    expect(moved.tables.workflow_runs[0].preparing_at).toBeGreaterThan(0);
    const theirs = await seed({ ...pending, user_id: MATE });
    expect(await handler(theirs.ctx, { api_token: TOKEN, run_id: RUN })).toEqual({ error: "Not found" });
  });

  test("a run no machine has taken yet stays pending, and so does another person's", async () => {
    const offline = await seed(pending);
    expect(await failStrandedPendingRuns(offline.ctx, HOST, NOW + 60 * 60_000)).toEqual([]);
    expect(offline.tables.workflow_runs[0].status).toBe("pending");
    const theirs = await seed(pending);
    took(theirs.tables, NOW + 3_000);
    expect(await failStrandedPendingRuns(theirs.ctx, MATE, NOW + 60 * 60_000)).toEqual([]);
  });
});

describe("cancelRunByPerson", () => {
  test("a person stops a line run: the run ends and its task reads blocked, saying why", async () => {
    const { ctx, tables } = await seed({ task_id: "tasks_cause" });
    tables.tasks = [{ _id: "tasks_cause", short_id: "ct-9", title: "A problem", status: "in_progress", user_id: HOST, team_id: TEAM, workspace: `team:${TEAM}`, created_at: NOW, updated_at: NOW }];
    tables.task_history = [];
    ctx.scheduler = { runAfter: async () => {} };
    const { cancelRunByPerson } = await import("./workflow_runs");
    await cancelRunByPerson(ctx, HOST, RUN, NOW + 1);
    expect(tables.workflow_runs[0]).toMatchObject({ status: "failed", fail_reason: "Cancelled by user (Host)" });
    expect(tables.tasks[0]).toMatchObject({ execution_status: "blocked", execution_concerns: "Cancelled by user (Host)" });
  });
});
