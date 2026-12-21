import { describe, expect, test } from "bun:test";
import { projectParentIdOf, sessionProjectId, type SessionProjectRow } from "./sessionProject";

type Row = SessionProjectRow & { _id: string };

function lookupOf(rows: Row[], tasks: Record<string, string> = {}, plans: Record<string, string> = {}, taskPlans: Record<string, string> = {}) {
  const byId = new Map(rows.map((r) => [r._id, r]));
  return {
    session: (id: string) => byId.get(id),
    taskProject: (id: string) => tasks[id] ?? null,
    taskPlan: (id: string) => taskPlans[id] ?? null,
    planProject: (id: string) => plans[id] ?? null,
  };
}

describe("sessionProjectId", () => {
  test("a session's own project wins over its task and its parent", () => {
    const parent: Row = { _id: "p", project_id: "proj-parent" };
    const child: Row = { _id: "c", project_id: "proj-own", active_task_id: "t1", parent_conversation_id: "p" };
    expect(sessionProjectId(child, lookupOf([parent, child], { t1: "proj-task" }))).toBe("proj-own");
  });

  test("a bound task names the project before the parent does", () => {
    const parent: Row = { _id: "p", project_id: "proj-parent" };
    const child: Row = { _id: "c", active_task_id: "t1", parent_conversation_id: "p" };
    expect(sessionProjectId(child, lookupOf([parent, child], { t1: "proj-task" }))).toBe("proj-task");
  });

  test("a bound plan names the project when the task has none", () => {
    const s: Row = { _id: "s", active_task_id: "t-loose", active_plan_id: "pl1" };
    expect(sessionProjectId(s, lookupOf([s], {}, { pl1: "proj-plan" }))).toBe("proj-plan");
  });

  test("a task with no project of its own takes its plan's project", () => {
    const s: Row = { _id: "s", active_task_id: "t1" };
    expect(sessionProjectId(s, lookupOf([s], {}, { pl1: "proj-plan" }, { t1: "pl1" }))).toBe("proj-plan");
  });

  test("a task's own project wins over its plan's and over the bound plan's", () => {
    const s: Row = { _id: "s", active_task_id: "t1", active_plan_id: "pl2" };
    expect(sessionProjectId(s, lookupOf([s], { t1: "proj-task" }, { pl1: "proj-plan", pl2: "proj-other" }, { t1: "pl1" }))).toBe("proj-task");
  });

  test("a worker under a project lead, bound to a plan-only task, works in the task's plan's project", () => {
    const lead: Row = { _id: "lead", project_id: "proj-lead" };
    const w: Row = { _id: "w", parent_conversation_id: "lead", active_task_id: "t1" };
    expect(sessionProjectId(w, lookupOf([lead, w], {}, { pl1: "proj-plan" }, { t1: "pl1" }))).toBe("proj-plan");
  });

  test("workers of workers inherit the project of the session at the top", () => {
    const lead: Row = { _id: "lead", project_id: "proj" };
    const worker: Row = { _id: "w", parent_conversation_id: "lead" };
    const spawned: Row = { _id: "s", spawned_by_conversation_id: "w" };
    expect(sessionProjectId(spawned, lookupOf([lead, worker, spawned]))).toBe("proj");
  });

  test("moving the parent moves its workers, since nothing was copied", () => {
    const lead: Row = { _id: "lead", project_id: "a" };
    const worker: Row = { _id: "w", parent_conversation_id: "lead" };
    expect(sessionProjectId(worker, lookupOf([lead, worker]))).toBe("a");
    lead.project_id = "b";
    expect(sessionProjectId(worker, lookupOf([lead, worker]))).toBe("b");
  });

  test("a parent missing from the lookup gives no answer", () => {
    const worker: Row = { _id: "w", parent_conversation_id: "gone" };
    expect(sessionProjectId(worker, lookupOf([worker]))).toBeNull();
  });

  test("a cycle in the parent links ends with no answer", () => {
    const a: Row = { _id: "a", parent_conversation_id: "b" };
    const b: Row = { _id: "b", spawned_by_conversation_id: "a" };
    expect(sessionProjectId(a, lookupOf([a, b]))).toBeNull();
  });

  test("a session in no project, started by nobody, is in none", () => {
    const s: Row = { _id: "s" };
    expect(sessionProjectId(s, lookupOf([s]))).toBeNull();
  });
});

describe("projectParentIdOf", () => {
  test("the parent link comes before the spawner", () => {
    expect(projectParentIdOf({ _id: "x", parent_conversation_id: "p", spawned_by_conversation_id: "s" })).toBe("p");
    expect(projectParentIdOf({ _id: "x", spawned_by_conversation_id: "s" })).toBe("s");
    expect(projectParentIdOf({ _id: "x" })).toBeNull();
  });
});

