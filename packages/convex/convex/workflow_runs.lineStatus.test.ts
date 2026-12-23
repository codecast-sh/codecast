// Status follows the line (docs/architecture/the-line-end-to-end.md LE16):
// a run's end never writes over a status the line already decided, every
// status the line writes lands in the task's history through the one status
// path, and the people who answer for a cause hear about a card waiting, a
// ship and a reopen. Run through the real mutations under convex-test.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { hashToken } from "./apiTokens";
import { runEndStatus } from "./workflow_runs";
import { moveTaskStatus } from "./tasks";
import { recordLanded } from "./lib/taskLanded";
import { repairedClosedAt, repairedLineStatus } from "./lib/lineCauseRepair";

const api = anyApi as any;
const internal = anyApi as any;
const TOKEN = "l".repeat(64);
const T0 = 1_790_000_000_000;

const modules = {
  "./_generated/server.ts": () => import("./_generated/server"),
  "./syncOutbox.ts": () => import("./syncOutbox"),
  "./workflow_runs.ts": () => import("./workflow_runs"),
  "./tasks.ts": () => import("./tasks"),
  "./notificationRouter.ts": () => import("./notificationRouter"),
  "./sessionDecisions.ts": () => import("./sessionDecisions"),
  "./issueSync.ts": () => import("./issueSync"),
  "./runDeploys.ts": () => import("./runDeploys"),
};

const node = (node_id: string, at: number, status = "completed") => ({ node_id, status, outcome: "success", started_at: at - 1000, completed_at: at });
const lineNodes = (...ends: string[]) => [node("start", T0), node("ground", T0 + 1), ...ends.map((id, i) => node(id, T0 + 10 + i))];

async function setup(task: Record<string, any>, run: Record<string, any> = {}) {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const owner = await ctx.db.insert("users", { name: "Founder", notification_preferences: { task_status_changes: true } } as any);
    const mate = await ctx.db.insert("users", { name: "Mate" } as any);
    await ctx.db.insert("api_tokens", { user_id: owner, token_hash: await hashToken(TOKEN), name: "cli", created_at: T0, last_used_at: T0 } as any);
    const workspace = `user:${owner}`;
    const conv = await ctx.db.insert("conversations", { user_id: owner, session_id: "sess-line", agent_type: "claude_code", status: "active", started_at: T0, updated_at: T0, message_count: 1 } as any);
    const taskId = await ctx.db.insert("tasks", {
      user_id: owner, workspace, short_id: "ct-1", title: "Checkout throws", status: "in_progress", task_type: "task", priority: "medium",
      source: "signal", created_at: T0, updated_at: T0, ...task,
    } as any);
    const runId = await ctx.db.insert("workflow_runs", {
      user_id: owner, workspace, task_id: taskId, workflow_name: "line", status: "running", node_statuses: lineNodes(),
      spawner_conversation_id: conv, created_at: T0, updated_at: T0, ...run,
    } as any);
    await ctx.db.patch(taskId, { workflow_run_id: runId } as any);
    return { owner, mate, taskId, runId, conv };
  });
  const end = (node_statuses: any[]) => t.run(async (ctx) => { await ctx.db.patch(ids.runId, { node_statuses } as any); });
  const finish = (run_status: "completed" | "failed" = "completed") =>
    t.mutation(api.workflow_runs.updateProgress, { api_token: TOKEN, run_id: ids.runId, current_node_id: "exit", node_id: "exit", node_status: "completed", run_status });
  const read = () => t.run(async (ctx) => ({
    task: (await ctx.db.get(ids.taskId)) as any,
    history: (await ctx.db.query("task_history").collect()).filter((h: any) => h.field === "status"),
    notes: (await ctx.db.query("notifications").collect()) as any[],
  }));
  return { t, ids, end, finish, read };
}

