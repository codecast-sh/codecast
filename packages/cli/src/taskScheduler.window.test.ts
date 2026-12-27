import { expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { agentTempDir } from "./tempFiles.js";
import * as spawnModule from "./delivery/spawnAgentTmux.js";
import { dir, installSchedulerHarness, makeScheduler, spawnTask } from "./test-helpers/taskSchedulerHarness.js";

installSchedulerHarness();

// The second run used to end the first one's window, and to write its prompt over the first one's.
test("two triggers whose ids end alike run side by side", async () => {
  const ids = ["agent_tasks_first_abc123", "agent_tasks_second_abc123"];
  const tmux = (...args: string[]) => execFileSync("tmux", ["-S", path.join(dir, "s"), "-f", "/dev/null", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  // The daemon names a session's own server with -L; this test's one server stands for all of them.
  const oneServer = async (args: string[]) => {
    if (args[0] === "-L") throw new Error("no server running");
    return { stdout: tmux(...args), stderr: "" };
  };
  const real = spawnModule.spawnAgentTmux;
  const pane = spyOn(spawnModule, "spawnAgentTmux").mockImplementation((req, deps) => real({ ...req, command: "sleep 60" }, { ...deps, memoryError: undefined, tmux: oneServer as any }));
  const { scheduler } = makeScheduler([], { claimResult: (t) => t }) as any;
  try {
    for (const id of ids) {
      const task = { ...spawnTask(id, dir), prompt: `work of ${id}` };
      scheduler.syncService.claimTask = async () => task;
      await scheduler.executeTask(task);
    }
    expect(tmux("list-sessions", "-F", "#{session_name}").trim().split("\n").sort()).toEqual(ids.map((id) => `ct-claude-${id}`).sort());
    const runDir = agentTempDir("tasks");
    for (const id of ids) for (const [ext, mode] of [["txt", 0o600], ["sh", 0o700]] as const) expect(fs.statSync(path.join(runDir, `codecast-task-${id}.${ext}`)).mode & 0o777).toBe(mode);
    for (const id of ids) expect(fs.readFileSync(path.join(runDir, `codecast-task-${id}.txt`), "utf8")).toContain(`work of ${id}`);
  } finally {
    pane.mockRestore();
    scheduler.stop();
    try { tmux("kill-server"); } catch { /* never started */ }
    for (const id of ids) for (const ext of ["txt", "sh"]) fs.rmSync(path.join(agentTempDir("tasks"), `codecast-task-${id}.${ext}`), { force: true });
  }
}, 30_000);
