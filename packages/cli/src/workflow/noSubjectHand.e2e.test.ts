// A run with no subject (a subagent ran `cast flow run`, ct-101911) gives a `backend=subject` station to a hand of its
// own in the run's worktree, then freezes the change again: one finding no longer ends the run (ct-114124).
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { writeFrozenChange } from "./flowChange";
import { lineRunDir, runSlug, runWorkflow } from "./runner";
import { git, graphIn, origLog, server, useSandbox, world } from "./subjectStation.testkit";

useSandbox();

describe("a run with no session behind its change", () => {
  test("a hand of the run's fixes a finding in the run's worktree, and the run goes on to done", async () => {
    const { root } = world("unused\n");
    git(root, "checkout", "-q", "-b", "feat");
    fs.writeFileSync(path.join(root, "a.txt"), "bad\n");
    git(root, "commit", "-qam", "the change");
    git(root, "checkout", "-q", "main");
    const tree = path.join(root, ".codecast", "worktrees", "change-ct-9");
    const s = server(() => fs.writeFileSync(path.join(tree, "a.txt"), "good\n"));
    const graph = graphIn(root);
    const tip = git(root, "rev-parse", "feat");
    writeFrozenChange(lineRunDir(root, runSlug(graph, { task_id: "ct-9" }, "run")), { source: "branch", base: tip, tip, branch: "feat", worktree: "change-ct-9", paths: [], shared: [], held: [] });
    console.log = () => {};
    try {
      expect(await runWorkflow(graph, { cwd: root, taskId: "ct-9", runId: "run-9", runSession: "conv_run", apiToken: "tok", convexSiteUrl: "https://convex.test", pollIntervalMs: 1 })).toBe("completed");
    } finally {
      console.log = origLog;
    }
    const spawn = s.calls.find((c) => c.route === "/cli/spawn")!.body;
    expect(spawn.prompt).toContain("error: a.txt says bad, expected good");
    expect(fs.realpathSync(spawn.project_path)).toBe(fs.realpathSync(tree));
    expect(git(root, "show", "feat:a.txt")).toBe("good");
    expect(s.sent().filter((m) => /^Check failed/.test(m.body))).toHaveLength(0);
  }, 60_000);
});
