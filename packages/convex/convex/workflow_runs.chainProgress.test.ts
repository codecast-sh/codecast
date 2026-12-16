// the-line.md L7: a chain step reports its output head through updateProgress
// as result_preview, and the run panel shows it on the node. A later report
// for the same node without a preview keeps the stored one.
import { afterEach, describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { reaskRunCore, resumeRunAt, updateProgress } from "./workflow_runs";
import { recordCiVerdictCore } from "./orgLineMerge";
import { hashToken } from "./apiTokens";

const OWNER = "users_owner";
const TOKEN = "chain-progress-token";
const RUN = "workflow_runs_1";

async function makeCtx() {
  const tables: Record<string, any[]> = {
    users: [{ _id: OWNER, name: "Owner" }],
    api_tokens: [{ _id: "token_1", user_id: OWNER, token_hash: await hashToken(TOKEN) }],
    workflow_runs: [{ _id: RUN, user_id: OWNER, workflow_name: "chain-implement", status: "running", node_statuses: [], created_at: 1, updated_at: 1 }],
    conversations: [],
  };
  const db = makeFakeDb(tables);
  const ctx = { db, scheduler: { runAfter: async () => null }, async runMutation() { return null; } } as any;
  return { ctx, tables };
}

const report = (ctx: any, extra: Record<string, any>) =>
  (updateProgress as any)._handler(ctx, { api_token: TOKEN, run_id: RUN, current_node_id: "step-1", node_id: "step-1", ...extra });

describe("workflow_runs.updateProgress result_preview (the-line.md L7)", () => {
  test("stores the step's output head on the node and keeps it on a later report", async () => {
    const { ctx, tables } = await makeCtx();
    await report(ctx, { node_status: "running" });
    await report(ctx, { node_status: "completed", outcome: "success", result_preview: "the plan" });
    const node = tables.workflow_runs[0].node_statuses.find((n: any) => n.node_id === "step-1");
    expect(node).toMatchObject({ status: "completed", outcome: "success", result_preview: "the plan" });

    await report(ctx, { node_status: "failed", run_status: "failed", fail_reason: "planner exited 2" });
    const run = tables.workflow_runs[0];
    expect(run.status).toBe("failed");
    expect(run.fail_reason).toBe("planner exited 2");
    expect(run.node_statuses[0].result_preview).toBe("the plan");
  });

  test("a progress line while the node runs keeps its entry time; a new visit restarts it and drops the last visit's line", async () => {
    const { ctx, tables } = await makeCtx();
    const node = () => tables.workflow_runs[0].node_statuses.find((n: any) => n.node_id === "step-1");
    const realNow = Date.now;
    try {
      Date.now = () => 1_000;
      await report(ctx, { node_status: "running", visits: 1 });
      Date.now = () => 61_000;
      await report(ctx, { node_status: "running", visits: 1, result_preview: "CI: 9 of 14 jobs" });
      expect(node()).toMatchObject({ started_at: 1_000, result_preview: "CI: 9 of 14 jobs" });
      Date.now = () => 120_000;
      await report(ctx, { node_status: "completed", outcome: "success", result_preview: "CI red on #12: 2 failures in web" });
      Date.now = () => 300_000;
      await report(ctx, { node_status: "running", visits: 2 });
      expect(node().started_at).toBe(300_000);
      expect(node().result_preview).toBeUndefined();
    } finally {
      Date.now = realNow;
    }
  });
});

// ct-111694: Union's Merge waits in line for the lease, its wait runs out (exit 10) and its free edge asks it again in
// place. Each ask restarted the station's clock, so the run read as a two-hour stall after Read while it moved up the
// line. A runner's free entry into the station the run never left keeps the clock; every other entry starts one.
describe("workflow_runs.updateProgress: a station asked again in place", () => {
  const WF = "workflows_1", HOUR = 3_600_000, DAY = 86_400_000;
  async function lineCtx() {
    const tables: Record<string, any[]> = {
      users: [{ _id: OWNER, name: "Owner" }],
      api_tokens: [{ _id: "token_1", user_id: OWNER, token_hash: await hashToken(TOKEN) }],
      workflows: [{ _id: WF, user_id: OWNER, name: "change", nodes: [
        { id: "build", type: "agent" }, { id: "eval", type: "command" }, { id: "ci", type: "command" }, { id: "land__read", type: "command" },
        { id: "land__merge", type: "command" }, { id: "present", type: "prompt" }, { id: "decide", type: "human" },
      ], edges: [] }],
      workflow_versions: [],
      workflow_runs: [{ _id: RUN, user_id: OWNER, workflow_id: WF, workflow_name: "change", status: "running", node_statuses: [], created_at: 1, updated_at: 1, runner_device: "dev_1" }],
      daemon_commands: [],
      session_decisions: [],
      conversations: [],
      tasks: [],
    };
    const db = makeFakeDb(tables);
    const ctx = { db, scheduler: { runAfter: async () => null }, async runMutation() { return null; } } as any;
    const at = async (when: number, node_id: string, extra: Record<string, any>) => {
      Date.now = () => when;
      return (updateProgress as any)._handler(ctx, { api_token: TOKEN, run_id: RUN, current_node_id: node_id, node_id, ...extra });
    };
    const node = (id: string) => tables.workflow_runs[0].node_statuses.find((n: any) => n.node_id === id);
    return { ctx, tables, at, node };
  }
  const realNow = Date.now;
  afterEach(() => { Date.now = realNow; });

  test("Merge asked again after its wait ran out keeps its first start and counts the asks", async () => {
    const { at, node } = await lineCtx();
    const READ = 12 * HOUR;
    await at(READ, "land__read", { node_status: "running", visits: 1 });
    await at(READ + 1_000, "land__read", { node_status: "completed", outcome: "success" });
    await at(READ + 2_000, "land__merge", { node_status: "running", visits: 1 });
    await at(READ + HOUR, "land__merge", { node_status: "failed", outcome: "failure", result_preview: "waiting for the lease on union-mobile: 31st in line (60m)" });
    await at(READ + HOUR + 1_000, "land__merge", { node_status: "running", visits: 1, free_visit: true });
    expect(node("land__merge")).toMatchObject({ status: "running", started_at: READ + 2_000, visits: 1, asks: 2, result_preview: "waiting for the lease on union-mobile: 31st in line (60m)" });
    expect(node("land__merge").completed_at).toBeUndefined();
    expect(node("land__merge").free_visit).toBeUndefined();
    await at(READ + 2 * HOUR, "land__merge", { node_status: "failed", outcome: "failure" });
    await at(READ + 2 * HOUR + 1_000, "land__merge", { node_status: "running", visits: 1, free_visit: true });
    await at(READ + 2 * HOUR + 5_000, "land__merge", { node_status: "running", visits: 1, result_preview: "15th in line" });
    expect(node("land__merge")).toMatchObject({ started_at: READ + 2_000, asks: 3, result_preview: "15th in line" });
    await at(READ + 3 * HOUR, "land__merge", { node_status: "completed", outcome: "success" });
    expect(node("land__merge")).toMatchObject({ status: "completed", started_at: READ + 2_000, completed_at: READ + 3 * HOUR, asks: 3 });
  });

  test("a station the run comes back to from another one starts a new clock, free entry or not", async () => {
    const { at, node } = await lineCtx();
    await at(1_000, "build", { node_status: "running", visits: 1 });
    await at(2_000, "build", { node_status: "completed", outcome: "success" });
    await at(3_000, "eval", { node_status: "running", visits: 1 });
    await at(4_000, "eval", { node_status: "failed", outcome: "failure" });
    // Eval found a clash: its free edge sends the run back to Build without spending a visit.
    await at(5_000, "build", { node_status: "running", visits: 1, free_visit: true });
    expect(node("build").started_at).toBe(5_000);
    expect(node("build").asks).toBeUndefined();
    // A self-loop that spends a visit (Merge's exit 11) is a new visit, with no flag.
    await at(6_000, "build", { node_status: "failed", outcome: "failure" });
    await at(7_000, "build", { node_status: "running", visits: 2 });
    expect(node("build")).toMatchObject({ started_at: 7_000, visits: 2 });
    expect(node("build").asks).toBeUndefined();
  });

  test("a failed run resumed at a station as a new attempt starts its clock again, and its CI verdict records", async () => {
    const { ctx, tables, at, node } = await lineCtx();
    await at(1_000, "build", { node_status: "running", visits: 1 });
    await at(2_000, "build", { node_status: "completed", outcome: "success" });
    await at(3_000, "ci", { node_status: "running", visits: 1 });
    await at(4_000, "ci", { node_status: "failed", outcome: "failure", run_status: "failed", fail_reason: "CI could not be read" });
    // A person resumes the failed run at CI the next day (resumeFailedRunCore): a new attempt.
    Date.now = () => DAY;
    await resumeRunAt(ctx, OWNER as any, tables.workflow_runs[0], "ci", DAY, { newAttempt: true });
    expect(tables.workflow_runs[0]).toMatchObject({ current_node_id: "ci", visits_reset_at: DAY });
    // The runner cleared its visits for the new attempt (runResume.ts resumePoint), so CI reports visit 1 again.
    await at(DAY + 5_000, "ci", { node_status: "running", visits: 1 });
    expect(node("ci").started_at).toBe(DAY + 5_000);
    expect(node("ci").asks).toBeUndefined();
    await recordCiVerdictCore(ctx, OWNER as any, { run_id: RUN, node_id: "ci", green: true, head_sha: "a".repeat(40) }, DAY + 6_000);
    // Even a free entry keeps no clock from before the attempt.
    await at(DAY + 7_000, "ci", { node_status: "failed", outcome: "failure" });
    tables.workflow_runs[0].visits_reset_at = DAY + 8_000;
    await at(DAY + 9_000, "ci", { node_status: "running", visits: 1, free_visit: true });
    expect(node("ci").started_at).toBe(DAY + 9_000);
  });

  test("a decision asked again at its asker (no new attempt) starts the asker's clock again", async () => {
    const { ctx, tables, at, node } = await lineCtx();
    await at(1_000, "present", { node_status: "running", visits: 1 });
    await at(2_000, "present", { node_status: "completed", outcome: "success" });
    await at(3_000, "decide", { node_status: "running", visits: 1 });
    Object.assign(tables.workflow_runs[0], { status: "paused", gate_node_id: "decide" });
    expect((await reaskRunCore(ctx, OWNER as any, RUN, { asker: "present" }, DAY)).resumed_at).toBe("present");
    expect(tables.workflow_runs[0].visits_reset_at).toBeUndefined();
    await at(DAY + 1_000, "present", { node_status: "running", visits: 1 });
    expect(node("present").started_at).toBe(DAY + 1_000);
    expect(node("present").asks).toBeUndefined();
  });

  test("a runner that sends no flag (1.1.438) sees main's behaviour: each ask in place starts a new clock", async () => {
    const { at, node } = await lineCtx();
    await at(1_000, "land__merge", { node_status: "running", visits: 1 });
    await at(HOUR, "land__merge", { node_status: "failed", outcome: "failure" });
    await at(HOUR + 1_000, "land__merge", { node_status: "running", visits: 1 });
    expect(node("land__merge").started_at).toBe(HOUR + 1_000);
    expect(node("land__merge").asks).toBeUndefined();
  });
});
