// The tally a task's status change writes onto its plan (tasks.recalcPlanProgress).
// A dropped step is no longer part of the plan: it counts on neither side, as
// the plan-wide recount (lib/planProgress recalcProgress) already did. pl-1143
// read "3/5 tasks done" with one step left because its dropped step stayed in.
import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { recalcPlanProgress } from "./tasks";

const mine = { user_id: "u1", workspace: "user:u1" };
const step = (id: string, status: string) => ({ _id: id, short_id: id, title: id, status, plan_id: "plan_1", ...mine });

describe("recalcPlanProgress", () => {
  test("a step dropped by this change leaves the total", async () => {
    const tables: Record<string, any[]> = {
      plans: [{ _id: "plan_1", short_id: "pl-1", status: "active", task_ids: ["t1", "t2", "t3"], ...mine }],
      tasks: [step("t1", "done"), step("t2", "open"), step("t3", "open")],
    };
    await recalcPlanProgress({ db: makeFakeDb(tables) }, "plan_1" as any, "t2" as any, "dropped");
    expect(tables.plans[0].progress).toEqual({ total: 2, done: 1, in_progress: 0, open: 1 });
    expect(tables.plans[0].status).toBe("active");
  });
});
