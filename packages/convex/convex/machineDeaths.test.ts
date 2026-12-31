// A run its machine killed resumes itself where it died (machineDeaths.ts, ct-106765). Through the runner's own report
// (workflow_runs.updateProgress) and the stranded-run sweep (liveRunsForDevice), under convex-test, on a graph of
// Union's fix-flow shape parsed by the CLI's own parser: Build, then Critique, whose lenses run inside it. The deaths
// are the runner's words on Union's line, Dec 12 to 14 (ct-105438's Build signed out on the bot's Mac mini; ct-108216's
// lenses signed out; ct-108508's checkout gone). Synthetic data otherwise.
import { STRANDED_PENDING_MS } from "@codecast/shared/contracts/runStart";
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { MACHINE_TRIES, RESUME_AFTER_MS } from "./machineDeaths";
import { parseWorkflowSource } from "../../cli/src/workflow/parser";
import { graphEdgesPayload, graphNodesPayload } from "../../cli/src/workflow/graphPayload";

const api = anyApi as any;
const internal = anyApi as any;
const TOKEN = "m".repeat(64);
const T0 = Date.now();

const ONEFIX = parseWorkflowSource(`digraph onefix {
  graph [label="Union fix"]
  start [shape=Mdiamond]
  triage [label="Triage", shape=parallelogram, script="true"]
  build [label="Build", shape=parallelogram, script="true"]
  critique [label="Critique", shape=component]
  c_correctness [label="Critique: correctness", shape=parallelogram, script="true"]
  c_intent [label="Critique: needs an engineer", shape=parallelogram, script="true"]
  critique_done [label="Critique read", shape=tripleoctagon]
  exit [shape=Msquare, label="Exit"]
  start -> triage
  triage -> build
  build -> critique
  critique -> c_correctness
  critique -> c_intent
  c_correctness -> critique_done
  c_intent -> critique_done
  critique_done -> exit
}`);
const CHANGE = parseWorkflowSource(`digraph change {
  graph [label="Change"]
  start [shape=Mdiamond]
  review [label="Review", shape=parallelogram, script="true"]
  exit [shape=Msquare]
  start -> review
  review -> exit
}`);

