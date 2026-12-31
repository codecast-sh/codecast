// A run that carries a change, a task, or both, from its start to the deploy that takes it live
// (docs/architecture/changes.md CH7 to CH11).
import { describe, expect, test } from "bun:test";
import { CHANGE_MIN_CLI } from "@codecast/shared/contracts/codeChange";
import { api, internal } from "./_generated/api";
import { REPO, makeWorld, type World } from "./codeChanges.testkit";
import { recordChangeLanded } from "./lib/codeChangeLanded";
import { carriesForMarker, workspaceMerges } from "./deployCarries";
import { canAccessTask } from "./lib/access";
import { holdsCarried } from "./lib/carriedWork";
import { worksOf } from "./lib/changeKey";
import { releaseHeld } from "./lib/taskLanded";
import { runShipperConversation } from "./lib/runDeploy";
import { settleTask } from "./lib/taskChanges";
import { moveTaskStatus } from "./tasks";

const SHA = (c: string) => c.repeat(40);
const SOURCE = `digraph change {\n  graph [label="Change", kind="line", takes="change,branch"]\n}`;
const NODES = [["start", "start"], ["build", "command"], ["merge", "command"], ["exit", "exit"]].map(([id, type]) => ({ id, label: id === "build" ? "Build" : id, shape: "box", type }));
const EDGES = [{ from: "start", to: "build" }, { from: "build", to: "merge" }, { from: "merge", to: "exit" }];
const BRANCH = "codecast/change-one";

const world = async (opts: { minting?: boolean } = {}) => {
  const w = await makeWorld(opts);
  const flow = await w.run((db) => db.insert("workflows", { user_id: w.ann, team_id: w.team, name: "change", slug: "change", label: "Change", source: SOURCE, nodes: NODES, edges: EDGES, created_at: 1, updated_at: 1 }));
  await w.run((db) => db.insert("devices", { user_id: w.ann, device_id: "mac", label: "Mac", platform: "darwin", last_seen: Date.now() }));
  const session = await w.session(w.ann);
  const token = w.tokenOf(w.ann);
  const create = (args: Record<string, unknown>) => w.t.mutation(api.workflow_runs.createFromCli, { api_token: token, workflow_name: "change", workflow_id: flow, spawner_session: session, project_path: "/work/app", ...args } as any) as Promise<any>;
  const report = (run: any, args: Record<string, unknown>) => w.t.mutation(api.workflow_runs.updateProgress, { api_token: token, run_id: run, current_node_id: "build", ...args } as any);
  const change = async (args: Record<string, unknown> = {}) => (await w.t.mutation(api.codeChanges.resolveFromCli, { api_token: token, repository: REPO, source: "branch", branch: BRANCH, conversation_id: session, ...args } as any)) as any;
  const drain = async () => { await new Promise((done) => setTimeout(done, 20)); await w.t.finishInProgressScheduledFunctions(); };
  return { ...w, flow, session, create, report, change, drain };
};
type W = Awaited<ReturnType<typeof world>>;
const refused = (p: Promise<unknown>) => p.then(() => "went through", (e) => (e.data?.message ?? e.data ?? String(e)) as string);
const land = (w: World, run: any, sha: string) => w.t.run(async (ctx) => {
  await ctx.db.patch(run, { merge: { sha, branch: BRANCH, into: "main", at: Date.now() } });
  return (await recordChangeLanded(ctx as any, { repository: REPO, sha, at: Date.now(), run_id: run, into: "main" })).map((c) => c.short_id);
});
const taskNotes = (w: World, task: any) => w.run(async (db) => (await db.query("task_comments").collect()).filter((c: any) => c.task_id === task).map((c: any) => `${c.comment_type}: ${c.text}`)) as Promise<string[]>;
const changeNotes = (w: World) => w.run(async (db) => (await db.query("change_notes").collect()).map((n: any) => `${n.kind}: ${n.text}`)) as Promise<string[]>;

/** One start of each kind, the run made. */
async function start(w: W, kind: "task" | "change" | "both") {
  const task = kind === "change" ? null : await w.task(w.ann, { status: "in_progress" });
  const made = kind === "task" ? null : await w.change(task ? { task_id: await w.ref(task), task_named: true } : {});
  const { run_id } = await w.create({ ...(task ? { task_id: await w.ref(task) } : {}), ...(made ? { change_id: made.short_id, branch: BRANCH, repository: REPO } : {}) });
  return { task, change: made?.change_id ?? null, run: run_id };
}

