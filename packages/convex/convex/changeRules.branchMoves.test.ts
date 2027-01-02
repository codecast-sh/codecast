// Rule 4 of code changes says a change's branch never moves (docs/architecture/changes.md). This holds its one exception:
// a run still at its start, on a machine that must keep a worktree holding the branch. The other rules are in changeRules.test.ts.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { BRANCH, setUp } from "./changeRules.testkit";

describe("a change's branch moves only for its run at its start", () => {
  test("rule 4's exception: the current run, still at its start, moves its change to a free branch, and lands only from there", async () => {
    const w = await setUp();
    const { run_id: run, change } = await w.cast();
    const move = (branch: string, more: Record<string, unknown> = {}) => w.t.mutation(api.workflow_runs.moveBranch, { api_token: w.tokenOf(w.ann), run_id: run, branch, ...more } as any);
    const branches = async () => [(await w.get(change.change_id)).branch, (await w.get(run)).branch];
    const other = await w.cast({ branch: "codecast/two", task_id: await w.ref(await w.task(w.ann)) });
    expect((await move("codecast/two")).error).toContain(`taken by ${other.change.short_id}`);
    expect((await move("main")).error).toBe("main cannot be a change's branch");
    expect(await move("codecast/one-2", { api_token: w.tokenOf(w.bob) })).toEqual({ error: "Not found" });
    expect(await branches()).toEqual([BRANCH, BRANCH]);
    await w.run((db) => db.patch(run, { placed_change: { branch: BRANCH, tip: "a" } }));
    expect(await move("codecast/one-2")).toEqual({ ok: true });
    // Said again it changes nothing, as a start does that lost the first answer.
    expect(await move("codecast/one-2")).toEqual({ ok: true });
    expect([await branches(), (await w.get(run)).placed_change]).toEqual([["codecast/one-2", "codecast/one-2"], { branch: "codecast/one-2", tip: "a" }]);
    await w.report(run, { branch: "codecast/one-2" });
    expect(await w.closed(run)).toBeNull();
    // Past its start the branch is written for good: a station has worked on it.
    expect((await move("codecast/one-3")).error).toBe("the run is past its start");
    // A run on the old name is not the change's.
    expect((await w.report(run, { branch: BRANCH })).ended.reason).toContain("is on codecast/one-2");
  });

  test("rule 4's exception: a change with a pull request keeps its branch, and a run that is over moves nothing", async () => {
    const w = await setUp();
    const { run_id: run, change } = await w.cast();
    const move = () => w.t.mutation(api.workflow_runs.moveBranch, { api_token: w.tokenOf(w.ann), run_id: run, branch: "codecast/one-2" });
    await w.run((db) => db.patch(change.change_id, { pr_number: 8 }));
    expect(await move()).toEqual({ error: `chg-1 has a pull request on ${BRANCH}` });
    await w.run((db) => db.patch(change.change_id, { pr_number: undefined, closed_at: 1 }));
    expect(await move()).toEqual({ error: "chg-1 was dropped" });
    expect((await w.get(change.change_id)).branch).toBe(BRANCH);
  });
});
