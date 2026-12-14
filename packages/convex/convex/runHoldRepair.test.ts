// The ct-110420 repair: an open problem found to need no change that still names a run that is over lets go of it
// and is grounded again; a run that can still act keeps its problem. Under convex-test.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { isUngroundedCause } from "./lineGround";

const internal = anyApi as any;
const T0 = 1_790_000_000_000;

const node = (node_id: string, i: number) => ({ node_id, status: "completed", outcome: "success", started_at: T0 + i, completed_at: T0 + i + 1 });
const parked = ["start", "ground", "park", "exit"].map(node);

async function setup() {
  const t = convexTest(schema, {
    "./_generated/server.ts": () => import("./_generated/server"),
    "./syncOutbox.ts": () => import("./syncOutbox"),
    "./runHoldRepair.ts": () => import("./runHoldRepair"),
  });
  const ids = await t.run(async (ctx) => {
    const owner = await ctx.db.insert("users", { name: "Founder" } as any);
    const workspace = `user:${owner}`;
    const trial = await ctx.db.insert("projects", { title: "Trial", user_id: owner, workspace, status: "active", line_trial: { since: T0, by: owner }, created_at: T0, updated_at: T0 } as any);
    const problem = async (short_id: string, fields: Record<string, any>, run?: Record<string, any>) => {
      const id = await ctx.db.insert("tasks", {
        user_id: owner, workspace, short_id, title: short_id, status: "open", task_type: "task", priority: "medium", source: "signal",
        readiness: "not_actionable", readiness_note: "Nothing to change", goal_ref: "pr-1", category: "code", risk: "low",
        cause: { signal_count: 23, grounded_count: 1, fingerprints: ["f"] }, created_at: T0, updated_at: T0, ...fields,
      } as any);
      if (run) {
        const runId = await ctx.db.insert("workflow_runs", { user_id: owner, workspace, task_id: id, workflow_name: "line", node_statuses: parked, created_at: T0, updated_at: T0, ...run } as any);
        await ctx.db.patch(id, { workflow_run_id: runId } as any);
      }
      return id;
    };
    return {
      parked: await problem("ct-parked", {}, { status: "completed" }),
      live: await problem("ct-live", {}, { status: "running" }),
      failed: await problem("ct-failed", { execution_status: "blocked" }, { status: "failed" }),
      trial: await problem("ct-trial", { project_id: trial }, { status: "completed" }),
      ready: await problem("ct-ready", { readiness: "ready" }, { status: "completed" }),
      free: await problem("ct-free", {}),
    };
  });
  const read = (id: any) => t.run(async (ctx) => (await ctx.db.get(id)) as any);
  return { t, ids, read };
}

describe("runHoldRepair", () => {
  test("a dry run names what it would release and writes nothing", async () => {
    const { t, ids, read } = await setup();
    const dry = await t.mutation(internal.runHoldRepair.run, {});
    expect(dry).toMatchObject({ dryRun: true, released: ["ct-parked"], done: true });
    expect([...dry.kept].sort()).toEqual(["ct-failed", "ct-live", "ct-trial"]);
    expect(await read(ids.parked)).toMatchObject({ readiness: "not_actionable", workflow_run_id: expect.anything() });
  });

  test("releases the run that is over and drops the verdict, so ground reads the problem again; a second run finds nothing", async () => {
    const { t, ids, read } = await setup();
    const before = await read(ids.parked);
    expect(isUngroundedCause(before)).toBe(false);
    expect(await t.mutation(internal.runHoldRepair.run, { dryRun: false })).toMatchObject({ released: ["ct-parked"] });
    const after = await read(ids.parked);
    for (const field of ["workflow_run_id", "readiness", "readiness_note", "goal_ref", "category", "risk", "execution_status"]) expect(after[field]).toBeUndefined();
    expect(after.cause).toEqual(before.cause);
    expect(isUngroundedCause(after)).toBe(true);
    // A live run, a failed run waiting on its requeue or resume, a trial's run and a ready problem keep theirs.
    for (const id of [ids.live, ids.failed, ids.trial, ids.ready]) expect((await read(id)).workflow_run_id).toBeTruthy();
    expect(await read(ids.failed)).toMatchObject({ execution_status: "blocked", readiness: "not_actionable" });
    expect(await t.mutation(internal.runHoldRepair.run, { dryRun: false })).toMatchObject({ released: [] });
  });

  test("pages through the index with auto", async () => {
    const { t, ids, read } = await setup();
    const first = await t.mutation(internal.runHoldRepair.run, { dryRun: false, numItems: 1, auto: true });
    expect(first.done).toBe(false);
    await t.finishAllScheduledFunctions(() => {});
    expect((await read(ids.parked)).workflow_run_id).toBeUndefined();
    expect((await read(ids.live)).workflow_run_id).toBeTruthy();
  });
});