describe("a run's end (LE16)", () => {
  test("ship: the cause becomes done through the status path, and its people hear", async () => {
    const { t, ids, end, finish, read } = await setup({ status: "in_review" });
    await t.run(async (ctx) => { await ctx.db.patch(ids.taskId, { assignee: String(ids.mate), watch_until: T0 + 7 * 86_400_000 } as any); });
    await end(lineNodes("decide", "ship", "watch"));
    await finish();
    const { task, history, notes } = await read();
    expect(task.status).toBe("done");
    expect(task.closed_at).toBeGreaterThan(T0);
    expect(task.watch_until).toBe(T0 + 7 * 86_400_000);
    expect(history.map((h: any) => [h.old_value, h.new_value])).toEqual([["in_review", "done"]]);
    const shipped = notes.filter((n) => n.type === "change_shipped");
    expect(shipped.map((n) => String(n.recipient_user_id)).sort()).toEqual([String(ids.owner), String(ids.mate)].sort());
    expect(shipped[0].message).toContain("shipped the change for ct-1");
    // With no card, the notice opens the run's report.
    expect(shipped[0].link).toBe(`/workflows/runs/${ids.runId}`);
    // A second report of the same end changes nothing and says nothing again.
    await finish();
    expect((await read()).notes.filter((n) => n.type === "change_shipped")).toHaveLength(2);
  });

  test("the ship notice names the change by its card's headline and opens that card", async () => {
    const { t, ids, end, finish, read } = await setup({ status: "in_progress" });
    const out = await t.mutation(api.workflow_runs.pauseAtGate, {
      api_token: TOKEN, run_id: ids.runId, node_id: "decide", prompt: "Ship this change?",
      choices: [{ key: "S", label: "[S] Ship", target: "ship" }, { key: "D", label: "[D] Drop", target: "drop" }],
    });
    // A whole card passes its contract and is stored on the decision; stand one in by its headline.
    await t.run(async (ctx) => {
      const decision = (await ctx.db.query("session_decisions").first())!;
      await ctx.db.patch(decision._id, { card: { headline: "Follow-ups lead with the question" } } as any);
      await ctx.db.patch(ids.runId, { status: "running" } as any);
    });
    await end(lineNodes("decide", "ship", "watch"));
    await finish();
    const shipped = (await read()).notes.filter((n) => n.type === "change_shipped");
    expect(shipped).toHaveLength(1);
    expect(shipped[0].message).toContain("shipped Follow-ups lead with the question (ct-1)");
    expect(shipped[0].link).toBe(`/decisions/${out.decision_short_id}`);
  });

  test("a ship whose merge station left the merge to a person: the approved fix waits in review, with no watch and no ship notice", async () => {
    const { t, ids, end, finish, read } = await setup({ status: "in_progress" });
    await t.run(async (ctx) => { await ctx.db.patch(ids.taskId, { watch_until: T0 + 7 * 86_400_000, watch_from: T0 } as any); });
    const left = { ...node("merge", T0 + 13), result_preview: "merge left to a person: merge is off for this flow; a person turns it on with cast role line --merge on" };
    await end([...lineNodes("decide", "ship", "push"), left, node("watch", T0 + 14)]);
    await finish();
    const { task, history, notes } = await read();
    expect(task.status).toBe("in_review");
    expect(task.watch_until).toBeUndefined();
    expect(task.watch_from).toBeUndefined();
    expect(history.map((h: any) => [h.old_value, h.new_value])).toEqual([["in_progress", "in_review"]]);
    expect(notes.filter((n) => n.type === "change_shipped")).toHaveLength(0);
    // Resumed at its merge station once merging is on (a resume puts the run back to running), it lands: the problem is done.
    await t.run(async (ctx) => { await ctx.db.patch(ids.runId, { status: "running" } as any); });
    await end([...lineNodes("decide", "ship", "push"), { ...node("merge", T0 + 20), result_preview: "merged codecast/agentwatch-ct-1 into main at 0123456789 (1 of 25 today)" }, node("watch", T0 + 21)]);
    await finish();
    expect((await read()).task.status).toBe("done");
  });

  test("drop and dissolve: the status the station wrote stands", async () => {
    for (const [station, status] of [["drop", "dropped"], ["dissolve", "done"]] as const) {
      const { end, finish, read } = await setup({ status, closed_at: T0 + 5 });
      await end(lineNodes(station));
      await finish();
      const { task, history } = await read();
      expect(task.status).toBe(status);
      expect(task.closed_at).toBe(T0 + 5);
      expect(history).toHaveLength(0);
    }
  });

  test("park: the cause goes back to open to wait for admission, and lets go of the run that parked it", async () => {
    const { end, finish, read } = await setup({ status: "in_progress" });
    await end(lineNodes("park"));
    await finish();
    const { task, history } = await read();
    expect(task.status).toBe("open");
    // A run that is over holds nothing: ground, the regroup and the quiet close read the cause again (ct-110420).
    expect(task.workflow_run_id).toBeUndefined();
    expect(history.map((h: any) => h.new_value)).toEqual(["open"]);
  });

  test("another run's end settles nothing: the problem keeps the run bound to it", async () => {
    const { t, ids, read } = await setup({ status: "open", readiness: "not_actionable", goal_ref: "pr-1" }, { status: "completed", node_statuses: lineNodes("park") });
    const other = await t.run(async (ctx) => ctx.db.insert("workflow_runs", { user_id: ids.owner, workspace: `user:${ids.owner}`, task_id: ids.taskId, workflow_name: "line", status: "running", node_statuses: lineNodes(), created_at: T0, updated_at: T0 } as any));
    await t.mutation(api.workflow_runs.updateProgress, { api_token: TOKEN, run_id: other, current_node_id: "exit", node_id: "exit", node_status: "completed", run_status: "completed" });
    expect((await read()).task).toMatchObject({ status: "open", workflow_run_id: ids.runId });
  });

  test("park of a cause that serves no goal lets go of the run: admission passes such a cause by, so nothing starts it again", async () => {
    const { end, finish, read } = await setup({ status: "in_progress", readiness: "ready", goal_ref: "none" });
    await end(lineNodes("park"));
    await finish();
    const { task } = await read();
    expect(task.status).toBe("open");
    expect(task.workflow_run_id).toBeUndefined();
  });

  test("Unproven puts a ready cause with a goal back to open while its run holds it, and the run's end keeps the run: the line would start the same proof again at once", async () => {
    const { t, ids, end, finish, read } = await setup({ status: "in_progress", readiness: "ready", goal_ref: "in-1" });
    await end(lineNodes("prove", "unproven"));
    // unproven.sh: `cast task update $task_id -s open`, from inside the live run.
    await t.mutation(api.tasks.update, { api_token: TOKEN, short_id: "ct-1", status: "open" });
    expect((await read()).task.workflow_run_id).toBe(ids.runId);
    await finish();
    expect((await read()).task).toMatchObject({ status: "open", workflow_run_id: ids.runId });
  });

  test("review reject: the open the verdict wrote stands, with no run holding it", async () => {
    const { end, finish, read } = await setup({ status: "open", review_verdict: { verdict: "reject", at: T0 } });
    await end(lineNodes("review"));
    await finish();
    const { task } = await read();
    expect(task.status).toBe("open");
    expect(task.workflow_run_id).toBeUndefined();
  });

  test("another workflow's completed run hands the work to review, with history", async () => {
    const { end, finish, read } = await setup({ status: "in_progress", source: undefined });
    await end([node("start", T0), node("implement", T0 + 1)]);
    await finish();
    const { task, history } = await read();
    expect(task.status).toBe("in_review");
    expect(history.map((h: any) => h.new_value)).toEqual(["in_review"]);
  });

  test("a failed run blocks the task and leaves its status", async () => {
    const { ids, finish, read } = await setup({ status: "in_progress" });
    await finish("failed");
    const { task } = await read();
    // It keeps the run: a lead requeues the problem or resumes the run at a station.
    expect(task).toMatchObject({ status: "in_progress", execution_status: "blocked", workflow_run_id: ids.runId });
  });
});