describe.each(["task", "change", "both"] as const)("a run with %s", (kind) => {
  test("is created, lands, and its end closes what it was for", async () => {
    const w = await world({ minting: kind !== "task" });
    const { task, change, run } = await start(w, kind);
    const row = await w.row(run);
    expect({ task: row.task_id ?? null, change: row.change_id ?? null, workspace: row.workspace }).toEqual({ task, change, workspace: w.teamKey });
    if (change) {
      expect(row).toMatchObject({ branch: BRANCH, repository: REPO });
      expect((await w.row(change)).started_at).toBeGreaterThan(0);
      // The change's page draws the run, so its log is no session of its own in the inbox.
      const log = await w.row(row.primary_conversation_id);
      expect(!!(log.inbox_stashed_at || log.inbox_hidden || log.inbox_dismissed_at)).toBe(true);
    }
    await w.report(run, { node_id: "build", node_status: "running", branch: BRANCH });
    await w.run((db) => db.patch(run, { review_verdict: { node_id: "build", verdict: "ship", head_sha: SHA("a"), at: Date.now(), attempt: 0 } }));
    const landed = await land(w, run, SHA("a"));
    expect(landed).toEqual(change ? [await w.ref(change)] : []);
    // Landed and still running: its deploy is left, so nothing closes yet.
    if (task) expect((await w.row(task)).status).toBe("in_progress");
    await w.report(run, { current_node_id: "exit", node_id: "exit", node_status: "completed", run_status: "completed" });
    await w.drain();
    if (change) expect(await w.row(change)).toMatchObject({ landed_sha: SHA("a"), landed_shas: [SHA("a")] });
    // One run's end closes a task by its change; a run with a task alone hands it to a person, as before.
    if (task) expect((await w.row(task)).status).toBe(change ? "done" : "in_review");
  });

  test("its machine's death resumes it, and says so where its work is read", async () => {
    const w = await world({ minting: kind !== "task" });
    const { task, change, run } = await start(w, kind);
    await w.report(run, { node_id: "build", node_status: "running", runner_device: "mac", graph_hash: "g1" });
    await w.report(run, { node_id: "build", node_status: "failed", run_status: "failed", fail_reason: "hand jx77sye at build stopped on an auth error before doing the work" });
    await w.t.mutation(internal.machineDeaths.noteMachineDeath, { run_id: run });
    const said = "note: Build stopped on Mac: an auth error (its account was signed out). The run resumes itself at Build in 2 minutes, try 1 of 2.";
    if (task) expect(await taskNotes(w, task)).toContain(said);
    if (change) expect(await changeNotes(w)).toContain(said);
    const { machine_tries } = await w.row(run);
    expect(await w.t.mutation(internal.machineDeaths.resumeMachineDeath, { run_id: run, station: "build", noted_at: machine_tries.at })).toBe(true);
    expect((await w.row(run)).status).toBe("running");
  });

  test("a stop fails it, and what closed its work since refuses the resume", async () => {
    const w = await world({ minting: kind !== "task" });
    const { task, change, run } = await start(w, kind);
    await w.report(run, { node_id: "build", node_status: "running", runner_device: "mac" });
    await w.report(run, { node_id: "build", node_status: "failed", run_status: "failed", fail_reason: "Stopped: the tests fail" });
    if (task) expect(await w.row(task)).toMatchObject({ execution_status: "blocked", execution_concerns: "Stopped: the tests fail" });
    const resume = () => refused(w.t.mutation(api.failedRunResume.resumeFromCli, { api_token: w.tokenOf(w.ann), run_id: run, at: "build", check: true } as any));
    expect(await resume()).toBe("went through");
    if (change) await w.t.mutation(api.codeChanges.dropFromCli, { api_token: w.tokenOf(w.ann), change: await w.ref(change) } as any);
    else await w.run((db) => db.patch(task, { status: "dropped" }));
    expect(await resume()).toBe(`${await w.ref(change ?? task)} ${change ? "was" : "is"} dropped, so this run is not resumed`);
  });
});

