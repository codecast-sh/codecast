// The ct-110420 repair: an open problem found to need no change that still names a run that is over lets go of it
// and is grounded again; a run that can still act keeps its problem. Under convex-test.
import { describe, expect, jest, test } from "bun:test";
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
    // A second parked problem, last in the index, so only a later page reaches it.
    const late = await t.run(async (ctx) => {
      const p = (await ctx.db.get(ids.parked)) as any;
      const id = await ctx.db.insert("tasks", { ...p, _id: undefined, _creationTime: undefined, short_id: "ct-late", workflow_run_id: undefined } as any);
      const runId = await ctx.db.insert("workflow_runs", { user_id: p.user_id, workspace: p.workspace, task_id: id, workflow_name: "line", status: "completed", node_statuses: parked, created_at: T0, updated_at: T0 } as any);
      await ctx.db.patch(id, { workflow_run_id: runId } as any);
      return id;
    });
    jest.useFakeTimers();
    try {
      expect((await t.mutation(internal.runHoldRepair.run, { dryRun: false, numItems: 1, auto: true })).done).toBe(false);
      await t.finishAllScheduledFunctions(() => jest.runAllTimers());
    } finally {
      jest.useRealTimers();
    }
    expect((await read(ids.parked)).workflow_run_id).toBeUndefined();
    expect((await read(late)).workflow_run_id).toBeUndefined();
    expect((await read(ids.live)).workflow_run_id).toBeTruthy();
  });
});

// One team's parks that serve no goal: admission passes them by now, so a park no longer needs to hold its run.
describe("runHoldRepair.goalNone", () => {
  async function teamSetup() {
    const t = convexTest(schema, {
      "./_generated/server.ts": () => import("./_generated/server"),
      "./syncOutbox.ts": () => import("./syncOutbox"),
      "./runHoldRepair.ts": () => import("./runHoldRepair"),
    });
    const ids = await t.run(async (ctx) => {
      const owner = await ctx.db.insert("users", { name: "Founder" } as any);
      const team = await ctx.db.insert("teams", { name: "Union", created_at: T0 } as any);
      const other = await ctx.db.insert("teams", { name: "Other", created_at: T0 } as any);
      const trial = await ctx.db.insert("projects", { title: "Trial", user_id: owner, workspace: `team:${team}`, team_id: team, status: "active", line_trial: { since: T0, by: owner }, created_at: T0, updated_at: T0 } as any);
      const problem = async (short_id: string, fields: Record<string, any>, run?: Record<string, any>) => {
        const teamId = fields.team_id ?? team;
        const id = await ctx.db.insert("tasks", {
          user_id: owner, workspace: `team:${teamId}`, team_id: teamId, short_id, title: short_id, status: "open", task_type: "task", priority: "medium", source: "signal",
          readiness: "ready", readiness_note: "test-only fix, no goal is threatened", goal_ref: "none", category: "code", risk: "low",
          cause: { signal_count: 4, grounded_count: 1, fingerprints: ["f"] }, created_at: T0, updated_at: T0, ...fields,
        } as any);
        if (run) {
          const runId = await ctx.db.insert("workflow_runs", { user_id: owner, workspace: `team:${teamId}`, task_id: id, workflow_name: "line", node_statuses: parked, created_at: T0, updated_at: T0, ...run } as any);
          await ctx.db.patch(id, { workflow_run_id: runId } as any);
        }
        return id;
      };
      return {
        team,
        none: await problem("ct-none", {}, { status: "completed" }),
        blank: await problem("ct-blank", { goal_ref: " " }, { status: "completed" }),
        goal: await problem("ct-goal", { goal_ref: "pr-1" }, { status: "completed" }),
        live: await problem("ct-none-live", {}, { status: "running" }),
        trial: await problem("ct-none-trial", { project_id: trial }, { status: "completed" }),
        other: await problem("ct-none-other", { team_id: other }, { status: "completed" }),
        unrun: await problem("ct-none-unrun", {}),
      };
    });
    const read = (id: any) => t.run(async (ctx) => (await ctx.db.get(id)) as any);
    return { t, ids, read };
  }

  test("a dry run names the team's goal-none parks whose run is over, and writes nothing", async () => {
    const { t, ids, read } = await teamSetup();
    const dry = await t.mutation(internal.runHoldRepair.goalNone, { teamId: ids.team });
    expect(dry).toMatchObject({ dryRun: true, done: true });
    expect([...dry.released].sort()).toEqual(["ct-blank", "ct-none"]);
    expect([...dry.kept].sort()).toEqual(["ct-none-live", "ct-none-trial"]);
    expect(await read(ids.none)).toMatchObject({ readiness: "ready", goal_ref: "none", workflow_run_id: expect.anything() });
  });

  test("releases them and drops their ground fields, so ground reads each against today's goals; a problem with a goal and another team's are left alone", async () => {
    const { t, ids, read } = await teamSetup();
    expect([...(await t.mutation(internal.runHoldRepair.goalNone, { teamId: ids.team, dryRun: false })).released].sort()).toEqual(["ct-blank", "ct-none"]);
    for (const id of [ids.none, ids.blank]) {
      const after = await read(id);
      for (const field of ["workflow_run_id", "readiness", "readiness_note", "goal_ref", "category", "risk"]) expect(after[field]).toBeUndefined();
      expect(isUngroundedCause(after)).toBe(true);
    }
    for (const id of [ids.goal, ids.live, ids.trial, ids.other]) expect((await read(id)).workflow_run_id).toBeTruthy();
    expect(await read(ids.other)).toMatchObject({ readiness: "ready", goal_ref: "none" });
    expect(await t.mutation(internal.runHoldRepair.goalNone, { teamId: ids.team, dryRun: false })).toMatchObject({ released: [] });
  });

  test("pages with auto and keeps to its team", async () => {
    const { t, ids, read } = await teamSetup();
    jest.useFakeTimers();
    try {
      expect((await t.mutation(internal.runHoldRepair.goalNone, { teamId: ids.team, dryRun: false, numItems: 1, auto: true })).done).toBe(false);
      // Each page schedules the next: the chain reaches the blank one on the second page.
      await t.finishAllScheduledFunctions(() => jest.runAllTimers());
    } finally {
      jest.useRealTimers();
    }
    expect((await read(ids.none)).workflow_run_id).toBeUndefined();
    expect((await read(ids.blank)).workflow_run_id).toBeUndefined();
    expect((await read(ids.other)).workflow_run_id).toBeTruthy();
  });
});