// ct-110420: a problem names a run only while the run can still act on it (lib/runHold.ts).
describe("a problem back at open lets go of a run that is over", () => {
  const reopen = async (task: Record<string, any>, run: Record<string, any>, project?: Record<string, any>) => {
    const s = await setup(task, run);
    if (project) {
      await s.t.run(async (ctx) => {
        const id = await ctx.db.insert("projects", { title: "P", user_id: s.ids.owner, workspace: `user:${s.ids.owner}`, status: "active", created_at: T0, updated_at: T0, ...project } as any);
        await ctx.db.patch(s.ids.taskId, { project_id: id } as any);
      });
    }
    await s.t.mutation(api.tasks.update, { api_token: TOKEN, short_id: "ct-1", status: "open" });
    const { task: after } = await s.read();
    expect(after.status).toBe("open");
    return { held: after.workflow_run_id === s.ids.runId, released: after.workflow_run_id === undefined, after };
  };

  test("a person's move back to open starts the problem over, whatever ground said: the run that is over lets go", async () => {
    // ct-59964 on Dec 14: closed quiet on its parked run's verdict, then reopened by hand.
    expect((await reopen({ status: "dropped", closed_at: T0 + 20, readiness: "not_actionable", goal_ref: "pr-1" }, { status: "completed", node_statuses: lineNodes("park") })).released).toBe(true);
    expect((await reopen({ status: "done", closed_at: T0 + 20, readiness: "ready", goal_ref: "pr-1" }, { status: "completed", node_statuses: lineNodes("decide", "ship", "watch") })).released).toBe(true);
    expect((await reopen({ status: "in_review", readiness: "needs_context", goal_ref: "pr-1" }, { status: "completed", node_statuses: lineNodes("decide") })).released).toBe(true);
    const ungrounded = await reopen({ status: "in_review", execution_status: "done" }, { status: "completed", node_statuses: lineNodes("park") });
    expect(ungrounded.released).toBe(true);
    expect(ungrounded.after.execution_status).toBeUndefined();
  });

  test("a live run, a failed one, one whose merge waits on a person, a trial's run and a task that is no problem keep their hold", async () => {
    expect((await reopen({ status: "in_review" }, { status: "paused", current_node_id: "decide", gate_node_id: "decide", node_statuses: lineNodes("decide") })).held).toBe(true);
    expect((await reopen({ status: "in_progress", execution_status: "blocked" }, { status: "failed", fail_reason: "Stopped at build" })).held).toBe(true);
    const left = { ...node("merge", T0 + 13), result_preview: "merge left to a person: merge is off for this flow" };
    expect((await reopen({ status: "in_review" }, { status: "completed", node_statuses: [...lineNodes("decide", "ship", "push"), left, node("watch", T0 + 14)] })).held).toBe(true);
    expect((await reopen({ status: "in_review" }, { status: "completed", node_statuses: lineNodes("park") }, { line_trial: { since: T0 } })).held).toBe(true);
    expect((await reopen({ status: "in_review", source: undefined }, { status: "completed", node_statuses: lineNodes("park") })).held).toBe(true);
  });

  test("the line's own reopen lets go too: a finding after a quiet close, or during the watch after a ship", async () => {
    for (const [task, nodes] of [
      [{ status: "dropped", closed_at: T0 + 20, readiness: "not_actionable", goal_ref: "pr-1" }, lineNodes("park")],
      [{ status: "done", closed_at: T0 + 20, readiness: "ready", goal_ref: "pr-1", watch_until: T0 + 7 * 86_400_000 }, lineNodes("decide", "ship", "watch")],
    ] as const) {
      const { t, ids, read } = await setup(task, { status: "completed", node_statuses: nodes });
      await t.run(async (ctx) => { await moveTaskStatus(ctx, await ctx.db.get(ids.taskId), "open", { actorUserId: ids.owner, now: T0 + 30 }); });
      const { task: after } = await read();
      expect(after).toMatchObject({ status: "open" });
      expect(after.workflow_run_id).toBeUndefined();
    }
  });

  test("the repair of an old run end applies the run end's rule: a ready problem with a goal keeps the run that left it, another lets go", async () => {
    for (const [readiness, goal_ref, held] of [["ready", "in-1", true], ["ready", "none", false], ["not_actionable", "none", false]] as const) {
      const { t, ids, end, read } = await setup({ status: "in_review", readiness, goal_ref }, { status: "completed" });
      await end(lineNodes("park"));
      expect((await t.mutation(internal.workflow_runs.repairLineCauseStatus, { dry_run: false })).moved).toEqual([{ task: "ct-1", from: "in_review", to: "open" }]);
      expect((await read()).task.workflow_run_id === ids.runId).toBe(held);
    }
  });
});