describe("a start and its change", () => {
  const count = (w: World) => w.run(async (db) => (await db.query("code_changes").collect()).length);

  test("are one write: what it says finds or makes the change, and the run names it from the first", async () => {
    const w = await world();
    const task = await w.task(w.ann, { title: "Fix the race" });
    const find = { source: "branch", branch: BRANCH, repository: REPO, conversation_id: w.session, task_id: await w.ref(task), task_named: true };
    const started = await w.create({ task_id: await w.ref(task), branch: BRANCH, repository: REPO, find });
    expect(started).toMatchObject({ change: { short_id: "chg-1", branch: BRANCH, workspace: w.teamKey }, task_short_id: await w.ref(task) });
    const change = await w.row(started.change.change_id);
    expect(change).toMatchObject({ title: "Fix the race", task_id: task, branch: BRANCH, repository: REPO, writer_conversation_id: w.session, current_run: started.run_id });
    // Another start is refused while that run is live, --force or not, and leaves nothing behind.
    for (const more of [{}, { force: true }]) expect(await refused(w.create({ task_id: await w.ref(task), branch: BRANCH, repository: REPO, find, ...more }))).toContain("chg-1 already has a live run");
    expect(await w.run(async (db) => (await db.query("workflow_runs").collect()).length)).toBe(1);
    await w.report(started.run_id, { node_id: "build", node_status: "failed", run_status: "failed", fail_reason: "Stopped" });
    const again = await w.create({ task_id: await w.ref(task), branch: BRANCH, repository: REPO, find });
    expect([again.change.short_id, (await w.row(change._id)).current_run, await count(w)]).toEqual(["chg-1", again.run_id, 1]);
  });

  test("a run never gains one: an older CLI's on a free branch goes on alone, and on a change's branch is told to stop", async () => {
    const w = await world();
    const old = async () => { const { run_id } = await w.create({ task_id: await w.ref(await w.task(w.ann)) }); await w.run((db) => db.patch(run_id, { repository: REPO })); return run_id; };
    const [free, late] = [await old(), await old()];
    await w.report(free, { node_id: "build", node_status: "running", branch: "their-own" });
    expect([(await w.row(free)).change_id, (await w.row(free)).status, await count(w)]).toEqual([undefined, "pending", 0]);
    await start(w, "change");
    expect(await w.report(late, { node_id: "build", node_status: "running", branch: BRANCH })).toMatchObject({ ended: { status: "failed", reason: `${BRANCH} is chg-1's, and this run was started without it. Start it again; if the cast on this machine is old, run cast update first` } });
    expect((await w.row(late)).status).toBe("failed");
  });

  test("a run that reports another branch than its change's stops, and its first one is the change's", async () => {
    const w = await world();
    const { change_id, short_id } = await w.change({ source: "session", branch: undefined });
    const { run_id } = await w.create({ change_id: short_id, repository: REPO });
    await w.report(run_id, { node_id: "build", node_status: "running", branch: BRANCH });
    expect((await w.row(change_id)).branch).toBe(BRANCH);
    expect(await w.report(run_id, { node_id: "build", node_status: "running", branch: "other" })).toMatchObject({ ended: { reason: `chg-1 is on ${BRANCH}, and this run says other` } });
    expect((await w.row(change_id)).branch).toBe(BRANCH);
  });

  test("a change it cannot take refuses the start, whatever task it names, and no run is made", async () => {
    const w = await world();
    const change = await w.change();
    const other = { change_id: change.short_id, branch: "other", repository: REPO };
    for (const more of [{}, { task_id: await w.ref(await w.task(w.ann)) }]) expect(await refused(w.create({ ...other, ...more }))).toContain(`chg-1 is on ${BRANCH}, not other`);
    const mine = await w.change({ branch: "mine", task_id: await w.ref(await w.task(w.ann)), task_named: true });
    expect(await refused(w.create({ change_id: mine.short_id, task_id: await w.ref(await w.task(w.ann)) }))).toContain("is for another task than");
    expect(await w.run(async (db) => (await db.query("workflow_runs").collect()).length)).toBe(0);
  });

  test("a machine whose CLI knows no changes is given no run that has one", async () => {
    const w = await world();
    const change = await w.change();
    const there = { detach: true, run_on_device: "mac" };
    expect(await refused(w.create({ change_id: change.short_id, ...there }))).toContain("does not know changes. Run cast update there");
    // One it would have found or made goes on as before changes.
    const { run_id } = await w.create({ ...there, task_id: await w.ref(await w.task(w.ann)), branch: "free", repository: REPO, find: { source: "branch", branch: "free", repository: REPO, conversation_id: w.session } });
    expect([(await w.row(run_id)).change_id, await count(w)]).toEqual([undefined, 1]);
  });

  test("a flow that needs a task and has none gets a carrier in the change's workspace, which ends with it", async () => {
    const w = await world();
    await w.run((db) => db.patch(w.flow, { source: SOURCE.replace("change,branch", "task,branch") }));
    const { run } = await start(w, "change");
    const { change_id, task_id } = await w.row(run);
    const carrier = await w.row(task_id);
    expect(carrier).toMatchObject({ title: "Run of chg-1", carrier_of: change_id, workspace: w.teamKey, status: "in_progress", ephemeral: true });
    expect((await w.row(change_id)).task_id).toBeUndefined();
    await land(w, run, SHA("b"));
    expect((await w.row(task_id)).status).toBe("in_progress");
    await w.report(run, { current_node_id: "exit", node_id: "exit", node_status: "completed", run_status: "completed" });
    expect((await w.row(task_id)).status).toBe("done");
  });
});

describe("a task with two changes", () => {
  test("one landing, one approve or one end never closes it; both do", async () => {
    const w = await world();
    const task = await w.task(w.ann, { status: "in_progress" });
    const ref = await w.ref(task);
    const at = async (branch: string, sha: string) => {
      const change = await w.change({ branch, task_id: ref, task_named: true });
      const run = await w.flowRun(w.ann, { task_id: task, change_id: change.change_id, branch, repository: REPO, workflow_id: w.flow, review_verdict: { node_id: "build", verdict: "ship", head_sha: sha, at: 10, attempt: 0 } });
      return { change: change.change_id, run, sha };
    };
    const a = await at("one", SHA("a")), b = await at("two", SHA("b"));
    await land(w, a.run, a.sha);
    await w.report(a.run, { current_node_id: "exit", node_id: "exit", node_status: "completed", run_status: "completed" });
    expect((await w.row(task)).status).toBe("in_progress");
    await land(w, b.run, b.sha);
    await w.report(b.run, { current_node_id: "exit", node_id: "exit", node_status: "completed", run_status: "completed" });
    expect((await w.row(task)).status).toBe("done");
  });
});

