// Fakes for TaskScheduler tests: a scheduler wired to an in-memory sync
// service, plus the temp directory and remote-device env each test gets.
// installSchedulerHarness() registers the per-test setup; `dir` is a live
// binding, so a test file reads the current test's directory through it.
import { beforeEach, afterEach } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { TaskScheduler, type TaskSchedulerConfig } from "../taskScheduler.js";

export let dir: string;
let savedRemoteEnv: string | undefined;

export function installSchedulerHarness(): void {
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "tasksched-"));
    savedRemoteEnv = process.env.CODECAST_REMOTE_DEVICE;
    delete process.env.CODECAST_REMOTE_DEVICE;
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    if (savedRemoteEnv === undefined) delete process.env.CODECAST_REMOTE_DEVICE;
    else process.env.CODECAST_REMOTE_DEVICE = savedRemoteEnv;
  });
}

export interface MockCalls {
  claimed: string[];
  failed: Array<{ taskId: string; error: string }>;
  injected: string[];
  completed: string[];
  /** The exact prompt each injection carried. */
  prompts: string[];
  /** Each hand-back request, with the firings it named. */
  handedBack: Array<Array<{ task_id: string; claimed_at?: number }>>;
  /** Firings the precheck gate refused, with what it reported. */
  skipped: Array<{ taskId: string; reason: string; command: string; exitCode?: number; timedOut: boolean; source?: string }>;
}

export function makeScheduler(
  dueTasks: any[],
  opts: { claimResult?: (task: any) => any; filing?: "stashed" | "killed" | null; frame?: string; runsFile?: string; definition?: (name: string) => Promise<unknown>; scheduler?: Pick<TaskSchedulerConfig, "registerRun" | "codexRunHost" | "settleCodexRun">; sync?: Record<string, unknown> } = {},
) {
  const calls: MockCalls = { claimed: [], failed: [], injected: [], completed: [], prompts: [], handedBack: [], skipped: [] };
  const byId = new Map(dueTasks.map((t) => [t._id, t]));
  const syncService = {
    getDueTasks: async () => dueTasks,
    claimTask: async (taskId: string) => {
      calls.claimed.push(taskId);
      const task = byId.get(taskId);
      // Default: halt executeTask right after the claim attempt so tests never
      // reach the tmux spawn. Tests of post-claim behavior override this.
      return opts.claimResult ? opts.claimResult(task) : null;
    },
    failTaskRun: async (taskId: string, _daemonId: string, error: string) => {
      calls.failed.push({ taskId, error });
    },
    sendMessageToSession: async (conversationId: string, prompt: string) => {
      calls.injected.push(conversationId);
      calls.prompts.push(prompt);
      return `pending-${calls.injected.length}`;
    },
    completeTaskRun: async (taskId: string) => {
      calls.completed.push(taskId);
    },
    renewTaskLease: async () => true,
    handBackFirings: async (firings: MockCalls["handedBack"][number]) => {
      calls.handedBack.push(firings);
      return firings.length;
    },
    resolveAgentDefinition: opts.definition ?? (async () => null),
    // The injection path reads the session's inbox filing to decide whether to
    // append the stashed preamble. The real one fails open (null on any error);
    // the fake must exist at all, or the read throws and the whole injection is
    // reported as a failed run.
    getSessionFiling: async () => opts.filing ?? null,
    getInjectFrame: async () => opts.frame ?? null,
    // The trigger row keeps a changes/state gate's state between firings.
    passTaskPrecheck: async (taskId: string, _daemonId: string, _gate: unknown, state?: string, message?: string) => {
      const task = byId.get(taskId);
      if (state !== undefined) task.precheck_state = state;
      task.precheck_message = message;
      return true;
    },
    skipTaskRun: async (taskId: string, _daemonId: string, result: any, reason: string, source?: string, state?: string) => {
      if (state !== undefined) byId.get(taskId).precheck_state = state;
      calls.skipped.push({
        taskId,
        reason,
        command: result.command,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        source,
      });
      return true;
    },
  };
  Object.assign(syncService, opts.sync);
  const scheduler = new TaskScheduler({
    syncService: syncService as any,
    config: {},
    log: () => {},
    runsFile: opts.runsFile ?? path.join(dir, "trigger-runs.json"),
    ...opts.scheduler,
  });
  return { scheduler: scheduler as any, calls, syncService };
}

export const spawnTask = (id: string, projectPath?: string) => ({
  _id: id,
  title: `task ${id}`,
  prompt: "do the thing",
  project_path: projectPath,
});