const SIGNED_OUT = "hand jx77sye at build stopped on an auth error before doing the work";

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const bot = await ctx.db.insert("users", { name: "Aivery" });
    await ctx.db.insert("api_tokens", { user_id: bot, token_hash: await hashToken(TOKEN), name: "cli", created_at: T0, last_used_at: T0 });
    const team = await ctx.db.insert("teams", { name: "Union", created_at: T0, features: { line: true, org: true } });
    await ctx.db.insert("team_memberships", { user_id: bot, team_id: team, role: "admin", joined_at: T0 });
    await ctx.db.insert("devices", { user_id: bot, device_id: "mac-mini", label: "Mac-mini", platform: "darwin", last_seen: T0 });
    const ws = `team:${team}`;
    const role = await ctx.db.insert("org_roles", {
      name: "Line", handle: "line", host_user_id: bot, team_id: team, scope: { project_ids: [], plan_ids: [] }, status: "active", line_workflow_slug: "onefix", created_at: T0, updated_at: T0,
    });
    const project = await ctx.db.insert("projects", { user_id: bot, team_id: team, title: "Change requests", status: "active", owner_role_id: role, created_at: T0, updated_at: T0 });
    const flow = (graph: any, slug: string) => ctx.db.insert("workflows", {
      user_id: bot, team_id: team, name: slug, slug, label: graph.label ?? slug, nodes: graphNodesPayload(graph), edges: graphEdgesPayload(graph), created_at: T0, updated_at: T0,
    });
    const onefix = await flow(ONEFIX, "onefix");
    const change = await flow(CHANGE, "change");
    const conv = await ctx.db.insert("conversations", { user_id: bot, team_id: team, agent_type: "claude_code", status: "active", message_count: 1, started_at: T0, updated_at: T0 });
    return { bot, team, ws, role, project, onefix, change, conv };
  });
  const newTask = (short_id: string) => t.run((ctx: any) => ctx.db.insert("tasks", {
    user_id: ids.bot, team_id: ids.team, workspace: ids.ws, project_id: ids.project, short_id, title: short_id, status: "in_progress", task_type: "task", priority: "high", source: "human", created_at: T0, updated_at: T0,
  }));
  /** A run of a task on the bot's Mac mini, the newest of the task's runs, standing at `at`. */
  const newRun = async (taskId: any, at: string, extra: Record<string, unknown> = {}) => {
    const run = await t.run((ctx: any) => ctx.db.insert("workflow_runs", {
      user_id: ids.bot, workflow_id: ids.onefix, task_id: taskId, workspace: ids.ws, team_id: ids.team, status: "running", current_node_id: at,
      node_statuses: [{ node_id: "start", status: "completed", completed_at: T0 }], spawner_conversation_id: ids.conv, primary_conversation_id: ids.conv,
      runner_device: "mac-mini", project_path: "/Users/ec2-user/src/union-mobile/outreach", created_at: T0, updated_at: T0, ...extra,
    }));
    await t.run((ctx: any) => ctx.db.patch(taskId, { workflow_run_id: run }));
    return run;
  };
  const report = (runId: any, body: Record<string, unknown>) => t.mutation(api.workflow_runs.updateProgress, { api_token: TOKEN, run_id: runId, ...body });
  const drain = async () => {
    await new Promise((done) => setTimeout(done, 20));
    await t.finishInProgressScheduledFunctions();
  };
  /** The runner's reports for a station it enters and the run's death there, then the death's reading. */
  const dies = async (runId: any, node: string, reason: string, opts: { at?: string; visits?: number } = {}) => {
    await report(runId, { current_node_id: node, node_id: node, node_status: "running", visits: opts.visits ?? 1 });
    await report(runId, { current_node_id: opts.at ?? node, node_id: opts.at ?? node, node_status: "failed", outcome: "failure", run_status: "failed", fail_reason: reason });
    await drain();
  };
  const finishes = async (runId: any, node: string, visits = 1) => {
    await report(runId, { current_node_id: node, node_id: node, node_status: "running", visits });
    await report(runId, { current_node_id: node, node_id: node, node_status: "completed", outcome: "success" });
  };
  const get = (id: any) => t.run((ctx: any) => ctx.db.get(id)) as Promise<any>;
  const comments = (taskId: any) => t.run((ctx: any) => ctx.db.query("task_comments").withIndex("by_task_id", (q: any) => q.eq("task_id", taskId)).collect()) as Promise<any[]>;
  const lineNotes = async (taskId: any) => (await comments(taskId)).filter((c) => c.author === "line").map((c) => `${c.comment_type}: ${c.text}`);
  /** The tries the deaths scheduled and have not run yet. */
  const pending = () => t.run(async (ctx: any) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f: any) => f.name.includes("resumeMachineDeath") && f.state.kind === "pending")) as Promise<any[]>;
  /** The time comes for every scheduled try: each runs now, and is struck from the schedule. */
  const tryNow = async () => {
    const due = await pending();
    for (const f of due) {
      await t.run((ctx: any) => ctx.scheduler.cancel(f._id));
      await t.mutation(internal.machineDeaths.resumeMachineDeath, f.args[0]);
    }
    return due;
  };
  return { t, ids, newTask, newRun, report, drain, dies, finishes, get, comments, lineNotes, pending, tryNow };
}

