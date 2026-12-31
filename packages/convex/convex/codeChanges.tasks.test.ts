// When a task closes by its changes: as a run of one ends, as its code lands, as one is dropped, and by the daily pass
// (docs/architecture/changes.md CH8).
import { describe, expect, test } from "bun:test";
import { HANDED_EXIT } from "@codecast/shared/contracts/mergeOff";
import { convexTest } from "convex-test";
import { api, internal } from "./_generated/api";
import { at, BRANCH, SHA, world as authorityWorld } from "./changeAuthority.testkit";
import { REPO } from "./codeChanges.testkit";
import { recordPushLanded } from "./lib/codeChangeLanded";
import { settleRunWork } from "./lib/runTaskEnd";
import { fileVerdict } from "./lib/runVerdict";
import { recordLanded } from "./lib/taskLanded";
import schema from "./schema";
import { moveTaskStatus } from "./tasks";
import { allModules } from "./testModules.testkit";

type W = Awaited<ReturnType<typeof world>>;

async function world() {
  const w = await authorityWorld();
  const settled = async () => { for (let i = 0; i < 2; i++) { await new Promise((r) => setTimeout(r, 10)); await w.t.finishInProgressScheduledFunctions(); } };
  const task = () => w.get(w.taskId);
  /** A person moves the task. */
  const move = (status: string, now: number) => w.on(async (ctx) => { await moveTaskStatus(ctx, await ctx.db.get(w.taskId), status as any, { actorUserId: w.ann as any, actorType: "user", now }); });
  const land = (sha: string, branch: string, now: number) => w.on((ctx) => recordPushLanded(ctx, { repository: REPO, team_id: w.team as any, into: "main", before: SHA("0"), at: now, commits: [{ sha, message: "Fix it", branch }] })).then(settled);
  const end = (run: any, status: "completed" | "failed", now: number, more: Record<string, unknown> = {}) => w.on(async (ctx) => { await ctx.db.patch(run, { status, ...more }); await settleRunWork(ctx, await ctx.db.get(run), status, status === "failed" ? "CI red" : undefined, now); }).then(settled);
  const repair = () => w.t.mutation(internal.codeChangesSweep.repair, {}).then(settled);
  await w.run((db) => db.patch(w.taskId, { status: "in_progress" }));
  return { ...w, settled, task, move, land, end, repair };
}

/** A run of chg-1 whose reviewer says ship, and which ends without landing. */
async function reviewed(w: W, how: "failed" | "handed", said = "ship") {
  const now = Date.now(), change = await w.change(1);
  const run = await w.runOn(0, { change_id: change, created_at: now - 1000, current_node_id: "review", node_statuses: [{ node_id: "review", status: "running", started_at: now }] });
  await w.run((db) => db.patch(w.taskId, { workflow_run_id: run }));
  await w.on(async (ctx) => { await fileVerdict(ctx, w.ann as any, await ctx.db.get(run), { verdict: said, head_sha: SHA("c"), note: "Read it", session: String(w.sessionId) }); await ctx.db.patch(run, { review_verdict: { node_id: "review", verdict: said, head_sha: SHA("c"), at: now, attempt: now - 1000 } }); });
  await w.end(run, how === "failed" ? "failed" : "completed", now + 5, how === "failed" ? {} : { current_node_id: HANDED_EXIT });
  return { now, change, run };
}

