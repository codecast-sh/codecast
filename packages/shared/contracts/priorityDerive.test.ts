// Run: cd packages/shared && bun test contracts/priorityDerive.test.ts
import { describe, expect, test } from "bun:test";
import { attributePlans, type PlanFacts } from "./priorityDerive";

const plan = (id: string, size: number, status = "active"): PlanFacts => ({ id, short_id: id, title: id, done: 0, total: size, size, status });
// The doc's shapes: pl-1075 "Every change merges green through one flow" (37 tasks), pl-619 a 140-task program.
const PLANS = new Map([plan("pl-1075", 37), plan("pl-619", 143), plan("pl-88", 6, "abandoned"), plan("pl-12", 5), plan("pl-60", 60)].map((p) => [p.id, p]));
const planOf = (id: string) => PLANS.get(id);

describe("attributePlans", () => {
  test("pri-57: pl-1075 holds tasks from every task-bearing milestone, so it is the priority's plan, shown once", () => {
    const a = attributePlans([
      { key: "s1", taskPlans: ["pl-1075", "pl-1075"] },
      { key: "s2", taskPlans: ["pl-1075"] },
      { key: "s3", taskPlans: [] },
      { key: "s4", taskPlans: ["pl-1075", "pl-1075", "pl-12"] },
    ], planOf);
    expect(a.priority?.short_id).toBe("pl-1075");
    // Never repeated on a line.
    for (const k of ["s1", "s2", "s3", "s4"]) expect(a.steps.get(k)!.plan).toBeNull();
  });

  test("pri-24: pl-1075 is only 'Deploy drops the eval job''s plan; pl-619 only inside an expanded milestone", () => {
    const a = attributePlans([
      { key: "deploy-drops", taskPlans: ["pl-1075", "pl-1075", null] },
      { key: "s2", taskPlans: ["pl-619"] },
      { key: "s3", taskPlans: [null] },
      { key: "s4", taskPlans: [null, null] },
    ], planOf);
    // pl-619 (143 tasks) covers one of four task-bearing milestones: coverage keeps it off the priority.
    expect(a.priority).toBeNull();
    expect(a.steps.get("deploy-drops")!.plan?.short_id).toBe("pl-1075");
    expect(a.steps.get("s2")!.plan).toBeNull();
    expect(a.steps.get("s2")!.part_of.map((p) => p.short_id)).toEqual(["pl-619"]);
    expect(a.steps.get("deploy-drops")!.part_of).toEqual([]);
  });

  test("a 60-task plan covering half or more of the task-bearing milestones is the priority's plan: the size cap is only a milestone's", () => {
    const a = attributePlans([
      { key: "s1", taskPlans: ["pl-60", "pl-60"] },
      { key: "s2", taskPlans: ["pl-60", null] },
      { key: "s3", taskPlans: [null] },
      { key: "s4", taskPlans: ["pl-619"] },
    ], planOf);
    expect(a.priority?.short_id).toBe("pl-60");
    // Never repeated as a milestone's own plan or its "part of".
    for (const k of ["s1", "s2"]) expect([a.steps.get(k)!.plan, a.steps.get(k)!.part_of]).toEqual([null, []]);
    expect(a.steps.get("s4")!.part_of.map((p) => p.short_id)).toEqual(["pl-619"]);
  });

  test("abandoned plans are ignored; a plan holding under half a milestone's tasks is not its plan", () => {
    const a = attributePlans([
      { key: "s1", taskPlans: ["pl-88", "pl-88"] },
      { key: "s2", taskPlans: ["pl-12", null, null] },
      { key: "s3", taskPlans: [null] },
    ], planOf);
    expect(a.priority).toBeNull();
    expect(a.steps.get("s1")!.plan).toBeNull();
    expect(a.steps.get("s2")!.plan).toBeNull();
  });
});

const s = (state: any, last_active_at: number, workflow = false, id = `${state}${last_active_at}`) => ({ id, state, workflow, last_active_at });
type S = ReturnType<typeof s>;
const m = (sessions: S[], done = false) => ({ done, sessions });
// A session's state is its kind unless the test gives it the inbox's own (`kind`), as web lib/priorityList kindOfSession does.
const kindOf = (x: { state: any; kind?: LiveKind }): LiveKind => x.kind ?? x.state;
const OWN = { canStart: true, kindOf };