describe("what else holds a task whose change landed", () => {
  const shipped = async () => {
    const w = await world();
    const task = await w.task(w.ann, { status: "in_progress" });
    const at = async (branch: string, land: number | undefined, more: Record<string, unknown> = {}) => {
      const { change_id } = await w.change({ branch, task_id: await w.ref(task), task_named: true });
      await w.run((db) => db.patch(change_id, { started_at: 1, ...(land ? { landed_at: land, landed_sha: SHA("a"), landed_shas: [SHA("a")] } : {}), ...more }));
      return change_id;
    };
    const settle = () => w.t.run((ctx) => settleTask(ctx as any, task as any));
    const approve = (more: Record<string, unknown> = {}) => w.run((db) => db.patch(task, { review_verdict: { verdict: "approve", at: Date.now() }, ...more }));
    const move = (status: "done" | "open") => w.t.run(async (ctx) => moveTaskStatus(ctx, await ctx.db.get(task as any), status, { actorUserId: w.ann as any }));
    const status = async () => (await w.row(task)).status;
    return { w, task, at, settle, approve, move, status };
  };

  test("an open pull request no change holds, until it ends", async () => {
    const { w, task, at, settle, approve, status } = await shipped();
    await at("one", 100);
    await approve();
    const pr = await w.pull(12, { head_ref: `fix-${await w.ref(task)}`, task_ids: [task] });
    await w.run((db) => db.insert("external_events", { team_id: w.team, source: "github", repository: REPO, kind: "pr_opened", title: "Opened", pr_id: pr, task_id: task, dedupe_key: "o", created_at: 50 }));
    expect([await settle(), await status()]).toEqual([false, "in_progress"]);
    await w.run((db) => db.patch(pr, { state: "closed" }));
    await w.t.run((ctx) => releaseHeld(ctx, [task as any]));
    expect(await status()).toBe("done");
  });

  test("a pull request that only mentions it, held by its own change, does not", async () => {
    const { w, task, at, settle, approve } = await shipped();
    await at("one", 100);
    await approve();
    const pr = await w.pull(13, { task_ids: [task] });
    await w.run((db) => db.insert("external_events", { team_id: w.team, source: "github", repository: REPO, kind: "pr_opened", title: "Opened", pr_id: pr, task_id: task, dedupe_key: "o", created_at: 50 }));
    await at("other", undefined, { source: "pr", pr_number: 13 });
    expect(await settle()).toBe(true);
  });

  test("a run of it that has no change, while it is going", async () => {
    const { w, task, at, settle, approve } = await shipped();
    await at("one", 100);
    await approve();
    const run = await w.flowRun(w.ann, { task_id: task, workflow_id: w.flow, status: "running" });
    expect(await settle()).toBe(false);
    await w.run((db) => db.patch(run, { status: "failed" }));
    expect(await settle()).toBe(true);
  });

  test("a change named and never started does not", async () => {
    const { at, settle, approve } = await shipped();
    await at("one", 100);
    await at("two", undefined, { source: "named", started_at: undefined });
    await approve();
    expect(await settle()).toBe(true);
  });

  test("after a reopen, only what landed since closes it, and an old approve covers none of it", async () => {
    const { w, at, approve, move, settle, status } = await shipped();
    const a = await at("one", 100);
    await w.flowRun(w.ann, { change_id: a, status: "completed", review_verdict: { node_id: "build", verdict: "ship", head_sha: SHA("a"), at: 90, attempt: 0 } });
    await approve({ execution_status: "done" });
    await move("done");
    await move("open");
    const b = await at("two", undefined);
    // Dropping the follow-up runs the settle: what landed before the reopen says nothing.
    await w.t.mutation(api.codeChanges.dropFromCli, { api_token: w.tokenOf(w.ann), change: await w.ref(b) } as any);
    await w.drain();
    expect(await status()).toBe("open");
    await at("three", Date.now() + 1000);
    expect([await settle(), await status()]).toEqual([true, "in_review"]);
    await approve({ review_verdict: { verdict: "approve", at: Date.now() + 1000 } });
    expect([await settle(), await status()]).toEqual([true, "done"]);
    expect((await w.row(a)).landed_at).toBe(100);
  });

  test("a hand-off is the agent's own word: the task goes to a person", async () => {
    const { w, task, at, settle, status } = await shipped();
    await at("one", 100);
    await w.run((db) => db.patch(task, { execution_status: "done" }));
    expect([await settle(), await status()]).toEqual([true, "in_review"]);
    expect(await settle()).toBe(false);
  });

  test("a landing that was reverted finishes nothing", async () => {
    const { at, settle, approve } = await shipped();
    await at("one", 100, { reverted_at: 200, reverted_sha: SHA("b") });
    await approve();
    expect(await settle()).toBe(false);
  });
});

