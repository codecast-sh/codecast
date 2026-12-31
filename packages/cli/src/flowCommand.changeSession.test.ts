// `cast flow run` on a session's own edits and its change's record (docs/architecture/changes.md CH7, CH8, CH11): one
// named with `cast change create` first, one on a session bound to another task, and one started again
// after it failed. flowCommand.change.test.ts has the branch's half.
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { castFlow, dir, factsOf, git, repo, sessionEdits, T, useFlowWorld, type Server } from "./flowCommand.change.testkit";

const AGENT = "0b6f1c2e-0000-4000-8000-000000000001";
const CONV = "jx7wrtrFULL";
useFlowWorld();
const RUN = ["run", "ship-now"];
/** A run-made worktree past the minutes in which it could be another start's, still on its way (runBranch.ts YOUNG_TREE_MS). */
const settle = (root: string) => {
  const trees = path.join(root, ".codecast/worktrees");
  for (const t of fs.existsSync(trees) ? fs.readdirSync(trees) : []) fs.utimesSync(path.join(trees, t, ".git"), new Date(Date.now() - 600_000), new Date(Date.now() - 600_000));
};
const own = (o: Parameters<typeof repo>[0] = {}, task?: string) => { const root = repo(o); sessionEdits(root, AGENT, CONV, "own.txt", task); return root; };
const flow = (root: string, args: string[], server: Server = {}) => castFlow(root, args, { session: CONV, ...server });

describe("a change named with cast change create", () => {
  const NAMED = { source: "named", writer: { conversation_id: CONV } };
  test("ships the edits of the session that named it", async () => {
    const root = own();
    const r = await flow(root, [...RUN, "--change", "chg-7"], { change: NAMED });
    expect(r.said).toContain("Ship now started on chg-7");
    expect(r.resolved[0]).toMatchObject({ source: "session", change: "chg-7", conversation_id: CONV, writers: [{ session: CONV, paths: ["own.txt"] }] });
    expect(factsOf(r).branch).toBe("codecast/ship-now-chg-7");
    expect(git(root, "show", "codecast/ship-now-chg-7:own.txt")).toBe("own.txt");
  }, T);

  test("ships the branch named beside it, from any session", async () => {
    const r = await castFlow(repo(), [...RUN, "--change", "chg-7", "--branch", "feature"], { change: NAMED });
    expect(r.said).toContain("Ship now started on chg-7");
    expect(r.resolved[0]).toMatchObject({ source: "branch", change: "chg-7", branch: "feature" });
  }, T);

  test("one on a branch a person made never takes another session's edits: nothing is made", async () => {
    const r = await flow(own(), [...RUN, "--change", "chg-7", "--session", CONV], { change: { ...NAMED, branch: "feature" } });
    expect(r.code).toBe(1);
    expect(r.said).toContain("chg-7 is on the branch feature");
    expect(r.casts).toEqual([]);
  }, T);
});

describe("a session bound to a task", () => {
  const tasks = { "ct-2": { short_id: "ct-2", title: "Other work", status: "open" }, "ct-1": { short_id: "ct-1", title: "The work", status: "open" } };
  test("its change was not linked to that task, so the run is on the change alone", async () => {
    const r = await flow(own({}, "ct-2"), RUN, { tasks });
    expect(r.resolved[0]).toMatchObject({ task_id: "ct-2" });
    expect(r.resolved[0].task_named).toBeUndefined();
    expect([r.flag("--task"), r.flag("--change-id")]).toEqual([undefined, "chg-7"]);
    expect(r.said).toContain("Ship now started on chg-7: Check");
  }, T);

  test("--task none leaves that task out of what the server is asked", async () => {
    const r = await flow(own({}, "ct-2"), [...RUN, "--task", "none"], { tasks });
    expect(r.resolved[0]).toMatchObject({ source: "session", conversation_id: CONV });
    expect(r.resolved[0].task_id).toBeUndefined();
    expect([r.flag("--task"), r.flag("--change-id")]).toEqual([undefined, "chg-7"]);
  }, T);

  test("where the flow needs a task the server is told, and the task it left out is not named", async () => {
    const r = await flow(own({ takes: "task,branch", script: "echo $task_id" }, "ct-2"), RUN, { tasks });
    expect(r.carriers).toEqual([]);
    expect([r.flag("--task"), factsOf(r).needs_task]).toEqual([undefined, true]);
  }, T);

  test("a named change for another task runs on that one", async () => {
    const r = await flow(own({}, "ct-2"), [...RUN, "--change", "chg-7"], { tasks, change: { source: "session", writer: { conversation_id: CONV }, task: { short_id: "ct-1", title: "The work" } } });
    expect([r.flag("--task"), r.flag("--change-id")]).toEqual(["ct-1", "chg-7"]);
  }, T);
});

describe("again after a start that failed", () => {
  const failed = async (args: string[] = []) => {
    const root = own({ takes: "task,branch", script: "echo $task_id" });
    fs.writeFileSync(path.join(dir, "state", "run-fails"), "");
    expect((await flow(root, [...RUN, ...args])).code).toBe(1);
    fs.rmSync(path.join(dir, "state", "run-fails"));
    settle(root);
    return root;
  };
  const answers = (b: any) => ({ short_id: b.change ?? "chg-7", change_id: b.change === "chg-9" ? "c9" : "c7", workspace: "team:dir", landed: false, made: false });

  test("a retry sends what it now says of the change to the one the first start reserved", async () => {
    const r = await flow(await failed(), [...RUN, "--summary", "Adds the file"], { resolve: answers });
    expect(r.resolved.map((b) => [b.change, b.conversation_id, b.summary])).toEqual([[undefined, CONV, "Adds the file"]]);
    expect(r.flag("--change-id")).toBe("chg-7");
  }, T);

  test("a retry that names another change ships as that one", async () => {
    const r = await flow(await failed(), [...RUN, "--change", "chg-9"], { resolve: answers, change: { short_id: "chg-9", source: "named", writer: { conversation_id: CONV } } });
    expect(r.resolved.map((b) => b.change)).toEqual(["chg-9"]);
    expect([r.flag("--change-id"), r.flag("--task")]).toEqual(["chg-9", undefined]);
    expect(factsOf(r).branch).toBe("codecast/ship-now-chg-9");
  }, T);
});

test("a change keeps its branch from run to run, whatever each run's directory is called", async () => {
  const branch = "codecast/ship-now-chg-7";
  const root = own();
  expect(factsOf(await flow(root, RUN)).branch).toBe(branch);
  settle(root);
  fs.appendFileSync(path.join(root, "own.txt"), "more\n");
  const again = await flow(root, RUN, { change: { source: "session", branch, writer: { conversation_id: CONV } } });
  expect(again.said).toContain("Ship now started on chg-7");
  expect(factsOf(again).branch).toBe(branch);
}, T);