describe("a change its own run reviewed, landed by hand once the run had ended", () => {
  test.each(["failed", "handed"] as const)("the run %s: the task is done once it lands", async (how) => {
    const w = await world();
    const { now } = await reviewed(w, how);
    expect((await w.task()).status).not.toBe("done");
    await w.land(SHA("e"), BRANCH, now + 100);
    const task = await w.task();
    expect([task.status, task.execution_status]).toEqual(["done", undefined]);
  });

  test("a push that stamped the task before its change closes it all the same", async () => {
    const w = await world();
    const { now } = await reviewed(w, "failed");
    await w.on((ctx) => recordLanded(ctx, [w.taskId as any], { sha: SHA("e"), at: now + 100, repository: REPO, branch: "main" }, { branch: BRANCH, message: "Fix it", repository: REPO }));
    expect((await w.task()).landed.sha).toBe(SHA("e"));
    await w.land(SHA("e"), BRANCH, now + 100);
    expect((await w.task()).status).toBe("done");
  });

  test.each(["changes", "rejected"])("one whose review said %s goes to a person", async (said) => {
    const w = await world();
    const { now } = await reviewed(w, "failed", said);
    await w.land(SHA("e"), BRANCH, now + 100);
    expect((await w.task()).status).toBe("in_review");
  });

  test("one that landed before a person opened the task again leaves it open", async () => {
    const w = await world();
    const { now } = await reviewed(w, "failed");
    await w.land(SHA("e"), BRANCH, now + 100);
    await w.move("in_progress", now + 200);
    await w.repair();
    expect((await w.task()).status).toBe("in_progress");
  });
});

/** chg-1 shipped by a run that landed and ended while chg-2's went on. */
async function firstOfTwo(w: W) {
  const now = Date.now();
  const a = await w.change(1, { branch: "a" }), b = await w.change(1, { branch: "b" });
  const first = await w.runOn(2, { change_id: a, branch: "a", merge: { sha: SHA("a"), branch: "a", into: "main", at: now }, review_verdict: { node_id: "review", verdict: "ship", head_sha: SHA("a"), at: now, attempt: at(2) } });
  const second = await w.runOn(3, { change_id: b, branch: "b" });
  await w.land(SHA("a"), "a", now);
  await w.end(first, "completed", now + 5);
  return { now, a, b, first, second };
}

test("one of a task's two changes landed: the task waits for the other, which its run's stop does not end and its Drop does", async () => {
  const w = await world();
  const { now, second } = await firstOfTwo(w);
  expect(await w.task()).toMatchObject({ status: "in_progress" });
  await w.end(second, "failed", now + 9000);
  expect(await w.task()).toMatchObject({ status: "in_progress", execution_status: "blocked" });
  await w.drop("chg-2"); await w.settled();
  const task = await w.task();
  expect([task.status, task.execution_status]).toEqual(["done", undefined]);
});

test("a last change whose end nobody heard is found by the daily pass, and a person who opens the task again has the last word", async () => {
  const w = await world();
  const { now, b, second } = await firstOfTwo(w);
  await w.run(async (db) => { await db.patch(second, { status: "failed" }); await db.patch(b, { closed_at: now + 7 }); });
  await w.repair();
  expect((await w.task()).status).toBe("done");
  await w.move("open", Date.now() + 1000);
  await w.repair();
  expect((await w.task()).status).toBe("open");
});

test("a landing nobody reviewed goes to a person once, and closes when the task itself is approved", async () => {
  const w = await world();
  await w.change(1);
  await w.land(SHA("e"), BRANCH, Date.now());
  expect((await w.task()).status).toBe("in_review");
  await w.move("in_progress", Date.now() + 1000);
  await w.repair();
  expect((await w.task()).status).toBe("in_progress");
  await w.run((db) => db.patch(w.taskId, { review_verdict: { verdict: "approve", at: Date.now() } }));
  await w.repair();
  expect((await w.task()).status).toBe("done");
});

test("a landing nobody reviewed still goes to a person after a run of another change took the task out of review", async () => {
  const w = await world();
  await w.change(1, { branch: "a" });
  await w.land(SHA("a"), "a", Date.now());
  expect((await w.task()).status).toBe("in_review");
  // A run on the task's second change puts it back to work, as every start does, and that change is then dropped.
  const b = await w.change(2, { branch: "b" });
  const run = await w.runOn(3, { change_id: b, branch: "b" });
  await w.on(async (ctx) => { await moveTaskStatus(ctx, await ctx.db.get(w.taskId), "in_progress", { actorUserId: w.ann as any, now: Date.now() + 1000 }); });
  await w.end(run, "failed", Date.now() + 1001);
  await w.drop("chg-2"); await w.settled();
  expect((await w.task()).status).toBe("in_review");
});