describe("a newer run of the change", () => {
  const replaced = async () => {
    const w = await world();
    const { task, change, run } = await start(w, "both");
    await w.report(run, { node_id: "build", node_status: "running", runner_device: "mac", graph_hash: "g1" });
    return { w, task, change, run, again: (more: Record<string, unknown> = {}) => w.flowRun(w.ann, { task_id: task, change_id: change, workflow_id: w.flow, status: "pending", spawner_conversation_id: w.session, created_at: Date.now() + 1000, updated_at: Date.now(), ...more }) };
  };

  test("stands in for the one its machine killed, which is not resumed beside it or after it", async () => {
    const { w, run, again } = await replaced();
    await w.report(run, { node_id: "build", node_status: "failed", run_status: "failed", fail_reason: "hand jx77sye at build stopped on an auth error before doing the work" });
    await w.t.mutation(internal.machineDeaths.noteMachineDeath, { run_id: run });
    const { machine_tries } = await w.row(run);
    const newer = await again();
    expect(await w.t.mutation(internal.machineDeaths.resumeMachineDeath, { run_id: run, station: "build", noted_at: machine_tries.at })).toBe(false);
    expect((await w.row(run)).status).toBe("failed");
    await w.run((db) => db.patch(newer, { status: "failed" }));
    expect(await refused(w.t.mutation(api.failedRunResume.resumeFromCli, { api_token: w.tokenOf(w.ann), run_id: run, at: "build" } as any))).toBe("Another run ships chg-1 now, so this run is not resumed");
  });

  test("keeps the session waiting, and a run of another change does not", async () => {
    for (const other of [false, true]) {
      const { w, run, again } = await replaced();
      await w.run((db) => db.patch(run, { status: "failed" }));
      await again({ status: "running", ...(other ? { change_id: (await w.change({ branch: "other" })).change_id } : {}) });
      await w.t.mutation(internal.runStopTell.tell, { run, reason: "replaced" });
      const told = (await w.run((db) => db.query("pending_messages").collect())) as any[];
      expect(told.filter((m) => m.content.includes("Nothing more is waiting")).length).toBe(other ? 1 : 0);
    }
  });

  test("one of a session's runs with neither a task nor a change is replaced by another like it", async () => {
    const { w, again } = await replaced();
    const bare = { task_id: undefined, change_id: undefined, status: "failed" };
    const run = await again(bare);
    const told = async () => { await w.t.mutation(internal.runStopTell.tell, { run, reason: "replaced" }); return ((await w.run((db) => db.query("pending_messages").collect())) as any[]).filter((m) => m.content.includes("Nothing more is waiting")).length; };
    await again({ ...bare, status: "running" });
    expect(await told()).toBe(0);
    await w.run(async (db) => { for (const r of await db.query("workflow_runs").collect()) if (r.status === "running" && !r.task_id) await db.patch(r._id, { status: "completed" }); });
    expect(await told()).toBe(1);
  });

  test("is one work with it, on the Shipping column and in an incident's count", async () => {
    const { w, run, again } = await replaced();
    const newer = await again();
    const { shippingRunsCore } = await import("./workflow_runs");
    const runs = await w.t.run(async (ctx) => (await shippingRunsCore(ctx as any, w.ann as any, w.teamKey)).runs.map((r) => String(r._id)));
    expect(runs).toEqual([String(newer)]);
    expect(worksOf([await w.row(run), await w.row(newer)])).toBe(1);
    // A run of a task's change is not one work with the task's run that has none.
    expect(worksOf([{ _id: "1", change_id: "x", task_id: "t" }, { _id: "2", change_id: "y", task_id: "t" }, { _id: "3", task_id: "t" }, { _id: "4", task_id: "u" }, { _id: "5" }])).toBe(5);
  });
});

