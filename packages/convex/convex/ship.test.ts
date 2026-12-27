// One Ship control (docs/architecture/ship.md): the facts each target
// gathers, against the fake db. The plan itself is tested on the resolver
// (shared/contracts/shipPlan.test.ts); this pins what feeds it.
import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { gatherShipFacts, shipParent, shipTitle, startShipCore } from "./ship";
import { resolveShipPlan } from "@codecast/shared/contracts/shipPlan";

const OWNER = "users_owner" as any;
const TEAM = "teams_acme" as any;
const WS = `team:${TEAM}`;
const NOW = 1_800_000_000_000;
const profile = {
  finders: [], default: true, root: "/src/app", changed_at: 1,
  commands: { check: "bun test", prove: null, eval: null, ship: null },
  merge: { auto: false, method: "rebase" },
};

function world(extra: Record<string, any[]> = {}) {
  const db = makeFakeDb({
    users: [{ _id: OWNER, name: "Owner" }],
    teams: [{ _id: TEAM, name: "Acme" }],
    team_memberships: [{ _id: "m1", user_id: OWNER, team_id: TEAM, role: "admin", joined_at: 1 }],
    projects: [{ _id: "projects_p1", user_id: OWNER, team_id: TEAM, workspace: WS, title: "App", short_id: "pr-1", line_profile: profile, created_at: 1, updated_at: 1 }],
    tasks: [{ _id: "tasks_t1", user_id: OWNER, team_id: TEAM, workspace: WS, project_id: "projects_p1", short_id: "ct-7", title: "Fix login", status: "in_review", conversation_ids: ["conversations_old", "conversations_work"], created_at: 1, updated_at: NOW }],
    conversations: [
      { _id: "conversations_old", user_id: OWNER, team_id: TEAM, is_private: false, status: "completed", short_id: "jxold00", title: "Plan", project_path: "/src/app", updated_at: 1, created_at: 1, message_count: 1 },
      { _id: "conversations_work", user_id: OWNER, team_id: TEAM, is_private: false, status: "active", short_id: "jxwork0", title: "Work", git_root: "/src/app", git_branch: "fix-login", git_remote_url: "git@github.com:acme/app.git", active_task_id: "tasks_t1", updated_at: NOW, created_at: 1, message_count: 4 },
    ],
    pull_requests: [],
    pull_request_sessions: [],
    session_decisions: [],
    ...extra,
  });
  return { db } as any;
}

/** The same world with a teammate who may open the session and its pull request, but not their task. */
const MATE = "users_mate" as any;
function hiddenTask() {
  const pr = { _id: "pull_requests_p9", team_id: TEAM, repository: "acme/app", number: 9, title: "Fix login", state: "open", head_ref: "fix-login", base_ref: "main", linked_session_ids: ["conversations_work"], updated_at: NOW };
  const ctx = world({
    pull_requests: [pr],
    pull_request_sessions: [{ _id: "prs1", pull_request_id: pr._id, conversation_id: "conversations_work" }],
    team_memberships: [OWNER, MATE].map((u, i) => ({ _id: `m${i}`, user_id: u, team_id: TEAM, role: "member", joined_at: 1 })),
  });
  ctx.db._tables.tasks[0].workspace = `user:${OWNER}`;
  return ctx;
}

