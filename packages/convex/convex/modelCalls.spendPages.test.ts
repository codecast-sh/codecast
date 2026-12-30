// The spend backfill reads a project's tasks a page at a time: each costs two index reads (modelCalls callNodeSpend).
import { expect, test } from "bun:test";
import { internal } from "./_generated/api";
import { makeWorld } from "./codeChanges.testkit";

test("the calls of every task are counted once, over as many pages as the project needs", async () => {
  const w = await makeWorld();
  const project = await w.run((db) => db.insert("projects", { user_id: w.ann, team_id: w.team, workspace: w.teamKey, title: "P", status: "active", created_at: 1, updated_at: 1 }));
  await w.run(async (db) => {
    for (let i = 0; i < 201; i++) {
      const task = await db.insert("tasks", { user_id: w.ann, workspace: w.teamKey, title: "T", short_id: `ct-${i}`, task_type: "task", priority: "medium", source: "human", status: "open", project_id: project, created_at: 1, updated_at: 1 });
      if (i % 200 === 0) await db.insert("workflow_runs", { user_id: w.ann, workspace: w.teamKey, workflow_name: "x", status: "completed", task_id: task, node_statuses: [{ node_id: "call", status: "completed", completed_at: 50, cost_usd: 1 }], created_at: 1, updated_at: 1 });
    }
  });
  const first = await w.t.query(internal.modelCalls.callNodeSpend, { project: project as any, from: 0, to: 100 });
  expect([first.items.length, typeof first.next]).toEqual([1, "string"]);
  expect(await w.t.action(internal.modelCalls.backfillProjectSpend, { project: project as any, workspace: w.teamKey, from: 0, to: 100 })).toEqual({ judge: 0, call: 2 });
});
