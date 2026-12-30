import { expect, test } from "bun:test";
import { BRANCH, SHA, world } from "./changeAuthority.testkit";
import { REPO } from "./codeChanges.testkit";
import { runBehindPull } from "./lib/changeGate";

test("a foreign report cannot hide the current run of a pull request", async () => {
  const w = await world();
  await w.gate();
  await w.pull(7, { head_ref: BRANCH, head_sha: SHA("a") });
  const change = await w.change(1, { pr_number: 7 });
  const pr = { repository: REPO, number: 7, head_sha: SHA("a"), first_head_sha: SHA("a"), at: 2 };
  const current = await w.runOn(2, { change_id: change, pr });
  await w.flowRun(w.eve, { pr, workspace: "team:" + w.other, team_id: w.other });
  expect(await w.on(async (ctx) => (await runBehindPull(ctx, pr))?._id)).toBe(current);
});
