import { expect, test } from "bun:test";
import { DEVICE_BOUND_TOKEN_PREFIX, presentToken } from "@platform/auth/tokenFormat";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { ORIGIN, PATH, setup } from "./recordsMachines.testkit";

async function boundTokens(t: any, user: any) {
  const secrets = { rec: DEVICE_BOUND_TOKEN_PREFIX + "records-claimant", lap: DEVICE_BOUND_TOKEN_PREFIX + "open-claimant" };
  await t.run(async (ctx: any) => {
    for (const device of ["rec", "lap"] as const) {
      await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(secrets[device]), name: "test", device_id: device, created_at: Date.now(), last_used_at: Date.now() });
    }
  });
  return { rec: presentToken(secrets.rec, "rec"), lap: presentToken(secrets.lap, "lap") };
}

async function unassigned(t: any, user: any, fields: Record<string, unknown> = {}) {
  return t.run((ctx: any) => ctx.db.insert("agent_tasks", { user_id: user, title: "a check", prompt: "look", schedule_type: "once", mode: "apply", status: "scheduled", retry_count: 0, run_count: 0, created_at: 1, run_at: 1, ...fields }));
}

test("the same unassigned spawn refuses a records claimant and remains claimable by an open machine", async () => {
  const { t, user } = await setup();
  const tokens = await boundTokens(t, user);
  const task = await unassigned(t, user);
  const due = (token: string) => t.query(api.agentTasks.getDueTasks, { api_token: token });
  const claim = (token: string) => t.mutation(api.agentTasks.claimTask, { api_token: token, task_id: task, daemon_id: "test-daemon" });
  expect((await due(tokens.rec)).map((r: any) => r._id)).not.toContain(task);
  expect(await claim(tokens.rec)).toBeNull();
  expect(await t.run((ctx) => ctx.db.get(task))).toMatchObject({ status: "scheduled", run_count: 0 });
  expect((await t.run((ctx) => ctx.db.get(task)))?.last_run_summary).toBeUndefined();
  expect((await due(tokens.lap)).map((r: any) => r._id)).toContain(task);
  expect(await claim(tokens.lap)).toMatchObject({ status: "running" });
});

for (const kind of ["inline", "resident"] as const) {
  test(`an unassigned ${kind} trigger preserves its existing-session exception on a records claimant`, async () => {
    const { t, user, livingOn } = await setup();
    const tokens = await boundTokens(t, user);
    const session = await livingOn(kind === "resident" ? "rec" : "lap");
    const task = await unassigned(t, user, kind === "resident" ? { created_by_conversation_id: session } : { originating_conversation_id: session });
    expect((await t.query(api.agentTasks.getDueTasks, { api_token: tokens.rec })).map((r: any) => r._id)).toContain(task);
    expect(await t.mutation(api.agentTasks.claimTask, { api_token: tokens.rec, task_id: task, daemon_id: "test-daemon" })).toMatchObject({ status: "running" });
  });
}

for (const hasSpawner of [false, true]) {
  test(`old foreground registration uses its token's machine before an open spawner: ${hasSpawner}`, async () => {
    const { t, user, livingOn } = await setup();
    const tokens = await boundTokens(t, user);
    const session = hasSpawner ? await livingOn("lap") : undefined;
    const args = { workflow_name: "a-flow", project_path: PATH, ...(session ? { spawner_session: String(session) } : {}) };
    // An old client sends neither detach nor run_on_device.
    await expect(t.mutation(api.workflow_runs.createFromCli, { api_token: tokens.rec, ...args })).rejects.toThrow(/reserved for its records/);
    expect(await t.run((ctx) => ctx.db.query("workflow_runs").collect())).toEqual([]);
    const open = await t.mutation(api.workflow_runs.createFromCli, { api_token: tokens.lap, ...args });
    expect(open.run_id).toBeTruthy();
    expect(await t.run((ctx) => ctx.db.query("workflow_runs").collect())).toHaveLength(1);
  });
}

test("a records-bound starter may explicitly place a detached run on an open remote machine", async () => {
  const { t, user } = await setup();
  const tokens = await boundTokens(t, user);
  const run = await t.mutation(api.workflow_runs.createFromCli, { api_token: tokens.rec, workflow_name: "a-flow", project_path: PATH, detach: true, place_device: "lap", place_origin: ORIGIN });
  expect(run).toMatchObject({ runner_device: "lap" });
});

test("a foreground machine argument cannot override the token's actual reserved machine", async () => {
  const { t, user } = await setup();
  const tokens = await boundTokens(t, user);
  await expect(t.mutation(api.workflow_runs.createFromCli, { api_token: tokens.rec, workflow_name: "a-flow", project_path: PATH, run_on_device: "lap" })).rejects.toThrow(/reserved for its records/);
  expect(await t.run((ctx) => ctx.db.query("workflow_runs").collect())).toEqual([]);
});
