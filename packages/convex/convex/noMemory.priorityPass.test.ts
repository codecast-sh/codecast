import { afterEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import type { PassPriority, PassSession } from "./lib/priorityPass";
import { H, pass, world } from "./priorityPassRun.testkit";

setDefaultTimeout(60_000);
afterEach(() => setSystemTime());

// Agents read what the daily priorities pass writes (priorities, their
// summaries), so it must not read a session started without memory: not its typed
// lines, not its pins and idle summary, and not as one of a priority's sessions.
test("the pass leaves a session without memory out of its input", async () => {
  const w = await world();
  await w.send(w.ana, w.teamConv, w.now - H, "get grader faults under ten percent");
  await w.pin(w.ana, w.teamConv, w.now - H, "Grader faults at 12%");
  await w.t.run(async (ctx) => {
    const priority = await ctx.db.insert("priorities", { user_id: w.ana, workspace: w.team, short_id: "pri-71", title: "Trusted evals", summary: "", status: "active", ai_rank: 1, first_seen_at: 1, last_active_at: w.now, pass_at: 1, created_at: 1, updated_at: 1 } as any);
    await ctx.db.patch(w.teamConv, { priority_id: priority });
  });
  const before = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team });
  expect(before.input.sessions.map((s: PassSession) => s.id)).toEqual(["jx7team"]);
  expect(before.input.priorities.flatMap((p: PassPriority) => p.sessions.map((x) => x.id))).toEqual(["jx7team"]);
  await w.t.run((ctx) => ctx.db.patch(w.teamConv, { no_memory: true }));
  const after = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team });
  expect(after.input.sessions).toEqual([]);
  expect(JSON.stringify(after.input)).not.toContain("get grader faults");
  expect(after.input.priorities.flatMap((p: PassPriority) => p.sessions)).toEqual([]);
});