describe("the gate (LE11, LE16)", () => {
  test("a card waiting moves the cause to review with history and tells the person holding it", async () => {
    const { t, ids, read } = await setup({ status: "in_progress" });
    const out = await t.mutation(api.workflow_runs.pauseAtGate, {
      api_token: TOKEN, run_id: ids.runId, node_id: "decide", prompt: "Ship this change?",
      choices: [{ key: "S", label: "[S] Ship", target: "ship" }, { key: "D", label: "[D] Drop", target: "drop" }],
    });
    expect(out.decision_short_id).toBeTruthy();
    const { task, history, notes } = await read();
    expect(task.status).toBe("in_review");
    expect(history.map((h: any) => [h.old_value, h.new_value])).toEqual([["in_progress", "in_review"]]);
    const waiting = notes.filter((n) => n.type === "card_waiting");
    expect(waiting).toHaveLength(1);
    expect(String(waiting[0].recipient_user_id)).toBe(String(ids.owner));
    expect(waiting[0].link).toBe(`/decisions/${out.decision_short_id}`);
  });

  test("the notice names the change by the card's headline, with the cause's id", async () => {
    const { t, ids, read } = await setup({ status: "in_progress" });
    await t.mutation(api.workflow_runs.pauseAtGate, {
      api_token: TOKEN, run_id: ids.runId, node_id: "decide", prompt: "Ship this change?",
      choices: [{ key: "S", label: "[S] Ship", target: "ship" }, { key: "D", label: "[D] Drop", target: "drop" }],
      // Not a whole card: the gate asks without it, and the headline still names the change.
      card: { headline: "Follow-ups lead with the question" },
    });
    const { notes } = await read();
    const waiting = notes.filter((n) => n.type === "card_waiting");
    expect(waiting).toHaveLength(1);
    expect(waiting[0].message).toContain("Follow-ups lead with the question (ct-1)");
  });

  const askCard = (t: any, runId: any) => t.mutation(api.workflow_runs.pauseAtGate, {
    api_token: TOKEN, run_id: runId, node_id: "decide", prompt: "Ship this change?",
    choices: [{ key: "S", label: "[S] Ship", target: "ship" }, { key: "D", label: "[D] Drop", target: "drop" }],
  });
  const waitingUnread = async (read: () => Promise<{ notes: any[] }>) =>
    (await read()).notes.filter((n) => n.type === "card_waiting" && !n.read);

  test("a card withdrawn with its run leaves no card waiting notice behind", async () => {
    const { t, ids, read } = await setup({ status: "in_progress" });
    await askCard(t, ids.runId);
    expect(await waitingUnread(read)).toHaveLength(1);
    // Dropping the cause cancels the run, which withdraws its open card.
    await t.mutation(api.tasks.update, { api_token: TOKEN, short_id: "ct-1", status: "dropped" });
    const decision = await t.run(async (ctx) => (await ctx.db.query("session_decisions").first()) as any);
    expect(decision.status).toBe("withdrawn");
    expect(await waitingUnread(read)).toHaveLength(0);
  });

  test("a runner stopped at its card fails the run and withdraws the card with it", async () => {
    const { t, ids, read } = await setup({ status: "in_progress" });
    await askCard(t, ids.runId);
    // What the runner sends on SIGINT/SIGTERM while it waits at the gate.
    await t.mutation(api.workflow_runs.updateProgress, {
      api_token: TOKEN, run_id: ids.runId, current_node_id: "decide", node_id: "decide",
      node_status: "failed", run_status: "failed", fail_reason: "the runner was stopped (SIGINT) at decide",
    });
    const decision = await t.run(async (ctx) => (await ctx.db.query("session_decisions").first()) as any);
    expect(decision.status).toBe("withdrawn");
    expect(await waitingUnread(read)).toHaveLength(0);
    const run = await t.run(async (ctx) => (await ctx.db.get(ids.runId)) as any);
    expect(run.fail_reason).toBe("the runner was stopped (SIGINT) at decide");
  });

  test("a card answered somewhere other than the notice settles the notice too", async () => {
    const { t, ids, read } = await setup({ status: "in_progress" });
    await askCard(t, ids.runId);
    const other = await t.run(async (ctx) => ctx.db.insert("notifications", {
      recipient_user_id: ids.owner, type: "card_waiting", entity_type: "task", entity_id: String(ids.taskId),
      link: "/decisions/someone-else", message: "another card", read: false, created_at: T0,
    } as any));
    await t.mutation(api.workflow_runs.respondToGateFromCli, { api_token: TOKEN, run_id: ids.runId, response: "S" });
    const unread = await waitingUnread(read);
    // Only this card's notice settles; another card's stays.
    expect(unread.map((n) => String(n._id))).toEqual([String(other)]);
  });

  test("a review approve inside a live line run leaves the cause in review: the run decides done", async () => {
    const { t, ids, read } = await setup({ status: "in_progress" });
    await t.mutation(api.tasks.update, { api_token: TOKEN, short_id: "ct-1", status: "done", review_verdict: "approve" });
    const { task } = await read();
    expect(task.status).toBe("in_review");
    expect(task.review_verdict?.verdict).toBe("approve");
    // Once the run is over, an approve closes as it always did.
    await t.run(async (ctx) => { await ctx.db.patch(ids.runId, { status: "completed" } as any); });
    await t.mutation(api.tasks.update, { api_token: TOKEN, short_id: "ct-1", status: "done", review_verdict: "approve" });
    expect((await read()).task.status).toBe("done");
  });
});

describe("a person's status wins (LM3)", () => {
  test("dropping a cause stops its live run and withdraws nothing it should keep", async () => {
    const { t, ids, read } = await setup({ status: "in_progress" }, { current_node_id: "implement" });
    await t.mutation(api.tasks.update, { api_token: TOKEN, short_id: "ct-1", status: "dropped" });
    const run = await t.run(async (ctx) => (await ctx.db.get(ids.runId)) as any);
    expect(run).toMatchObject({ status: "failed", fail_reason: "Stopped: the problem was dropped by a person" });
    expect((await read()).task.status).toBe("dropped");
  });

  test("the line's own drop station does not stop the run that is dropping", async () => {
    const { t, ids } = await setup({ status: "in_review" }, { current_node_id: "drop" });
    await t.mutation(api.tasks.update, { api_token: TOKEN, short_id: "ct-1", status: "dropped" });
    const run = await t.run(async (ctx) => (await ctx.db.get(ids.runId)) as any);
    expect(run.status).toBe("running");
  });

  test("a trial project's run is a line run whatever its graph: a drop stops one waiting at a gate, never one whose own script station is closing (ct-59242, ct-59534)", async () => {
    const trialNodes = [node("start", T0), node("bind", T0 + 1)];
    const onTrial = async (run: Record<string, any>) => {
      const s = await setup({ status: "in_review" }, { workflow_name: "agentwatch_trial", node_statuses: trialNodes, ...run });
      await s.t.run(async (ctx) => {
        const project = await ctx.db.insert("projects", { title: "Trial", user_id: s.ids.owner, workspace: `user:${s.ids.owner}`, status: "active", line_trial: { since: T0, by: s.ids.owner }, created_at: T0, updated_at: T0 } as any);
        const workflow = await ctx.db.insert("workflows", { user_id: s.ids.owner, name: "agentwatch_trial", slug: "agentwatch_trial", source: "", nodes: [{ id: "decide", label: "Decide", shape: "hexagon", type: "human" }, { id: "judge_wrong", label: "Judge wrong", shape: "parallelogram", type: "script", script: "cast line dissolve" }], edges: [], created_at: T0, updated_at: T0 } as any);
        await ctx.db.patch(s.ids.taskId, { project_id: project } as any);
        await ctx.db.patch(s.ids.runId, { workflow_id: workflow } as any);
      });
      await s.t.mutation(api.tasks.update, { api_token: TOKEN, short_id: "ct-1", status: "dropped" });
      return s.t.run(async (ctx) => (await ctx.db.get(s.ids.runId)) as any);
    };
    expect(await onTrial({ status: "paused", current_node_id: "decide", gate_node_id: "decide" })).toMatchObject({ status: "failed", fail_reason: "Stopped: the problem was dropped by a person" });
    expect((await onTrial({ status: "running", current_node_id: "judge_wrong" })).status).toBe("running");
  });

  test("a run its problem's close ended keeps that reason and leaves the closed problem alone when its runner reports the failure it saw", async () => {
    const { t, ids, read } = await setup({ status: "in_review" }, { status: "paused", current_node_id: "decide", gate_node_id: "decide", node_statuses: lineNodes("decide") });
    await t.mutation(api.tasks.update, { api_token: TOKEN, short_id: "ct-1", status: "dropped" });
    await t.mutation(api.workflow_runs.updateProgress, { api_token: TOKEN, run_id: ids.runId, current_node_id: "decide", node_id: "decide", node_status: "failed", run_status: "failed", fail_reason: "no outgoing edge from decide (outcome failure, review_verdict none)" });
    const run = await t.run(async (ctx) => (await ctx.db.get(ids.runId)) as any);
    expect(run).toMatchObject({ status: "failed", fail_reason: "Stopped: the problem was dropped by a person" });
    const { task } = await read();
    expect(task.status).toBe("dropped");
    expect(task.execution_status).toBeUndefined();
  });

  test("a session's close is not a person's: the run goes on", async () => {
    const { t, ids } = await setup({ status: "in_progress" }, { current_node_id: "implement" });
    await t.mutation(api.tasks.update, { api_token: TOKEN, short_id: "ct-1", status: "dropped", conversation_id: "sess-line" });
    const run = await t.run(async (ctx) => (await ctx.db.get(ids.runId)) as any);
    expect(run.status).toBe("running");
  });
});