// A caller resolving every row at once shares one memo; the answers must be
// exactly the ones each row gets alone, whatever order the rows come in.
describe("sessionProjectId with a shared memo", () => {
  const rows: Row[] = [
    { _id: "root", project_id: "p1" },
    { _id: "mid", parent_conversation_id: "root" },
    { _id: "leaf", parent_conversation_id: "mid" },
    { _id: "own", parent_conversation_id: "root", project_id: "p2" },
    { _id: "loose" },
    { _id: "orphan", parent_conversation_id: "gone" },
    { _id: "c1", parent_conversation_id: "c2" },
    { _id: "c2", parent_conversation_id: "c1" },
    { _id: "under-cycle", parent_conversation_id: "c1" },
  ];
  const lookup = lookupOf(rows);
  const alone = Object.fromEntries(rows.map((r) => [r._id, sessionProjectId(r, lookup)]));
  for (const order of [rows, [...rows].reverse()]) {
    test(`matches the per-row answers (${order === rows ? "parents first" : "children first"})`, () => {
      const memo = new Map<string, string | null>();
      for (const r of order) expect(sessionProjectId(r, lookup, memo)).toBe(alone[r._id]);
    });
  }
});

// The repo link places a session, and ranks below everything else
// (session-projects.md SP7): a pick, a move, a task or plan and a parent all beat it.
describe("sessionProjectId with a repo link", () => {
  const viaLink = (id: string, project: string, rest: Partial<Row> = {}): Row => ({ _id: id, project_id: project, project_via_link: "new", ...rest });

  test("a linked session with nothing else is in the linked project", () => {
    const s = viaLink("s", "proj-link");
    expect(sessionProjectId(s, lookupOf([s]))).toBe("proj-link");
  });

  test("a picked project is not a link, even beside a marker-free row", () => {
    const s: Row = { _id: "s", project_id: "proj-pick", project_via_link: null };
    expect(sessionProjectId(s, lookupOf([s]))).toBe("proj-pick");
  });

  test("a bound task or plan beats the link", () => {
    const t = viaLink("t", "proj-link", { active_task_id: "t1" });
    expect(sessionProjectId(t, lookupOf([t], { t1: "proj-task" }))).toBe("proj-task");
    const p = viaLink("p", "proj-link", { active_plan_id: "pl1" });
    expect(sessionProjectId(p, lookupOf([p], {}, { pl1: "proj-plan" }))).toBe("proj-plan");
  });

  test("a parent's project beats the link, whether the parent picked it or was linked itself", () => {
    const picked: Row = { _id: "pp", project_id: "proj-parent" };
    const linkedParent = viaLink("lp", "proj-parent-link");
    const a = viaLink("a", "proj-link", { parent_conversation_id: "pp" });
    const b = viaLink("b", "proj-link", { spawned_by_conversation_id: "lp" });
    const lookup = lookupOf([picked, linkedParent, a, b]);
    expect(sessionProjectId(a, lookup)).toBe("proj-parent");
    expect(sessionProjectId(b, lookup)).toBe("proj-parent-link");
  });

  test("a parent with no project leaves the child its own link", () => {
    const parent: Row = { _id: "p" };
    const c = viaLink("c", "proj-link", { parent_conversation_id: "p" });
    expect(sessionProjectId(c, lookupOf([parent, c]))).toBe("proj-link");
  });

  test("a parent missing from the lookup gives no answer, not the link", () => {
    const c = viaLink("c", "proj-link", { parent_conversation_id: "gone" });
    expect(sessionProjectId(c, lookupOf([c]))).toBeNull();
  });

  test("a shared memo gives each row the answer it gets alone, in either order", () => {
    const rows: Row[] = [
      { _id: "root", project_id: "p1" },
      viaLink("kid", "proj-link", { parent_conversation_id: "root" }),
      viaLink("solo", "proj-link"),
      viaLink("lonely-child", "proj-link-2", { parent_conversation_id: "solo" }),
      viaLink("orphan", "proj-link", { parent_conversation_id: "gone" }),
      viaLink("under-orphan", "proj-link", { parent_conversation_id: "orphan" }),
    ];
    const lookup = lookupOf(rows);
    const alone = Object.fromEntries(rows.map((r) => [r._id, sessionProjectId(r, lookup)]));
    expect(alone).toMatchObject({ root: "p1", kid: "p1", solo: "proj-link", "lonely-child": "proj-link", orphan: null, "under-orphan": null });
    for (const order of [rows, [...rows].reverse()]) {
      const memo = new Map<string, string | null>();
      for (const r of order) expect(sessionProjectId(r, lookup, memo)).toBe(alone[r._id]);
    }
  });
});