describe("what a run with no task says of itself", () => {
  test("its checked word and its merge are on the change, a role's merge with the role and the change's name", async () => {
    const w = await world();
    const { run } = await start(w, "change");
    const ref = await w.ref((await w.row(run)).change_id);
    await w.t.mutation(internal.originator.noteIntent, { api_token: w.tokenOf(w.ann), run_id: run, text: "Ann said to ship it" } as any);
    expect(await changeNotes(w)).toContain("progress: Ann said to ship it");
    const { recordMergeCore } = await import("./orgLineMerge");
    const role = await w.run((db) => db.insert("org_roles", { name: "Release", handle: "release", host_user_id: w.ann, team_id: w.team, scope: { project_ids: [], plan_ids: [] }, status: "active", anchor_id: undefined, created_at: 1, updated_at: 1 }));
    const standing = await w.run((db) => db.insert("conversations", { user_id: w.ann, team_id: w.team, agent_type: "claude_code", session_id: "standing", started_at: 1, updated_at: 1, message_count: 1, status: "active", standing_role_id: role }));
    const bot = await w.run((db) => db.insert("users", { name: "bot" }));
    const anchor = await w.run((db) => db.insert("anchors", { team_id: w.team, bot_user_id: bot, host_user_id: w.ann, conversation_id: standing, project_path: "/work/app", status: "active", created_at: 1, updated_at: 1 }));
    await w.run(async (db) => { await db.patch(w.team, { features: { org: true } }); await db.patch(role, { anchor_id: anchor }); await db.patch(run, { spawner_conversation_id: standing }); });
    await w.t.run((ctx) => recordMergeCore(ctx, w.ann as any, { run_id: run, sha: SHA("a"), branch: BRANCH, into: "main" }));
    expect((await changeNotes(w)).some((n) => n.startsWith(`review: merged ${BRANCH} into main at aaaaaaaaaa: merge 1 of `) && n.endsWith("today for @release"))).toBe(true);
    const told = (await w.run((db) => db.query("pending_messages").collect())) as any[];
    expect(told.map((m) => m.content).join("\n")).toContain(`The flow merged ${ref} (`);
  });
});

describe("a deploy", () => {
  test("carries two changes that have no task, each once, and the one that landed with no run", async () => {
    const w = await world();
    const now = Date.now();
    await w.run((db) => db.insert("projects", { user_id: w.ann, team_id: w.team, workspace: w.teamKey, title: "App", status: "active", line_profile: { deploy: { command: "x", target: "web" } }, created_at: 1, updated_at: 1 }));
    const landed = async (branch: string, sha: string, ran: boolean) => {
      const { change_id } = await w.change({ branch });
      await w.run((db) => db.patch(change_id, { landed_at: now - 1000, landed_sha: sha, landed_shas: [sha], started_at: 1 }));
      if (ran) await w.flowRun(w.ann, { change_id, branch, status: "completed", merge: { sha, branch, into: "main", at: now - 1000 } });
      return change_id;
    };
    const one = await landed("one", SHA("a"), true), two = await landed("two", SHA("b"), true), three = await landed("three", SHA("c"), false);
    const id = await w.run((db) => db.insert("deploys", { short_id: "dp-1", workspace: w.teamKey, team_id: w.team, target: "web", status: "live", trigger: "outside", source: "m", repository: REPO, sha: SHA("d"), event_ids: [], carries: [], created_at: now, live_at: now, updated_at: now }));
    const carries = await w.t.run(async (ctx) => carriesForMarker(ctx, (await ctx.db.get(id as any)) as any, now));
    expect(carries.map((c) => c.change_id).sort()).toEqual([one, two, three].sort());
    expect(carries.every((c) => c.task_id === undefined)).toBe(true);
    expect(carries.find((c) => c.change_id === three)!.run_id).toBeUndefined();
    // Two that name nothing alike are two: neither hides the other.
    expect(carries.every((c, i) => !holdsCarried([...carries.slice(0, i), ...carries.slice(i + 1)], c))).toBe(true);
    expect(await w.t.run(async (ctx) => (await workspaceMerges(ctx, w.teamKey, now)).length)).toBe(3);
    // A change of another repository is not in this one's deploy.
    await w.run((db) => db.patch(three, { repository: "acme/other" }));
    expect((await w.t.run(async (ctx) => carriesForMarker(ctx, (await ctx.db.get(id as any)) as any, now))).length).toBe(2);
  });
});

