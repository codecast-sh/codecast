import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "fs";
import { dir, installSchedulerHarness, makeScheduler, spawnTask } from "./test-helpers/taskSchedulerHarness.js";
import { type IsolatedCodecastDir, isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { agentTempDir } from "./tempFiles.js";
import { buildRunLaunch } from "./triggerRunLaunch.js";

// A read-only trigger runs fenced or does not run. Every launch of a stored trigger goes through the scheduler's one
// firing (a first launch, the resume of a parked run, a retry after a failure, a run now and a catch-up of a firing
// that came due while the machine was off differ only in the row the claim returns), so each shape of row is fired
// here, and the reason lands on the trigger's own log (failTaskRun) with nothing started.
installSchedulerHarness();
let home: IsolatedCodecastDir;
beforeEach(() => { home = isolateCodecastDir("fence-"); });
afterEach(() => home.restore());

const promptFile = (id: string) => `${agentTempDir("tasks")}/codecast-task-${id}.txt`;
const readOnlyDefinition = { name: "auditor", mode: "propose" };

const firings: Array<[string, Record<string, unknown>]> = [
  ["a first launch", {}],
  ["the resume of a parked run", { parked_run_session_uuid: "11111111-2222-3333-4444-555555555555" }],
  ["a retry after a failed firing", { retry_count: 2, last_error: "tmux is not installed" }],
  ["a run now", { run_now: true }],
  ["a catch-up of a firing that came due while the machine was off", { run_at: Date.now() - 3 * 86_400_000 }],
];

describe("a stored read-only trigger the client cannot fence", () => {
  for (const [name, shape] of firings) {
    for (const agent_type of ["Codex", "CODEX", " codex "]) {
      it(`does not run as codex when its agent is stored as ${JSON.stringify(agent_type)}: ${name}`, async () => {
        const task = { ...spawnTask("task-fence-case", dir), agent_type, mode: "propose", ...shape };
        const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => t });
        await scheduler.poll();
        expect(calls.failed).toHaveLength(1);
        expect(calls.failed[0].error).toContain("cannot be fenced read-only");
        expect(scheduler.running.size).toBe(0);
        expect(fs.existsSync(promptFile(task._id))).toBe(false);
      });
    }

    it(`does not run a codex trigger whose definition became read-only after it was armed: ${name}`, async () => {
      const task = { ...spawnTask("task-fence-def", dir), agent_type: "codex", mode: "apply", agent_definition: "auditor", ...shape };
      const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => t, definition: async () => readOnlyDefinition });
      await scheduler.poll();
      expect(calls.failed).toHaveLength(1);
      expect(calls.failed[0].error).toContain('the definition "auditor" is read-only');
      expect(scheduler.running.size).toBe(0);
    });

    it(`does not run a read-only codex trigger whose definition limits tools, which nothing says it did when armed: ${name}`, async () => {
      const task = { ...spawnTask("task-fence-tools", dir), agent_type: "codex", mode: "propose", agent_definition: "auditor", ...shape };
      const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => t, definition: async () => ({ name: "auditor", tools: ["Read"] }) });
      await scheduler.poll();
      expect(calls.failed).toHaveLength(1);
      expect(calls.failed[0].error).toContain("takes no tool allowlist");
    });
  }

  it("the same row fires fenced on claude", () => {
    for (const agent_type of ["claude", "Claude", undefined]) {
      const launch = buildRunLaunch({ agent_type, mode: "propose" }, {} as any);
      expect(launch.agent).toBe("claude");
      expect(launch.extraAgentArgs).toContain("--disallowedTools");
    }
  });

  it("the one row that keeps going is the agent stored as exactly codex and read-only when it was armed, and says it is not fenced", () => {
    const launch = buildRunLaunch({ agent_type: "codex", mode: "propose" }, {} as any);
    expect(launch.agent).toBe("codex");
    expect(launch.warnings.join(" ")).toContain("not fenced");
    // An apply-mode codex trigger never asked for a fence.
    expect(buildRunLaunch({ agent_type: "codex", mode: "apply" }, {} as any).warnings).toEqual([]);
  });
});