describe("gatherShipFacts", () => {
  test("a task ships from its working session's branch, under its project's profile", async () => {
    const got: any = await gatherShipFacts(world(), OWNER, { kind: "task", id: "ct-7" });
    expect(got.facts).toMatchObject({
      target: { kind: "task", id: "tasks_t1" }, label: "ct-7 Fix login", branch: "fix-login", repository: "acme/app",
      projectPath: "/src/app", taskShortId: "ct-7", sessionShortId: "jxwork0", pr: null, lineGate: null,
      profile: { check: "bun test", ship: null, merge: { auto: false, method: "rebase" } },
    });
    expect(got.work._id).toBe("conversations_work");
  });

  test("a line task ships its build session's branch, never a newer linked session sitting on main (ct-57509)", async () => {
    const onMain = { _id: "conversations_chat", user_id: OWNER, team_id: TEAM, is_private: false, status: "active", short_id: "jxchat0", title: "Daily trigger status", git_root: "/src/app", git_branch: "main", updated_at: NOW, created_at: 2, message_count: 9 };
    const build = { _id: "conversations_work", user_id: OWNER, team_id: TEAM, is_private: false, status: "completed", short_id: "jxbld00", title: "Implement · ct-7", git_root: "/src/app", worktree_path: "/src/app/.codecast/worktrees/line-ct-7", worktree_branch: "codecast/line-ct-7", git_branch: "codecast/line-ct-7", updated_at: NOW, created_at: 1, message_count: 4 };
    const ctx = world({
      conversations: [build, onMain],
      tasks: [{ _id: "tasks_t1", user_id: OWNER, team_id: TEAM, workspace: WS, project_id: "projects_p1", short_id: "ct-7", title: "Fix login", status: "in_review", conversation_ids: ["conversations_work", "conversations_chat"], created_at: 1, updated_at: NOW }],
    });
    const got: any = await gatherShipFacts(ctx, OWNER, { kind: "task", id: "ct-7" });
    expect(got.work._id).toBe("conversations_work");
    expect(got.facts).toMatchObject({ branch: "codecast/line-ct-7", projectPath: "/src/app/.codecast/worktrees/line-ct-7", sessionShortId: "jxbld00" });
    expect(resolveShipPlan(got.facts)).toMatchObject({ newBranch: false, branch: "codecast/line-ct-7" });
  });

  test("a session reaches the PR it already opened, and a PR press merges", async () => {
    const pr = { _id: "pull_requests_p9", team_id: TEAM, repository: "acme/app", number: 9, title: "Fix login", state: "open", head_ref: "fix-login", base_ref: "main", linked_session_ids: ["conversations_work"], updated_at: NOW };
    const ctx = world({ pull_requests: [pr], pull_request_sessions: [{ _id: "prs1", pull_request_id: pr._id, conversation_id: "conversations_work" }] });
    const fromSession: any = await gatherShipFacts(ctx, OWNER, { kind: "conversation", id: "conversations_work" });
    expect(fromSession.facts.pr).toMatchObject({ number: 9, state: "open" });
    expect(resolveShipPlan(fromSession.facts)).toMatchObject({ pr: { action: "shepherd", number: 9 }, merge: { will: false } });
    const fromPr: any = await gatherShipFacts(ctx, OWNER, { kind: "pull_request", id: pr._id });
    expect(fromPr.facts).toMatchObject({ label: "acme/app#9 Fix login", taskShortId: "ct-7", sessionShortId: "jxwork0" });
    expect(resolveShipPlan(fromPr.facts).merge).toMatchObject({ will: true, method: "rebase" });
  });

  test("a session's ship names its task only to a person who may open the task", async () => {
    const ctx = hiddenTask();
    const shipOf = async (who: any): Promise<any> => gatherShipFacts(ctx, who, { kind: "conversation", id: "conversations_work" });
    expect((await shipOf(OWNER)).facts.taskShortId).toBe("ct-7");
    expect(await shipOf(MATE)).toMatchObject({ task: null, facts: { taskShortId: null, sessionShortId: "jxwork0", branch: "fix-login" } });
    // The folder's profile does not stand in for the one of a task they may not open.
    expect((await shipOf(OWNER)).facts.profile).not.toBeNull();
    for (const target of [{ kind: "conversation", id: "conversations_work" }, { kind: "pull_request", id: "pull_requests_p9" }] as const) {
      expect(await gatherShipFacts(ctx, MATE, target)).toMatchObject({ task: null, facts: { taskShortId: null, profile: null } });
    }
  });

  test("a line run parked at its change card makes Ship answer the card", async () => {
    const card = { _id: "session_decisions_d1", task_id: "tasks_t1", status: "pending", workflow_run_id: "workflow_runs_r1", card: { recommend: { verdict: "ship" } }, options: [{ label: "[S] Ship" }, { label: "[R] Revise" }, { label: "[D] Drop" }] };
    const got: any = await gatherShipFacts(world({ session_decisions: [card] }), OWNER, { kind: "task", id: "tasks_t1" });
    expect(got.facts.lineGate).toEqual({ decisionId: "session_decisions_d1" });
    expect(resolveShipPlan(got.facts).procedure).toBe("line_gate");
    // Already answered on the web's rail: named, it is still the gate.
    const answered: any = await gatherShipFacts(world({ session_decisions: [{ ...card, status: "answered" }] }), OWNER, { kind: "task", id: "tasks_t1" }, "session_decisions_d1");
    expect(answered.facts.lineGate).toEqual({ decisionId: "session_decisions_d1" });
  });

  test("a task on a role's line carries the role's merge grant, read as the merge step reads it", async () => {
    const role = { _id: "org_roles_rel", handle: "release", status: "active", line_merge: true, authority: [{ id: "merge", kind: "write", label: "Merge", limit: { per_day: 3 }, expires_at: NOW * 2 }] };
    const lineCtx = (r: any) => world({
      org_roles: [r],
      conversations: [
        { _id: "conversations_work", user_id: OWNER, team_id: TEAM, is_private: false, status: "active", short_id: "jxwork0", git_branch: "fix-login", git_root: "/src/app", active_task_id: "tasks_t1", updated_at: NOW, created_at: 1, message_count: 4 },
        { _id: "conversations_seat", user_id: OWNER, team_id: TEAM, is_private: false, status: "active", short_id: "jxseat0", standing_role_id: "org_roles_rel", updated_at: NOW, created_at: 1, message_count: 1 },
      ],
      workflow_runs: [{ _id: "workflow_runs_r1", task_id: "tasks_t1", spawner_conversation_id: "conversations_seat", status: "running", created_at: 1, updated_at: 1, node_statuses: [] }],
    });
    const got: any = await gatherShipFacts(lineCtx(role), OWNER, { kind: "task", id: "ct-7" });
    expect(got.facts.line).toEqual({ runId: "workflow_runs_r1", role: { handle: "release", on: true, allowed: true, reason: null, used: 0, limit: 3 } });
    expect(resolveShipPlan(got.facts).merge).toMatchObject({ will: true, via: "role" });
    const off: any = await gatherShipFacts(lineCtx({ ...role, line_merge: undefined }), OWNER, { kind: "task", id: "ct-7" });
    expect(off.facts.line.role.on).toBe(false);
    expect(resolveShipPlan(off.facts).merge.will).toBe(false);
  });

  test("someone else's task is not found", async () => {
    const got: any = await gatherShipFacts(world(), "users_stranger" as any, { kind: "task", id: "ct-7" });
    expect(got.error).toBe("Task not found");
  });
});