describe("the repair (LE16)", () => {
  test("moves causes the old run end left in review, dry run first", async () => {
    const { t, ids, end, read } = await setup({ status: "in_review", closed_at: T0 + 2 }, { status: "completed" });
    await end(lineNodes("decide", "ship", "watch"));
    const dry = await t.mutation(internal.workflow_runs.repairLineCauseStatus, { dry_run: true });
    expect(dry.moved).toEqual([{ task: "ct-1", from: "in_review", to: "done" }]);
    expect((await read()).task.status).toBe("in_review");
    const applied = await t.mutation(internal.workflow_runs.repairLineCauseStatus, { dry_run: false });
    expect(applied.moved).toHaveLength(1);
    const { task, history } = await read();
    expect(task.status).toBe("done");
    // Closed when the run shipped (watch completed at T0 + 12), not when the repair ran.
    expect(task.closed_at).toBe(T0 + 12);
    expect(history.map((h: any) => [h.old_value, h.new_value])).toEqual([["in_review", "done"]]);
    // Run again: nothing left to move.
    expect((await t.mutation(internal.workflow_runs.repairLineCauseStatus, { dry_run: false })).moved).toEqual([]);
    void ids;
  });

  test("a status a person moved after the run ended stands", async () => {
    const { t, ids, end } = await setup({ status: "in_review" }, { status: "completed", updated_at: T0 + 100 });
    await end(lineNodes("park"));
    await t.run(async (ctx) => {
      await ctx.db.insert("task_history", { task_id: ids.taskId, user_id: ids.owner, actor_type: "user", action: "updated", field: "status", old_value: "open", new_value: "in_review", created_at: T0 + 200 } as any);
    });
    const out = await t.mutation(internal.workflow_runs.repairLineCauseStatus, { dry_run: true });
    expect(out).toMatchObject({ moved: [], skipped: 1 });
  });
});

describe("the repair restamps its own close (LE16)", () => {
  test("a cause the first pass closed at repair time gets the ship's time", async () => {
    const repairAt = T0 + 50_000_000;
    const { t, ids, end, read } = await setup({ status: "done", closed_at: repairAt }, { status: "completed", updated_at: T0 + 100 });
    await end(lineNodes("decide", "ship", "watch"));
    await t.run(async (ctx) => {
      await ctx.db.insert("task_history", { task_id: ids.taskId, user_id: ids.owner, actor_type: "system", action: "updated", field: "status", old_value: "in_review", new_value: "done", created_at: repairAt } as any);
    });
    const dry = await t.mutation(internal.workflow_runs.repairLineCauseStatus, { dry_run: true });
    expect(dry.restamped).toEqual([{ task: "ct-1", from: repairAt, to: T0 + 12 }]);
    await t.mutation(internal.workflow_runs.repairLineCauseStatus, { dry_run: false });
    expect((await read()).task.closed_at).toBe(T0 + 12);
    expect((await t.mutation(internal.workflow_runs.repairLineCauseStatus, { dry_run: true })).restamped).toEqual([]);
  });

  test("a person's close stands", () => {
    const run = { status: "completed", updated_at: T0 + 100, node_statuses: lineNodes("watch") };
    const at = T0 + 50_000_000;
    expect(repairedClosedAt({ status: "done", closed_at: at }, run, [{ created_at: at, new_value: "done", actor_type: "user" }])).toBeNull();
    expect(repairedClosedAt({ status: "done", closed_at: at }, run, [{ created_at: at, new_value: "done", actor_type: "system" }])).toBe(T0 + 10);
    expect(repairedClosedAt({ status: "done", closed_at: T0 + 20 }, run, [{ created_at: T0 + 20, new_value: "done" }])).toBeNull();
  });
});

// A flow that is not the line (ct-98836): Review approves, then Merge fails and the run stops at Not merged.
describe("a review approve inside a run that is not a line run", () => {
  const changeNodes = (...ids: string[]) => [node("start", T0), ...ids.map((id, i) => node(id, T0 + 10 + i))];
  const approve = (t: any) => t.mutation(api.tasks.update, { api_token: TOKEN, short_id: "ct-1", status: "done", review_verdict: "approve" });

  test("holds the task in review while the run goes on", async () => {
    const { t, read } = await setup({ status: "in_review" }, { workflow_name: "change", node_statuses: changeNodes("pr", "review") });
    await approve(t);
    const { task } = await read();
    expect(task.status).toBe("in_review");
    expect(task.review_verdict.verdict).toBe("approve");
  });

  test("a run that stops at Not merged leaves its task open, never done", async () => {
    const { t, end, finish, read } = await setup({ status: "in_review" }, { workflow_name: "change", node_statuses: changeNodes("pr", "review") });
    await approve(t);
    await end(changeNodes("pr", "review", "verdicts", "merge", "unshipped"));
    await finish("failed");
    const { task, history } = await read();
    expect(task.status).not.toBe("done");
    expect(task.execution_status).toBe("blocked");
    expect(history.some((h: any) => h.new_value === "done")).toBe(false);
  });

  test("a run that merges and goes live makes its task done", async () => {
    const { t, end, finish, read } = await setup({ status: "in_review" }, { workflow_name: "change", node_statuses: changeNodes("pr", "review") });
    await approve(t);
    await end(changeNodes("pr", "review", "verdicts", "merge", "landed", "deploy__wait"));
    await finish("completed");
    expect((await read()).task.status).toBe("done");
  });

  // Polish round 6 (verifier): a run handed to the role behind it completes with nothing merged; the reviewer's approve
  // must not close the task until the role's merge goes live.
  test("a run handed to its role leaves the task where it was; once its merge is recorded the approve closes it", () => {
    const handed = { created_at: T0, status: "completed", current_node_id: "handed", node_statuses: changeNodes("pr", "review", "verdicts", "merge") };
    expect(runEndStatus("in_review", "completed", handed, { verdict: "approve", at: T0 + 1 })).toBeNull();
    expect(runEndStatus("in_progress", "completed", handed, { verdict: "approve", at: T0 + 1 })).toBe("in_review");
    expect(runEndStatus("in_review", "completed", { ...handed, current_node_id: "exit", merge: { sha: "f".repeat(40) } }, { verdict: "approve", at: T0 + 1 })).toBe("done");
  });

  test("an approve from an earlier run does not close the task at this run's end", () => {
    const run = { created_at: T0, node_statuses: changeNodes("pr") };
    expect(runEndStatus("in_review", "completed", run, { verdict: "approve", at: T0 + 1 })).toBe("done");
    expect(runEndStatus("in_review", "completed", run, { verdict: "approve", at: T0 - 1 })).toBeNull();
    expect(runEndStatus("in_review", "completed", run, { verdict: "changes", at: T0 + 1 })).toBeNull();
    expect(runEndStatus("in_review", "failed", run, { verdict: "approve", at: T0 + 1 })).toBeNull();
  });
});

