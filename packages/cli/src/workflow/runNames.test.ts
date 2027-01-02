// The one name a run's branch, worktree and directory share (docs/architecture/changes.md CH11).
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { flowRunName } from "../flowChangeRecord";
import { spawnSync } from "../proc.js";
import { writeFrozenChange, type FrozenChange } from "./flowChangeFile";
import { earlierRunName, frozenRunsOf, lineRunDir, runDirName, runNameOfBranch, runSlug } from "./runNames";

const made: string[] = [];
afterAll(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const checkout = () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "run-names-")));
  made.push(dir);
  spawnSync("git", ["init", "-q", dir]);
  return dir;
};
const graph = { name: "change" };
const frozen = (cwd: string, worktree: string, more: Partial<FrozenChange> = {}) =>
  writeFrozenChange(lineRunDir(cwd, worktree), { source: "branch", base: "b", tip: "t", branch: `codecast/${worktree}`, worktree, paths: [], shared: [], held: [], ...more });
const checkpoint = (cwd: string, name: string, runId: string) => {
  const dir = path.join(lineRunDir(cwd, name), "runs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${runId}.json`), "{}");
};

describe("runSlug", () => {
  test("a run is named for its change, else its task, unless its context names it", () => {
    expect(runSlug(graph, { change_id: "chg-7", task_id: "ct-9" }, "run")).toBe("change-chg-7");
    expect(runSlug(graph, { change_id: "", task_id: "ct-9" }, "run")).toBe("change-ct-9");
    expect(runSlug(graph, { change_id: "chg-7", run_slug: "change-ct-9" }, "run")).toBe("change-ct-9");
    expect(runSlug(graph, {}, "run")).toMatch(/^change-run-/);
  });
});

test("runNameOfBranch reads a run's own branch and no other", () => {
  expect(runNameOfBranch("codecast/change-chg-7")).toBe("change-chg-7");
  expect(runNameOfBranch("codecast/change-ct-9")).toBe("change-ct-9");
  for (const other of ["feature", "codecast/hosts", "ct-9", null, undefined]) expect(runNameOfBranch(other)).toBeNull();
});

describe("runDirName", () => {
  test("a run with a change takes the change's name, one with a task its task's, one with neither none", () => {
    const cwd = checkout();
    expect(runDirName(cwd, graph, { changeId: "chg-7", taskId: "ct-9" })).toBe("change-chg-7");
    expect(runDirName(cwd, graph, { taskId: "ct-9" })).toBe("change-ct-9");
    expect(runDirName(cwd, graph, {})).toBeNull();
  });

  test("a run started as change-ct-9 resumes there once its change has an id: its checkpoint says so", () => {
    const cwd = checkout();
    checkpoint(cwd, "change-ct-9", "run_1");
    frozen(cwd, "change-chg-7", { change: "chg-7" });
    expect(runDirName(cwd, graph, { runId: "run_1", changeId: "chg-7", taskId: "ct-9" })).toBe("change-ct-9");
  });

  test("a new run of a change goes where the change was frozen, by its id or by the branch it is on", () => {
    const cwd = checkout();
    frozen(cwd, "change-ct-9", { change: "chg-7" });
    expect(runDirName(cwd, graph, { runId: "run_2", changeId: "chg-7" })).toBe("change-ct-9");
    // The server would not link the run to its change.
    expect(runDirName(cwd, graph, { runId: "run_2", taskId: "ct-44", branch: "codecast/change-ct-9" })).toBe("change-ct-9");
    // The branch a run made names it where nothing is frozen yet.
    expect(runDirName(checkout(), graph, { changeId: "chg-7", branch: "codecast/change-ct-9" })).toBe("change-ct-9");
  });

  test("a run that took a numbered folder resumes there, by its checkpoint or the change it was given; another run does not", () => {
    const cwd = checkout();
    checkpoint(cwd, "change-ct-9", "run_1");
    checkpoint(cwd, "change-ct-9-2", "run_2");
    frozen(cwd, "change-ct-9-3", { run: "run_3" });
    checkpoint(cwd, "change-ct-9-x", "run_4");
    const at = (runId: string) => runDirName(cwd, graph, { runId, taskId: "ct-9", worktree: "change-ct-9" });
    expect(["run_1", "run_2", "run_3", "run_4"].map(at)).toEqual(["change-ct-9", "change-ct-9-2", "change-ct-9-3", "change-ct-9"]);
  });
});

test("the runs that froze a change, newest first, and the name an earlier run left a branch or the checkout", () => {
  const cwd = checkout();
  frozen(cwd, "change-ct-9", { change: "chg-7", branch: "feature" });
  frozen(cwd, "change-chg-7", { change: "chg-7", branch: "feature" });
  // Two freezes in one millisecond sort either way, so the older is dated.
  const old = path.join(lineRunDir(cwd, "change-ct-9"), "change.json");
  fs.writeFileSync(old, JSON.stringify({ ...JSON.parse(fs.readFileSync(old, "utf-8")), frozen_at: 1 }));
  expect(frozenRunsOf(cwd, "chg-7")).toEqual(["change-chg-7", "change-ct-9"]);
  expect(earlierRunName(cwd, { branch: "feature" })).toBe("change-chg-7");
  expect(earlierRunName(cwd, { branch: "other" })).toBeNull();
  expect(earlierRunName(cwd, { checkout: true })).toBeNull();
  frozen(cwd, "change-chg-8", { change: "chg-8", source: "checkout" });
  expect(earlierRunName(cwd, { checkout: true })).toBe("change-chg-8");
});

test("flowRunName: the change's kept worktree, then its branch's name, then its id; the task's when the run has no change", () => {
  const top = checkout();
  const change = { short_id: "chg-7", branch: "codecast/change-ct-9", worktree: "change-ct-4" };
  expect(flowRunName(graph, { top, change })).toBe("change-ct-9");
  frozen(top, "change-ct-4");
  expect(flowRunName(graph, { top, change })).toBe("change-ct-4");
  // Another flow's worktree is not this one's.
  expect(flowRunName({ name: "ship" }, { top, change: { ...change, branch: "feature" } })).toBe("ship-chg-7");
  expect(flowRunName(graph, { top, change: null, task: "ct-501" })).toBe("change-ct-501");
});