describe("startShipCore", () => {
  test("a trial project's change never ships: the press is refused before anything starts", async () => {
    const ctx = world();
    await ctx.db.patch("projects_p1", { line_trial: { by: OWNER, at: 1 } });
    await expect(startShipCore(ctx, OWNER, { kind: "task", id: "ct-7" })).rejects.toThrow(/trial/);
  });

  test("a trial's change is refused to a person who may open its session or pull request but not its task", async () => {
    const ctx = hiddenTask();
    await ctx.db.patch("projects_p1", { line_trial: { by: OWNER, at: 1 } });
    for (const target of [{ kind: "conversation", id: "conversations_work" }, { kind: "pull_request", id: "pull_requests_p9" }] as const) {
      await expect(startShipCore(ctx, MATE, target)).rejects.toThrow(/trial/);
    }
  });
});

describe("shipParent", () => {
  const ctx = world({
    conversations: [
      { _id: "conversations_top", user_id: OWNER, status: "active", short_id: "jxtop00" },
      { _id: "conversations_worker", user_id: OWNER, status: "active", short_id: "jxwrk00", parent_conversation_id: "conversations_top", is_subagent: true },
      { _id: "conversations_hidden", user_id: OWNER, status: "active", short_id: "jxhid00", parent_conversation_id: "conversations_worker", is_subagent: true, inbox_stashed_at: 1 },
      { _id: "conversations_orphan", user_id: OWNER, status: "active", short_id: "jxorp00", inbox_killed_at: 1 },
    ],
  });
  const get = (id: string) => ctx.db.get(id);
  test("a subagent requester is a parent: a ship run inside a worker tree stays in it", async () => {
    expect((await shipParent(ctx, OWNER, await get("conversations_worker")))?._id).toBe("conversations_worker");
  });
  test("a hidden session hands the run up to its nearest live ancestor", async () => {
    expect((await shipParent(ctx, OWNER, await get("conversations_hidden")))?._id).toBe("conversations_worker");
  });
  test("no live session left: top level", async () => {
    expect(await shipParent(ctx, OWNER, await get("conversations_orphan"))).toBeNull();
    expect(await shipParent(ctx, "users_other" as any, await get("conversations_top"))).toBeNull();
  });
});

test("a ship session is named by the change in words, never its id", () => {
  const at = (kind: string, row: object) => shipTitle({ facts: { target: { kind, id: "x" }, label: "ct-7 Fix login" } as any, task: null, work: null, pr: null, ...row });
  expect(at("task", { task: { title: "Fix login" } })).toBe("Ship · Fix login");
  expect(at("pull_request", { pr: { title: "Fix login" } })).toBe("Ship · Fix login");
  expect(at("conversation", { work: {} })).toBe("Ship");
});
