import { describe, expect, it } from "bun:test";
import { chipFilterOpts, chipMatchesSession, computeChipCounts, type InboxSession } from "../inboxStore";
import { projectChipLabel, workProjectChipKey, workProjectsBySession } from "../workProjects";

// Projects as an inbox filter (docs/architecture/session-projects.md): a
// session's project is derived from the store (own pick, bound task or plan,
// parent), projects get chips of their own on the folder chip axis, and a
// project chip matches the workers of a session put in it.

const row = (id: string, extra: Partial<InboxSession> = {}): InboxSession =>
  ({ _id: id.padEnd(32, "x"), session_id: id, updated_at: 1, project_path: "/Users/me/src/app", git_root: "/Users/me/src/app", ...extra }) as InboxSession;

const lead = row("lead", { project_id: "projA" });
const worker = row("worker", { parent_conversation_id: lead._id });
const spawned = row("spawned", { spawned_by_conversation_id: worker._id });
const taskBound = row("taskbound", { active_task: { _id: "t1" } as any });
const loose = row("loose", { project_path: "/Users/me/src/other", git_root: "/Users/me/src/other" });
const sessions = Object.fromEntries([lead, worker, spawned, taskBound, loose].map((s) => [s._id, s]));
const state = {
  sessions,
  tasks: { t1: { project_id: "projB" } } as any,
  plans: {} as any,
  activeProjectFilter: null as string | null,
  bucketFilterExclude: false, projectFilterExclude: false,
};

describe("workProjectsBySession", () => {
  it("derives each session's project from its pick, its task, or its parent chain", () => {
    const byId = workProjectsBySession(state);
    expect(byId.get(lead._id)).toBe("projA");
    expect(byId.get(worker._id)).toBe("projA");
    expect(byId.get(spawned._id)).toBe("projA");
    expect(byId.get(taskBound._id)).toBe("projB");
    expect(byId.get(loose._id)).toBeNull();
  });

  it("takes a plan-only task's plan's project", () => {
    const planTask = row("plantask", { active_task: { _id: "t2" } as any });
    const byId = workProjectsBySession({ sessions: { [planTask._id]: planTask }, tasks: { t2: { plan_id: "pl1" } }, plans: { pl1: { project_id: "projC" } } });
    expect(byId.get(planTask._id)).toBe("projC");
  });
});

describe("project chips", () => {
  it("count folders ahead of projects, each under its own key", () => {
    const { projectCounts } = computeChipCounts(Object.values(sessions), {}, (id) => workProjectsBySession(state).get(id) ?? null);
    expect(projectCounts).toEqual([
      ["app", 4],
      ["other", 1],
      [workProjectChipKey("projA"), 3],
      [workProjectChipKey("projB"), 1],
    ]);
  });

  it("a project chip shows the session put in it and its workers, a folder chip still shows its folder", () => {
    const visible = (filter: string, exclude = false) =>
      Object.values(sessions)
        .filter((s) => chipMatchesSession(s, chipFilterOpts({ ...state, activeProjectFilter: filter, projectFilterExclude: exclude }, {})))
        .map((s) => s.session_id);
    expect(visible(workProjectChipKey("projA"))).toEqual(["lead", "worker", "spawned"]);
    expect(visible("app")).toEqual(["lead", "worker", "spawned", "taskbound"]);
    expect(visible(workProjectChipKey("projA"), true)).toEqual(["taskbound", "loose"]);
  });

  it("label a project chip with the project's title and a folder chip with its name", () => {
    expect(projectChipLabel(workProjectChipKey("projA"), { projA: { title: "Mobile App" } })).toBe("Mobile App");
    expect(projectChipLabel("app", {})).toBe("app");
  });
});

// The repo link places a session and ranks below a task, a plan and a parent
// (session-projects.md SP7); the web reads the same rule as the server.
describe("workProjectsBySession with a repo link", () => {
  const placed = (id: string, extra: Partial<InboxSession> = {}) => row(id, { project_id: "projLink", project_via_link: "new", ...extra });
  const picked = row("picked", { project_id: "projPick" });
  const alone = placed("alone");
  const taskLater = placed("tasklater", { active_task: { _id: "t1" } as any });
  const underPick = placed("underpick", { spawned_by_conversation_id: picked._id });
  const all = Object.fromEntries([picked, alone, taskLater, underPick].map((s) => [s._id, s]));

  it("a linked session with nothing else is in the linked project", () => {
    expect(workProjectsBySession({ sessions: all, tasks: { t1: { project_id: "projB" } } as any, plans: {} }).get(alone._id)).toBe("projLink");
  });

  it("a later task or a parent's project beats it, and a pick is no link", () => {
    const byId = workProjectsBySession({ sessions: all, tasks: { t1: { project_id: "projB" } } as any, plans: {} });
    expect(byId.get(taskLater._id)).toBe("projB");
    expect(byId.get(underPick._id)).toBe("projPick");
    expect(byId.get(picked._id)).toBe("projPick");
  });

  it("the marker alone changes the answer, so it is part of the digest the map is cached on", () => {
    const parent = row("markparent", { project_id: "projPick" });
    const child = row("markchild", { project_id: "projX", spawned_by_conversation_id: parent._id });
    const pick = workProjectsBySession({ sessions: { [parent._id]: parent, [child._id]: child }, tasks: {}, plans: {} });
    expect(pick.get(child._id)).toBe("projX");
    const linked = { ...child, project_via_link: "new" };
    expect(workProjectsBySession({ sessions: { [parent._id]: parent, [child._id]: linked }, tasks: {}, plans: {} }).get(child._id)).toBe("projPick");
  });
});