// ct-104341: a review-only run approved, and the task read Done for three weeks with its pull request open. ct-114790:
// an approve after its landing run had failed closed it, twice in a day.
describe("an approve on a change that has not landed (ct-117630)", () => {
  const OWN = { branch: "codecast/change-ct-1", message: "Fix" };
  const REVIEW = `digraph review { graph [kind="segment", takes="task,branch"] start [shape=Mdiamond] }`;
  const CHANGE = `digraph change { graph [kind="line", takes="task,branch"] start [shape=Mdiamond] }`;
  const approve = (t: any) => t.mutation(api.tasks.update, { api_token: TOKEN, short_id: "ct-1", status: "done", review_verdict: "approve" });
  const flow = async (s: Awaited<ReturnType<typeof setup>>, source: string) => s.t.run(async (ctx) => {
    const workflow_id = await ctx.db.insert("workflows", { user_id: s.ids.owner, name: "f", slug: "f", source, nodes: [], edges: [], created_at: T0, updated_at: T0 } as any);
    await ctx.db.patch(s.ids.runId, { workflow_id, node_statuses: [node("start", T0), node("review", T0 + 10)] } as any);
  });
  const push = async (s: Awaited<ReturnType<typeof setup>>, at: number, branch = "codecast/change-ct-1", kind = "commit") => s.t.run(async (ctx) => {
    await ctx.db.insert("external_events", { source: "github", kind, title: "Fix", branch, task_id: s.ids.taskId, task_ids: [s.ids.taskId], dedupe_key: `${kind}:${at}`, created_at: at } as any);
  });

  test("a review-only run that completes leaves it approved and in review", async () => {
    const s = await setup({ status: "in_review", source: "agent" }, { workflow_name: "review" });
    await flow(s, REVIEW);
    await approve(s.t);
    await s.finish("completed");
    const { task, history } = await s.read();
    expect(task).toMatchObject({ status: "in_review", review_verdict: { verdict: "approve" } });
    expect(history.some((h: any) => h.new_value === "done")).toBe(false);
  });

  test("an approve with no run going leaves it in review, after a failed landing and with only a push on record", async () => {
    const failed = await setup({ status: "in_review", source: "agent" }, { workflow_name: "change", status: "failed" });
    await flow(failed, CHANGE);
    await approve(failed.t);
    expect((await failed.read()).task.status).toBe("in_review");
    const pushed = await setup({ status: "in_progress", source: "agent" }, { workflow_name: "line", status: "failed" });
    await push(pushed, T0 + 5);
    await approve(pushed.t);
    expect((await pushed.read()).task.status).toBe("in_review");
  });

  test("landed, by a push to main or a completed landing flow, it closes; a push after that holds it again", async () => {
    const landed = { sha: "a".repeat(40), at: T0 + 20, url: "u", repository: "o/r", branch: "main", own_at: T0 + 20 };
    for (const how of ["main", "flow"] as const) {
      const s = await setup({ status: "in_review", source: "agent", ...(how === "main" ? { landed } : {}) }, { workflow_name: "change", status: how === "flow" ? "completed" : "failed" });
      await flow(s, CHANGE);
      if (how !== "flow") await push(s, T0 + 5);
      if (how === "main") await push(s, T0 + 21, "main");
      await approve(s.t);
      expect([how, (await s.read()).task.status]).toEqual([how, "done"]);
    }
    const again = await setup({ status: "in_review", source: "agent", landed }, { workflow_name: "change", status: "failed" });
    await push(again, T0 + 30);
    await approve(again.t);
    expect((await again.read()).task.status).toBe("in_review");
  });

  test("approved first and landed after, by a run that merges or a push to main, it closes then", async () => {
    for (const how of ["merge", "push"] as const) {
      const s = await setup({ status: "in_review", source: "agent" }, { workflow_name: "review" });
      await flow(s, REVIEW);
      await approve(s.t);
      await s.finish("completed");
      expect([how, (await s.read()).task.status]).toEqual([how, "in_review"]);
      const later = (await s.read()).task.review_verdict.at + 10;
      if (how === "merge") {
        await s.t.run(async (ctx) => {
          const { _id, _creationTime, ...run } = (await ctx.db.get(s.ids.runId)) as any;
          const ship = await ctx.db.insert("workflow_runs", { ...run, workflow_name: "ship", status: "running", created_at: later, merge: { sha: "b".repeat(40), branch: "codecast/change-ct-1", into: "main", at: later + 1 } });
          await ctx.db.patch(s.ids.taskId, { workflow_run_id: ship } as any);
          s.ids.runId = ship;
        });
        await s.finish("completed");
      } else {
        await s.t.run(async (ctx) => { await recordLanded(ctx, [s.ids.taskId], { sha: "b".repeat(40), at: later, repository: "o/r", branch: "main" }, OWN); });
      }
      expect([how, (await s.read()).task.status]).toEqual([how, "done"]);
    }
  });

  test("a landing closes nothing no review approved, nor what a live run still carries", async () => {
    for (const [task, status] of [[{ review_verdict: { verdict: "changes", at: T0 } }, "failed"], [{}, "failed"], [{ review_verdict: { verdict: "approve", at: T0, waits: true } }, "running"]] as const) {
      const s = await setup({ status: "in_review", source: "agent", ...task }, { workflow_name: "change", status });
      await s.t.run(async (ctx) => { await recordLanded(ctx, [s.ids.taskId], { sha: "b".repeat(40), at: T0 + 20, repository: "o/r", branch: "main" }, OWN); });
      expect((await s.read()).task.status).toBe("in_review");
    }
  });

  const EARLIER = { sha: "a".repeat(40), at: T0 - 5000, url: "u", repository: "o/r", branch: "main", own_at: T0 - 5000 };

  test("an earlier landing does not answer for a later run's change, whether or not its push is on record", async () => {
    for (const old of [false, true]) {
      const judged = await setup({ status: "in_review", source: "agent", landed: EARLIER }, { workflow_name: "review" });
      await flow(judged, REVIEW);
      if (old) await push(judged, T0 - 6000);
      await approve(judged.t);
      await judged.finish("completed");
      expect([old, (await judged.read()).task.status]).toEqual([old, "in_review"]);
      const failed = await setup({ status: "in_review", source: "agent", landed: EARLIER }, { workflow_name: "change", status: "failed" });
      await flow(failed, CHANGE);
      if (old) await push(failed, T0 - 6000);
      await approve(failed.t);
      expect([old, (await failed.read()).task.status]).toEqual([old, "in_review"]);
    }
  });

  test("a deploy run after the landing leaves it landed", async () => {
    const s = await setup({ status: "in_review", source: "agent", landed: EARLIER }, { workflow_name: "deploy", status: "completed" });
    await flow(s, `digraph deploy { graph [kind="segment", takes="branch"] wait [script="cast flow await-deploy --run $run_id"] }`);
    await approve(s.t);
    expect((await s.read()).task.status).toBe("done");
  });

  test("an approve closes one round: reopened, the task's next landing needs its own", async () => {
    for (const how of ["push", "run"] as const) {
      const s = await setup({ status: "in_review", source: "agent" }, { workflow_name: "change", status: "failed" });
      await flow(s, CHANGE);
      await approve(s.t);
      const first = (await s.read()).task.review_verdict.at + 10;
      const land = (sha: string, at: number) => s.t.run(async (ctx) => { await recordLanded(ctx, [s.ids.taskId], { sha: sha.repeat(40), at, repository: "o/r", branch: "main" }, OWN); });
      await land("b", first);
      expect((await s.read()).task.status).toBe("done");
      for (const status of ["in_progress", "in_review"]) await s.t.mutation(api.tasks.update, { api_token: TOKEN, short_id: "ct-1", status });
      if (how === "run") await s.t.run(async (ctx) => { await ctx.db.patch(s.ids.runId, { workflow_name: "ship", status: "running", created_at: first + 5, merge: { sha: "c".repeat(40), branch: "x", into: "main", at: first + 9 } } as any); });
      await land("c", first + 10);
      if (how === "run") await s.finish("completed");
      expect([how, (await s.read()).task.status]).toEqual([how, "in_review"]);
    }
  });

  test("a run that only took the task closes nothing on an approve an earlier landing used", async () => {
    const s = await setup({ status: "in_review", source: "agent", landed: EARLIER, review_verdict: { verdict: "approve", at: T0 - 6000 } }, { workflow_name: "research" });
    await flow(s, `digraph research { graph [takes="task"] start [shape=Mdiamond] }`);
    await s.finish("completed");
    expect((await s.read()).task.status).toBe("in_review");
  });

  test("a commit that only mentions the task lands nothing of it, before its approve or after", async () => {
    const MENTIONS = ["Other work, related to ct-1", "Fix the race (ct-1) (#12)", "Other work\n\nFollows ct-1, still in review.", "Other work\n\nTask: ct-1 comes next"];
    for (const [first, message] of MENTIONS.flatMap((m) => [["approve", m], ["mention", m]] as const)) {
      const s = await setup({ status: "in_review", source: "agent" }, { workflow_name: "line", status: "failed" });
      await push(s, T0 + 5);
      const mention = () => s.t.run(async (ctx) => { await recordLanded(ctx, [s.ids.taskId], { sha: "d".repeat(40), at: Date.now() + 1000, repository: "o/r", branch: "main" }, { branch: "feat/other", message }); });
      if (first === "mention") await mention();
      await approve(s.t);
      if (first === "approve") await mention();
      expect([first, message, (await s.read()).task.status]).toEqual([first, message, "in_review"]);
      await s.t.run(async (ctx) => { await recordLanded(ctx, [s.ids.taskId], { sha: "e".repeat(40), at: Date.now() + 1000, repository: "o/r", branch: "main" }, { message: "Fix the checkout\n\nWhy it threw.\n\nTask: ct-1" }); });
      expect([first, (await s.read()).task.status]).toEqual([first, "done"]);
    }
  });

  test("each caller holds to it: an approve and a run's end on a stamp a mention left, however old", async () => {
    const stamp = { sha: "d".repeat(40), at: T0 + 50, url: "u", repository: "o/r", branch: "main" };
    for (const landed of [stamp, { ...stamp, own_at: 0 }]) {
      const approved = await setup({ status: "in_review", source: "agent", landed }, { workflow_name: "line", status: "failed" });
      await push(approved, T0 + 5);
      await approve(approved.t);
      expect((await approved.read()).task.status).toBe("in_review");
      const ended = await setup({ status: "in_review", source: "agent", landed }, { workflow_name: "review" });
      await flow(ended, REVIEW);
      await push(ended, T0 + 5);
      await approve(ended.t);
      await ended.finish("completed");
      expect((await ended.read()).task.status).toBe("in_review");
    }
  });

  test("a landing flow that handed its merge to a role has not landed it", async () => {
    const s = await setup({ status: "in_review", source: "agent" }, { workflow_name: "change", status: "completed", current_node_id: "handed" });
    await flow(s, CHANGE);
    await approve(s.t);
    expect((await s.read()).task.status).toBe("in_review");
  });

  test("an open pull request linked to the task holds it, whatever its branch and however old; a merged one does not", async () => {
    for (const [state, landed, status] of [["open", undefined, "in_review"], ["merged", undefined, "done"], ["open", EARLIER, "in_review"], ["open", { ...EARLIER, at: T0 + 20, own_at: T0 + 20 }, "in_review"]] as const) {
      const s = await setup({ status: "in_review", source: "agent", ...(landed ? { landed } : {}) }, { workflow_name: "research", status: "failed" });
      await s.t.run(async (ctx) => {
        const pr_id = await ctx.db.insert("pull_requests", { github_pr_id: 9, repository: "o/r", number: 4, title: "Fix the intro (ct-1)", body: "", state, author_github_username: "ana", head_ref: "feat/intro", base_ref: "main", linked_session_ids: [], task_ids: [s.ids.taskId], team_id: (await ctx.db.insert("teams", { name: "T", created_at: T0, invite_code: "t" } as any)), created_at: T0, updated_at: T0 } as any);
        await ctx.db.insert("external_events", { source: "github", kind: "pr_opened", title: "Opened", branch: "feat/intro", pr_id, pr_number: 4, task_id: s.ids.taskId, task_ids: [s.ids.taskId], dedupe_key: "pr", created_at: T0 + 5 } as any);
      });
      await approve(s.t);
      expect([state, landed?.at, (await s.read()).task.status]).toEqual([state, landed?.at, status]);
    }
  });

  test("a landing run that ends with another pull request of the task open leaves it in review; its own does not hold it", async () => {
    for (const [own, status] of [[false, "in_review"], [true, "done"]] as const) {
      const s = await setup({ status: "in_review", source: "agent" }, { workflow_name: "change", ...(own ? { pr: { repository: "o/r", number: 4, first_head_sha: "h", head_sha: "h", at: T0 } } : {}) });
      await flow(s, CHANGE);
      await s.t.run(async (ctx) => {
        const pr_id = await ctx.db.insert("pull_requests", { github_pr_id: 9, repository: "o/r", number: 4, title: "Web half (ct-1)", body: "", state: "open", author_github_username: "ana", head_ref: "feat/web", base_ref: "main", linked_session_ids: [], task_ids: [s.ids.taskId], team_id: (await ctx.db.insert("teams", { name: "T", created_at: T0, invite_code: "t" } as any)), created_at: T0, updated_at: T0 } as any);
        await ctx.db.insert("external_events", { source: "github", kind: "pr_opened", title: "Opened", branch: "feat/web", pr_id, pr_number: 4, task_id: s.ids.taskId, task_ids: [s.ids.taskId], dedupe_key: "pr", created_at: T0 + 5 } as any);
      });
      await approve(s.t);
      await s.finish("completed");
      expect([own, (await s.read()).task.status]).toEqual([own, status]);
    }
  });

  test("a task with no code closes on its approve", async () => {
    const s = await setup({ status: "in_review", source: "agent" }, { workflow_name: "research", status: "failed" });
    await approve(s.t);
    expect((await s.read()).task.status).toBe("done");
  });
});