describe("a run its machine killed resumes itself where it died", () => {
  test("ct-105438's Build signed out on the Mac mini: it resumes at Build after 2 minutes, again after 30, then stays stopped for a person", async () => {
    const w = await world();
    const task = await w.newTask("ct-105438");
    const run = await w.newRun(task, "build");
    await w.dies(run, "build", SIGNED_OUT);

    const [first] = await w.pending();
    expect(first.args[0]).toMatchObject({ run_id: run, station: "build" });
    expect(first.scheduledTime - first._creationTime).toBeGreaterThanOrEqual(RESUME_AFTER_MS[0] - 1000);
    expect(await w.lineNotes(task)).toEqual(["note: Build stopped on Mac-mini: an auth error (its account was signed out). The run resumes itself at Build in 2 minutes, try 1 of 2."]);
    // A bot's run outside any line resumes at once on its own machine, at the station it died at, as a new attempt.
    await w.tryNow();
    expect(await w.get(run)).toMatchObject({ status: "running", current_node_id: "build", machine_tries: { station: "build", tries: 1 } });

    await w.dies(run, "build", "hand jx7bbbb at build stopped on an auth error before doing the work");
    const [second] = await w.pending();
    expect(second.scheduledTime - second._creationTime).toBeGreaterThanOrEqual(RESUME_AFTER_MS[1] - 1000);
    expect((await w.lineNotes(task)).at(-1)).toBe("note: Build stopped on Mac-mini: an auth error (its account was signed out). The run resumes itself at Build in 30 minutes, try 2 of 2.");
    await w.tryNow();
    expect((await w.get(run)).status).toBe("running");

    await w.dies(run, "build", "hand jx7cccc at build stopped on an auth error before doing the work");
    expect(await w.pending()).toEqual([]);
    expect(await w.get(run)).toMatchObject({ status: "failed", machine_tries: { station: "build", tries: MACHINE_TRIES, gave_up: true } });
    const notes = await w.lineNotes(task);
    expect(notes).toHaveLength(3);
    expect(notes[2]).toBe("blocker: Build stopped on Mac-mini: an auth error (its account was signed out). The run already resumed itself there 2 times in a row, so it stays stopped. Restarting needs the machine's account signed in again, then `cast workflow resume ct-105438 --at build`.");
  });

  test("a death reported twice is one death (an ended run takes no further report: workflow_runs.runOver)", async () => {
    const w = await world();
    const task = await w.newTask("ct-2");
    const run = await w.newRun(task, "build");
    await w.dies(run, "build", SIGNED_OUT);
    await w.report(run, { current_node_id: "build", node_id: "build", node_status: "failed", outcome: "failure", run_status: "failed", fail_reason: SIGNED_OUT });
    await w.drain();
    expect(await w.pending()).toHaveLength(1);
    expect(await w.lineNotes(task)).toHaveLength(1);
    await w.tryNow();
    expect(await w.get(run)).toMatchObject({ status: "running", machine_tries: { tries: 1 } });
  });

  test("a run that got past the station and died there on a later visit starts the count again", async () => {
    const w = await world();
    const task = await w.newTask("ct-1");
    const run = await w.newRun(task, "build");
    await w.dies(run, "build", SIGNED_OUT);
    await w.tryNow();
    await w.finishes(run, "build");
    await w.finishes(run, "critique");
    // Critique sent it back, and Build hung on its second visit since the resume.
    await w.dies(run, "build", "hand jx78x7q killed after 31m at build (it showed no work for 30m)", { visits: 2 });
    expect((await w.lineNotes(task)).at(-1)).toBe("note: Build stopped on Mac-mini: showing no work for 30 minutes (its session hung). The run resumes itself at Build in 2 minutes, try 1 of 2.");
  });

  test("lenses that signed out inside Critique resume Critique, whose lenses run only inside it", async () => {
    const w = await world();
    const task = await w.newTask("ct-108216");
    const run = await w.newRun(task, "critique");
    await w.dies(run, "critique", "Critique: correctness: hand jx78d4p at c_correctness stopped on an auth error before doing the work\nCritique: needs an engineer: hand jx7fh07 at c_intent stopped on an auth error before doing the work", { at: "critique_done" });
    const [due] = await w.tryNow();
    expect(due.args[0].station).toBe("critique");
    expect(await w.get(run)).toMatchObject({ status: "running", current_node_id: "critique" });
    expect(await w.lineNotes(task)).toEqual(["note: Critique stopped on Mac-mini: an auth error (its account was signed out). The run resumes itself at Critique in 2 minutes, try 1 of 2."]);
  });

  test("a death that is the work's own, or a decision, is left to the runner's blocker", async () => {
    const w = await world();
    for (const [i, reason] of [
      "hand jx71sgd killed after 1440m at build (it ran 1440m, its station's limit)",
      "Critique: correctness: hand jx78d4p at c_correctness stopped on an auth error before doing the work\nCritique: needs an engineer: failed",
      "Stopped: The reviewer rejected the change.",
      "max_visits=12 exceeded on build",
      "the runner was stopped (SIGINT) at build",
      "spawn failed: @line has started its 40 hands today",
    ].entries()) {
      const task = await w.newTask(`ct-${10 + i}`);
      const run = await w.newRun(task, "build");
      await w.dies(run, "build", reason);
      expect(await w.pending()).toEqual([]);
      expect(await w.lineNotes(task)).toEqual([]);
      expect((await w.get(run)).machine_tries).toBeUndefined();
    }
  });

  test("whoever acts first wins: a person's own resume, a newer run, or a closed problem leaves the try with nothing to do", async () => {
    const w = await world();
    const resumed = await w.newTask("ct-21");
    const replaced = await w.newTask("ct-22");
    const closed = await w.newTask("ct-23");
    const runs = [await w.newRun(resumed, "build"), await w.newRun(replaced, "build"), await w.newRun(closed, "build")];
    for (const run of runs) await w.dies(run, "build", SIGNED_OUT);
    // A person resumes the first by hand before its try comes.
    await w.t.mutation(api.failedRunResume.resumeFromCli, { api_token: TOKEN, run_id: runs[0], at: "triage" });
    await w.newRun(replaced, "triage");
    await w.t.run((ctx: any) => ctx.db.patch(closed, { status: "dropped" }));
    await w.tryNow();
    expect(await w.get(runs[0])).toMatchObject({ status: "running", current_node_id: "triage" });
    expect((await w.get(runs[1])).status).toBe("failed");
    expect((await w.get(runs[2])).status).toBe("failed");
  });

  test("a run its machine took and no runner claimed starts again from the top", async () => {
    const w = await world();
    const task = await w.newTask("ct-111065");
    const old = T0 - STRANDED_PENDING_MS - 60_000;
    const run = await w.newRun(task, "start", { status: "pending", current_node_id: undefined, node_statuses: [], created_at: old, updated_at: old });
    await w.t.run((ctx: any) => ctx.db.insert("daemon_commands", { user_id: w.ids.bot, command: "run_workflow", args: JSON.stringify({ workflow_run_id: run }), created_at: old, executed_at: old + 1000 }));
    const swept = await w.t.mutation(api.workflow_runs.liveRunsForDevice, { api_token: TOKEN, device: "mac-mini" });
    expect(swept.failed).toEqual([String(run)]);
    await w.drain();
    expect(await w.lineNotes(task)).toEqual(["note: start stopped on Mac-mini: a runner that never started. The run starts again from the top in 2 minutes, try 1 of 2."]);
    await w.tryNow();
    expect((await w.get(run)).status).toBe("pending");
  });

  test("ct-108508's checkout gone: the line's own run puts its problem back in the line's queue; another flow's run stays stopped", async () => {
    const w = await world();
    const gone = "cannot resume on this machine: its checkout /Users/ec2-user/.intern-data/worktrees/cs-mxm1bq7p-kkfl is gone";
    const lineTask = await w.newTask("ct-108508");
    const lineRun = await w.newRun(lineTask, "triage");
    await w.dies(lineRun, "triage", gone);
    expect(await w.pending()).toEqual([]);
    const requeued = await w.get(lineTask);
    expect(requeued.status).toBe("open");
    expect(requeued.workflow_run_id).toBeUndefined();
    const [said] = await w.lineNotes(lineTask);
    expect(said).toStartWith("note: Triage could not go on on Mac-mini: the checkout the run ran from is gone. ct-108508 is back in the line's queue;");

    const changeTask = await w.newTask("ct-109992");
    const changeRun = await w.newRun(changeTask, "review", { workflow_id: w.ids.change });
    await w.dies(changeRun, "review", gone);
    expect(await w.get(changeTask)).toMatchObject({ workflow_run_id: changeRun });
    expect(await w.lineNotes(changeTask)).toEqual(["blocker: Review could not go on on Mac-mini: the checkout the run ran from is gone. The line does not start this run's flow, so it stays stopped. Restarting needs a new run from a checkout that holds its branch."]);
  });
});