describe("a reviewer's verdict on a run with a change", () => {
  const HEAD = SHA("c");
  const reviewed = async () => {
    const w = await world();
    const reviewing = await w.run((db) => db.insert("workflows", { user_id: w.ann, team_id: w.team, name: "change", slug: "change-r", label: "Change", source: SOURCE, nodes: [{ id: "review", label: "Review", shape: "box", type: "agent", reviewer: true }], edges: [], created_at: 1, updated_at: 1 } as any));
    const task = await w.task(w.ann, { status: "in_progress" });
    const { change_id } = await w.change({ task_id: await w.ref(task), task_named: true });
    const { _id, _creationTime, ...like } = await w.row(w.session);
    await w.run((db) => db.insert("conversations", { ...like, session_id: "rev-1", short_id: "jx7rev1", title: "Review" }));
    const run = await w.flowRun(w.ann, { task_id: task, change_id, workflow_id: reviewing, started_at: 1, node_statuses: [{ node_id: "review", status: "running", session_id: "jx7rev1", started_at: Date.now() }] });
    const say = (args: Record<string, unknown>) => w.t.mutation(api.orgLineMerge.recordReviewVerdict, { api_token: w.tokenOf(w.ann), session_id: "rev-1", run_id: run, head_sha: HEAD, verdict: "ship", ...args } as any);
    return { w, task, change_id, run, say };
  };

  test("is on the run and its words on the change; the task has a copy of the words and no verdict", async () => {
    const { w, task, change_id, run, say } = await reviewed();
    expect(await say({ note: "Reads right." })).toMatchObject({ change_id: String(change_id), task_id: String(task) });
    const [note] = await w.run((db) => db.query("change_notes").collect()) as any[];
    expect(note).toMatchObject({ kind: "review", text: "Reads right.", change_id, run_id: run });
    expect((await w.row(run)).review_verdict).toMatchObject({ verdict: "ship", note_id: note._id });
    expect((await w.row(task)).review_verdict).toBeUndefined();
    expect(await taskNotes(w, task)).toEqual(["review: Reads right."]);
    // Filed again with one more answer and no words: the note it already has stays.
    await say({ mechanism: false });
    expect((await w.row(run)).review_verdict).toMatchObject({ mechanism: false, note_id: note._id });
    expect(await changeNotes(w)).toEqual(["review: Reads right."]);
  });

  test("filed with `cast task verdict` lands on the run too, and only from its reviewer", async () => {
    const { w, task, run } = await reviewed();
    await w.run((db) => db.patch(task, { workflow_run_id: run }));
    const verdict = async (conversation_id: string, review_verdict: string) => w.t.mutation(api.tasks.update, { api_token: w.tokenOf(w.ann), short_id: await w.ref(task), conversation_id, review_verdict, review_note: "Reads right." } as any);
    await verdict((await w.row(w.session)).session_id, "approve");
    expect((await w.row(run)).review_verdict).toBeUndefined();
    await verdict("rev-1", "changes");
    expect((await w.row(run)).review_verdict).toMatchObject({ node_id: "review", verdict: "changes" });
    expect(await changeNotes(w)).toEqual(["review: Reads right."]);
  });

  test("vouches for no other change of the task", async () => {
    const { w, task, change_id, say } = await reviewed();
    await say({ note: "Reads right." });
    const landed = { landed_at: 100, landed_sha: SHA("a"), landed_shas: [SHA("a")], started_at: 1 };
    await w.run((db) => db.patch(change_id, landed));
    const other = await w.run((db) => db.insert("code_changes", { short_id: "chg-90", user_id: w.ann, workspace: w.teamKey, title: "Another", title_source: "branch", source: "branch", repository: REPO, branch: "two", task_id: task, created_at: 1, updated_at: 1, ...landed }));
    await w.run(async (db) => { for (const r of await db.query("workflow_runs").collect()) await db.patch(r._id, { status: "completed" }); });
    const settled = async () => { await w.t.run((ctx) => settleTask(ctx as any, task as any)); return (await w.row(task)).status; };
    expect(await settled()).toBe("in_review");
    await w.flowRun(w.ann, { change_id: other, status: "completed", review_verdict: { node_id: "review", verdict: "ship", head_sha: SHA("a"), at: 90, attempt: 0 } });
    expect(await settled()).toBe("done");
  });
});

describe("the task that carries a private change's run", () => {
  const secret = async () => {
    const w = await world();
    const session = await w.run(async (db) => { const { _id, _creationTime, ...like } = await db.get(w.session); return db.insert("conversations", { ...like, session_id: "hidden", is_private: true, team_visibility: "private" }); });
    const made = await w.t.mutation(api.codeChanges.resolveFromCli, { api_token: w.tokenOf(w.ann), source: "session", repository: REPO, conversation_id: session, title: "Prepare the Globex buyout" });
    expect(made.workspace).toBe(`user:${w.ann}`);
    return { ...w, made, hidden: session };
  };
  const seen = (w: any, id: any) => w.t.run(async (ctx: any) => canAccessTask(ctx, w.bob, await ctx.db.get(id)));

  test("is made by the server with the run, where the change is, with no word of the change on it", async () => {
    const w = await secret();
    await w.run((db) => db.patch(w.flow, { source: SOURCE.replace("change,branch", "task,branch") }));
    const { run_id } = await w.create({ change_id: w.made.short_id, branch: BRANCH, repository: REPO });
    const { task_id } = await w.row(run_id);
    expect(await w.row(task_id)).toMatchObject({ title: "Run of chg-1", carrier_of: w.made.change_id, workspace: `user:${w.ann}` });
    expect(await seen(w, task_id)).toBe(false);
    // The sweep does not take it to the team later.
    expect((await w.t.mutation(internal.teamScopeSweep.sweepPage, { table: "tasks" } as any)).stale).toBe(0);
  });
});