describe("runEndStatus and repairedLineStatus", () => {
  const nodes = (...ends: string[]) => ({ node_statuses: lineNodes(...ends) });
  test("never overwrites done or dropped", () => {
    expect(runEndStatus("done", "completed", nodes("watch"))).toBeNull();
    expect(runEndStatus("dropped", "completed", nodes())).toBeNull();
  });
  test("ship is done, park is open, a still working run goes to review, anything else stands", () => {
    expect(runEndStatus("in_review", "completed", nodes("watch"))).toBe("done");
    expect(runEndStatus("in_progress", "completed", nodes("park"))).toBe("open");
    expect(runEndStatus("in_progress", "completed", nodes())).toBe("in_review");
    expect(runEndStatus("open", "completed", nodes("review"))).toBeNull();
    expect(runEndStatus("in_progress", "failed", nodes("watch"))).toBeNull();
  });
  // An agentwatch-shaped spine starts at bind and has no ground station: its graph makes it a line run.
  const spine = ["start", "bind", "investigate", "card", "decide", "ship", "watch", "drop", "dissolve", "exit"].map((id) => ({ id, h: id }));
  const spineRun = (...visited: string[]) => ({ graph_nodes: spine, node_statuses: [node("start", T0), node("bind", T0 + 1), ...visited.map((id, i) => node(id, T0 + 10 + i))] });
  test("a run of a spine that starts at bind is a line run: its ship makes the problem done, its drop and dissolve end it", () => {
    expect(runEndStatus("open", "completed", spineRun("card", "decide", "ship", "watch"))).toBe("done");
    expect(runEndStatus("in_review", "completed", spineRun("card", "decide", "ship", "watch"))).toBe("done");
    expect(repairedLineStatus({ status: "in_review" }, { status: "completed", ...spineRun("card", "decide", "drop") })).toBe("dropped");
    expect(repairedLineStatus({ status: "in_review" }, { status: "completed", ...spineRun("investigate", "dissolve") })).toBe("done");
  });
  test("a graph that does not ask a card and watch the change is not a line run, whatever its stations are named", () => {
    const deploy = { graph_nodes: ["start", "ci", "live", "watch", "exit"].map((id) => ({ id, h: id })), node_statuses: [node("start", T0), node("ci", T0 + 1), node("watch", T0 + 2)] };
    expect(runEndStatus("open", "completed", deploy)).toBeNull();
    const segment = { graph_nodes: ["start", "check", "decide", "drop", "exit"].map((id) => ({ id, h: id })), node_statuses: [node("start", T0), node("check", T0 + 1), node("drop", T0 + 2)] };
    expect(repairedLineStatus({ status: "in_review" }, { status: "completed", ...segment })).toBeNull();
  });
  test("the repair reads what the run decided", () => {
    const run = (...ends: string[]) => ({ status: "completed", node_statuses: lineNodes(...ends) });
    expect(repairedLineStatus({ status: "in_review" }, run("watch"))).toBe("done");
    expect(repairedLineStatus({ status: "in_review" }, run("dissolve"))).toBe("done");
    expect(repairedLineStatus({ status: "in_review" }, run("drop"))).toBe("dropped");
    expect(repairedLineStatus({ status: "in_review" }, run("park"))).toBe("open");
    expect(repairedLineStatus({ status: "in_review", review_verdict: { verdict: "reject" } }, run("review"))).toBe("open");
    expect(repairedLineStatus({ status: "in_review" }, run("review"))).toBeNull();
    expect(repairedLineStatus({ status: "open" }, run("watch"))).toBeNull();
  });
});
