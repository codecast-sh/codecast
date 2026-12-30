// A run with no subject (a subagent ran `cast flow run`, ct-101911) gives a `backend=subject` station to a hand of its
// own in the run's worktree, then freezes the change again: one finding no longer ends the run (ct-114124).
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { writeFrozenChange } from "./flowChange";
import { lineRunDir, runSlug, runWorkflow } from "./runner";
import { CONV, git, graphIn, origLog, server, start, useSandbox, world } from "./subjectStation.testkit";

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

describe("a run whose session is out of usage", () => {
  // `back`: the read of its row from which the session has usage again.
  const play = async (back: number, subjectLimitMs: number, on = "limit") => {
    const { root, edit } = world("bad\n");
    const tree = path.join(root, ".codecast", "worktrees", "change-ct-9");
    let reads = 0;
    const spawned = () => s.calls.some((c) => c.route === "/cli/spawn");
    const s: ReturnType<typeof server> = server(() => { if (spawned()) fs.writeFileSync(path.join(tree, "a.txt"), "good\n"); }, {
      row: (briefed) => {
        if (!briefed || spawned()) return {};
        if (++reads < back) return { work_state: "needs_input", is_live: false, agent_status: "hibernated", blocked_on: on };
        if (reads === back) edit("good\n");
        return {};
      },
    });
    const { outcome } = await start(root, undefined, { run: { subjectLimitMs } });
    expect(outcome).toBe("completed");
    expect(git(root, "show", "codecast/change-ct-9:a.txt")).toBe("good");
    return { s, spawned: spawned() };
  };

  test("the run fixes the change itself, and tells the session it need not", async () => {
    const { s, spawned } = await play(Infinity, 20);
    expect(spawned).toBe(true);
    const told = s.sent().filter((m) => /out of usage/.test(m.body));
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ to: CONV, quiet: true });
  }, 60_000);

  test("a session whose login fails has not answered: the run fixes the change itself", async () => {
    // ct-120690 and ct-121141 (2026-12-30): "OAuth token revoked" was taken for the fix, five rounds each.
    const { s, spawned } = await play(Infinity, 20, "auth");
    expect(spawned).toBe(true);
    expect(s.sent().filter((m) => /You were signed out/.test(m.body))).toHaveLength(1);
  }, 60_000);

  test("a session signed in again within the time fixes it as ever", async () => {
    expect((await play(5, 60_000, "auth")).spawned).toBe(false);
  }, 60_000);

  test("a session back within the time fixes it as ever", async () => {
    const { s, spawned } = await play(5, 60_000);
    expect(spawned).toBe(false);
    expect(s.sent().some((m) => /out of usage/.test(m.body))).toBe(false);
  }, 60_000);
});