test("a run whose change left the task lets the task close when it ends", async () => {
  const w = await world();
  const { now, second } = await firstOfTwo(w);
  await w.t.mutation(api.codeChanges.linkFromCli, { api_token: w.tokenOf(w.ann), change: "chg-2", task: null });
  await w.settled();
  // The run was started for the task and still goes on.
  expect((await w.task()).status).toBe("in_progress");
  await w.end(second, "failed", now + 9000);
  expect((await w.task()).status).toBe("done");
});

test.each(["failed", "paused"] as const)("a pull request merged by hand while its run was %s closes the task, in a flow with no deploy, whichever is heard first", async (how) => {
  for (const landedFirst of [true, false]) {
    const w = await world();
    const now = Date.now(), change = await w.change(1, { pr_number: 7 });
    const pr = await w.pull(7, { head_ref: BRANCH, state: "merged", merged_at: now, merge_commit_sha: SHA("e") });
    const run = await w.runOn(1, {
      change_id: change, status: how, updated_at: now, current_node_id: "review", ...(how === "failed" ? { fail_reason: "Stopped: the tests fail" } : {}),
      pr: { repository: REPO, number: 7, first_head_sha: SHA("c"), head_sha: SHA("c"), at: now }, review_verdict: { node_id: "review", verdict: "ship", head_sha: SHA("c"), at: now, attempt: at(1) },
    });
    if (how === "paused") await w.run(async (db) => {
      const card = await db.insert("session_decisions", { user_id: w.ann, conversation_id: w.sessionId, change_id: change, workflow_run_id: run, short_id: "sd-1", question: "Ship it?", options: [{ label: "Ship" }], status: "pending", blocking: true, created_at: now } as any);
      await db.patch(run, { gate_decision_id: card, gate_node_id: "review" });
    });
    const heard = () => w.t.mutation(internal.deployCarries.recordOutsideMergeOnPr, { pr, by: "ann" }), land = () => w.land(SHA("e"), BRANCH, now);
    for (const step of landedFirst ? [land, heard] : [heard, land]) await step();
    await w.settled();
    expect(await w.get(run)).toMatchObject({ status: "failed", merge: { outside: true } });
    expect([landedFirst, (await w.task()).status]).toEqual([landedFirst, "done"]);
  }
});

test("the daily pass reads within one transaction's limits however much the runs hold", async () => {
  const t = convexTest({ schema, modules: allModules, transactionLimits: true } as any);
  const put = <T>(fn: (db: any) => Promise<T>) => t.run((ctx) => fn(ctx.db)) as Promise<T>;
  const user = await put((db) => db.insert("users", { name: "Ann" })) as any;
  const now = Date.now(), key = `user:${user}`;
  for (let i = 0; i < 40; i += 4) await put(async (db) => {
    for (let j = i; j < i + 4; j++) {
      const change_id = await db.insert("code_changes", { short_id: `chg-${j}`, user_id: user, workspace: key, title: "x", title_source: "branch", source: "branch", repository: REPO, branch: `b${j}`, started_at: now, created_at: now, updated_at: now, closed_at: now });
      for (let k = 0; k < 12; k++) await db.insert("workflow_runs", { user_id: user, workspace: key, workflow_name: "Change", status: "failed", change_id, node_statuses: [{ node_id: "build", status: "completed", result_preview: "x".repeat(60_000) }], created_at: now, updated_at: now });
    }
  });
  const pass = await t.mutation(internal.codeChangesSweep.repair, {});
  expect(pass.done).toBe(false);
}, 60_000);

test("a landing is looked for no further than the run that made it", async () => {
  const w = await world();
  const change = await w.change(1);
  await w.runOn(1, { change_id: change, status: "completed", merge: { sha: SHA("a"), branch: BRANCH, into: "main", at: Date.now() } });
  for (let i = 0; i < 3; i++) await w.runOn(2 + i, { change_id: change, status: "failed" });
  await w.repair();
  expect(await w.get(change)).toMatchObject({ landed_sha: SHA("a") });
});