test("a runner whose CLI knows no changes is handed the graph in names it fills, whatever started the run", async () => {
  const w = await world();
  const source = SOURCE.replace("\n}", '\n  build [script="cast flow note hi $run_ref"]\n}');
  await w.run((db) => db.patch(w.flow, { source, nodes: NODES.map((n) => (n.id === "build" ? { ...n, script: "cast flow note hi $run_ref" } : n)) }));
  const { run } = await start(w, "task");
  const handed = async () => ((await w.t.mutation(api.workflow_runs.getForDaemon, { api_token: w.tokenOf(w.ann), run_id: run })) as any).workflow;
  const device = await w.run((db) => db.query("devices").first()) as any;
  // No machine is known yet, so it is served as written.
  expect((await handed()).source).toBe(source);
  // Its command waits for a machine from before changes.
  await w.run((db) => db.patch(device._id, { cli_version: "1.0.0" }));
  await w.run((db) => db.insert("daemon_commands", { user_id: w.ann, command: "run_workflow", args: JSON.stringify({ workflow_run_id: run }), target_device_id: "mac", created_at: Date.now() }));
  const old = await handed();
  expect(old.source).toBe(source.replace("change,branch", "task,branch").replace("cast flow note hi $run_ref", "cast task comment $task_id hi $task_id"));
  expect(old.nodes.find((n: any) => n.id === "build").script).toBe("cast task comment $task_id hi $task_id");
  // The row everyone reads is as written.
  expect((await w.row(w.flow)).source).toBe(source);
  await w.run((db) => db.patch(device._id, { cli_version: "9999.0.0" }));
  expect((await handed()).source).toBe(source);
});

test("a deploy is credited to the session whose change its run carries, and with no change to the one that started it", async () => {
  const w = await world();
  const { _id, _creationTime, ...like } = await w.row(w.session);
  const subject = await w.run((db) => db.insert("conversations", { ...like, session_id: "subject" }));
  const credited = async (more: Record<string, unknown>) => {
    const run = await w.flowRun(w.ann, { spawner_conversation_id: w.session, subject_conversation_id: subject, ...more });
    return w.t.run(async (ctx) => runShipperConversation(ctx, (await ctx.db.get(run as any)) as any));
  };
  const change_id = (await w.change()).change_id;
  expect([await credited({}), await credited({ change_id })]).toEqual([w.session, subject] as any);
});

describe("a run with a change that codecast finds the machine for", () => {
  const box = (device_id: string, cli_version: string) => ({
    device_id, label: device_id, platform: "linux", is_remote: true, last_seen: Date.now(), cli_version,
    git_plane: [{ root: `/src/${device_id}`, origin: `https://github.com/${REPO}`, origin_ok: true }],
  });
  /** A change's run placed by codecast among machines, some with a cast that does not know changes. */
  async function placed(boxes: Array<[string, string]>) {
    const w = await world({ minting: true });
    for (const [id, version] of boxes) await w.run((db) => db.insert("devices", { user_id: w.ann, ...box(id, version) } as any));
    const made = await w.change();
    const go = () => w.create({ change_id: made.short_id, branch: BRANCH, repository: REPO, detach: true, run_on_device: "mac", place_device: "any", place_origin: `https://github.com/${REPO}`, placed_change: { branch: BRANCH, worktree: "change-one" } });
    const fails = (run: any, runner_device: string) => w.report(run, { current_node_id: "start", node_id: "start", node_status: "failed", run_status: "failed", fail_reason: "disk 97% full", runner_device });
    return { ...w, made, go, fails };
  }

  test("goes to one whose cast knows changes, and starts nowhere when none does", async () => {
    const w = await placed([["old", "1.1.856"], ["new", CHANGE_MIN_CLI]]);
    expect(await w.row((await w.go()).run_id)).toMatchObject({ runner_device: "new", change_id: w.made.change_id });
    const none = await placed([["old", "1.1.856"]]);
    expect(await refused(none.go())).toContain("no machine can take the change right now");
  });

  test("moves only to another that knows them, and fails when none is left", async () => {
    const w = await placed([["old", "1.1.856"], ["one", CHANGE_MIN_CLI], ["two", CHANGE_MIN_CLI]]);
    const { run_id } = await w.go();
    const first = (await w.row(run_id)).runner_device;
    const next = first === "one" ? "two" : "one";
    await w.fails(run_id, first);
    expect(await w.row(run_id)).toMatchObject({ status: "pending", runner_device: next, change_id: w.made.change_id });
    await w.fails(run_id, next);
    expect(await w.row(run_id)).toMatchObject({ status: "failed", fail_reason: "disk 97% full" });
  });

  test("moves nowhere once its change was dropped", async () => {
    const w = await placed([["one", CHANGE_MIN_CLI], ["two", CHANGE_MIN_CLI]]);
    const { run_id } = await w.go();
    const first = (await w.row(run_id)).runner_device;
    await w.run((db) => db.patch(w.made.change_id, { closed_at: Date.now() }));
    expect(await w.fails(run_id, first)).toMatchObject({ ended: { status: "failed", reason: `${w.made.short_id} was dropped` } });
    expect(await w.row(run_id)).toMatchObject({ status: "failed", runner_device: first });
  });
});
