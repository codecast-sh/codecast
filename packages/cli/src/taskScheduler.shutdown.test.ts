import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import { cutDaemon } from "./test-helpers/cutDaemon.js";
import { dir, installSchedulerHarness, makeScheduler, spawnTask } from "./test-helpers/taskSchedulerHarness.js";

installSchedulerHarness();

// A daemon that shuts down with a trigger claimed and its precheck still going
// used to leave the trigger "running" with nobody on it until its lease lapsed,
// up to ten minutes for a one-minute watch.
describe("shutdown", () => {
  const release: Array<() => void> = [];
  afterEach(() => { for (const end of release.splice(0)) end(); });

  /** A trigger whose precheck runs until `end()`, then exits `code`. */
  const gated = (id: string, code: number, extra: Record<string, any> = {}) => {
    const began = path.join(dir, `${id}.began`);
    const go = path.join(dir, `${id}.go`);
    const end = () => { if (fs.existsSync(dir)) fs.writeFileSync(go, ""); };
    release.push(end);
    const task: any = {
      ...spawnTask(id, dir), originating_conversation_id: "conv123", schedule_type: "recurring",
      precheck: `touch ${began}; while [ ! -e ${go} ] && [ -d ${dir} ]; do sleep 0.02; done; echo seen; exit ${code}`,
      ...extra,
    };
    return { task, end, began: () => until(() => fs.existsSync(began)) };
  };
  const until = async (ready: () => boolean) => { while (!ready()) await new Promise((r) => setTimeout(r, 5)); };
  const claimResult = (t: any) => ({ ...t, firing_claimed_at: 77 });

  it("hands back a firing whose precheck is still going, and starts nothing after", async () => {
    const { task, end, began } = gated("t1", 0);
    const { scheduler, calls } = makeScheduler([task], { claimResult });
    const polled = scheduler.poll();
    await began();
    scheduler.beginShutdown();
    await scheduler.poll();
    await scheduler.handBackUnstarted();
    expect(calls.handedBack).toEqual([[{ task_id: "t1", claimed_at: 77 }]]);
    end();
    await polled;
    expect(calls.claimed).toEqual(["t1"]);
    expect(calls.injected).toEqual([]);
    expect(calls.completed).toEqual([]);
    expect(calls.failed).toEqual([]);
  });

  it("a precheck that refuses before the shutdown ends reports its skip and is not handed back", async () => {
    const { task, end, began } = gated("t1", 3);
    const { scheduler, calls } = makeScheduler([task], { claimResult });
    const polled = scheduler.poll();
    await began();
    scheduler.beginShutdown();
    end();
    await polled;
    await scheduler.handBackUnstarted();
    expect(calls.skipped.map((s) => s.exitCode)).toEqual([3]);
    expect(calls.handedBack).toEqual([]);
  });

  it("a precheck that passes before the shutdown ends goes back with its old state, so the next one still wakes", async () => {
    const { task, end, began } = gated("t1", 0, { precheck_mode: "changes", precheck_state: "sha256:old" });
    const { scheduler, calls } = makeScheduler([task], { claimResult });
    const polled = scheduler.poll();
    await began();
    scheduler.beginShutdown();
    end();
    await polled;
    await scheduler.handBackUnstarted();
    expect(task.precheck_state).toBe("sha256:old");
    expect(calls.injected).toEqual([]);
    expect(calls.handedBack).toEqual([[{ task_id: "t1", claimed_at: 77 }]]);
  });

  it("leaves a started run alone, from the moment its precheck's verdict is kept", async () => {
    const { task, end } = gated("t1", 0, { precheck_mode: "changes", precheck_state: "sha256:old" });
    const { scheduler, calls, syncService } = makeScheduler([task], { claimResult });
    let keeping = false, kept = () => {};
    syncService.passTaskPrecheck = async () => { keeping = true; await new Promise<void>((r) => { kept = r; }); return true; };
    const polled = scheduler.poll();
    end();
    await until(() => keeping);
    scheduler.beginShutdown();
    await scheduler.handBackUnstarted();
    kept();
    await polled;
    await scheduler.handBackUnstarted();
    expect(calls.handedBack).toEqual([]);
    expect(calls.injected).toEqual(["conv123"]);
    expect(calls.completed).toEqual(["t1"]);
  });

  it("keeps a live spawned run on disk for the next daemon", async () => {
    const runsFile = path.join(dir, "trigger-runs.json");
    const { scheduler, calls } = makeScheduler([], { runsFile });
    scheduler.track({ taskId: "t9", tmuxSession: "ct-test-t9", startedAt: Date.now(), maxRuntimeMs: 60_000 });
    try {
      scheduler.beginShutdown();
      await scheduler.handBackUnstarted();
      expect(calls.handedBack).toEqual([]);
      expect(JSON.parse(fs.readFileSync(runsFile, "utf8")).runs.map((r: any) => r.taskId)).toEqual(["t9"]);
    } finally {
      scheduler.stop();
    }
  });

  it("a claim answered during the shutdown runs no precheck, and one never answered is named without a time", async () => {
    const answered = gated("t1", 0), lost = gated("t2", 0);
    const { scheduler, calls, syncService } = makeScheduler([answered.task, lost.task]);
    scheduler.retryDelaysMs = [20];
    let answer = () => {};
    syncService.claimTask = (async (id: string) => {
      calls.claimed.push(id);
      if (id === "t2") throw new Error("timeout");
      await new Promise<void>((r) => { answer = r; });
      return claimResult(answered.task);
    }) as any;
    const polled = scheduler.poll();
    await until(() => calls.claimed.length === 2);
    scheduler.beginShutdown();
    answer();
    await polled;
    await scheduler.handBackUnstarted();
    expect(calls.claimed).toEqual(["t1", "t2"]);
    expect(calls.handedBack).toEqual([[{ task_id: "t1", claimed_at: 77 }, { task_id: "t2" }]]);
    expect(fs.existsSync(path.join(dir, "t1.began"))).toBe(false);
  });

  it("a hand-back the server does not answer, or refuses, never holds the shutdown up", async () => {
    const { task, began } = gated("t1", 0);
    const { scheduler, syncService } = makeScheduler([task], { claimResult });
    void scheduler.poll();
    await began();
    let asked = 0;
    syncService.handBackFirings = () => { asked++; return new Promise(() => {}); };
    const from = Date.now();
    await scheduler.handBackUnstarted(50);
    expect(Date.now() - from).toBeLessThan(1_000);
    expect(asked).toBe(1);
    syncService.handBackFirings = async () => { throw new Error("Could not find public function"); };
    await scheduler.handBackUnstarted();
  });

  it("the daemon stops claiming first and hands back before it exits", () => {
    const src = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf8");
    const shutdown = src.slice(src.indexOf("const shutdown = async () => {"), src.indexOf('process.on("SIGTERM"'));
    const at = ["taskScheduler.beginShutdown()", "await stopWorktreePools()", "await flushRetryQueueForShutdown(", "taskScheduler.handBackUnstarted()", "await firingsHandedBack", "process.exit(0)"].map((s) => shutdown.indexOf(s));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  // An update, a changed source or a remote restart ends the process without the graceful shutdown.
  it("an update's restart hands back the firing it cuts off before the process ends", async () => {
    const { task, began } = gated("t1", 0);
    const { scheduler, calls } = makeScheduler([task], { claimResult });
    void scheduler.poll();
    await began();
    const restarts: Array<[string, number]> = [];
    const restarted = Promise.withResolvers<void>();
    const daemon = await cutDaemon(["runSelfUpdate", "plannedRestart"], {
      taskSchedulerRef: scheduler, updateRun: null, daemonVersion: "1.0.0", logLifecycle: () => {},
      sendHeartbeat: async () => {}, flushRemoteLogs: async () => {}, performUpdate: async () => ({ success: true }),
      selfUpdateOutcome: async () => null, updateRequestedFile: () => path.join(dir, "requested"),
      restartDaemonProcess: (reason: string) => { restarts.push([reason, calls.handedBack.length]); restarted.resolve(); },
    });
    await daemon.runSelfUpdate("update asked for");
    await restarted.promise;
    expect(restarts).toEqual([["update asked for", 1]]);
    expect(calls.handedBack).toEqual([[{ task_id: "t1", claimed_at: 77 }]]);
    await scheduler.poll();
    expect(calls.claimed).toEqual(["t1"]);
  });

  it("a restart goes ahead when the hand-back fails or no scheduler runs yet", async () => {
    const restarts: string[] = [];
    for (const taskSchedulerRef of [null, { handBackUnstarted: async () => { throw new Error("no"); } }]) {
      const daemon = await cutDaemon(["plannedRestart"], { taskSchedulerRef, restartDaemonProcess: (reason: string) => { restarts.push(reason); } });
      await daemon.plannedRestart("again").catch(() => {});
    }
    expect(restarts).toEqual(["again", "again"]);
  });

  it("a restart for stalled timers waits for nothing", async () => {
    const restarts: unknown[][] = [];
    const daemon = await cutDaemon(["selfHealIfTimersStalled"], {
      lastEventLoopTick: 0, lastEventLoopTickMono: -1e9, selfHealing: false, SELF_HEAL_TICK_STALE_MS: 1, shouldSelfHeal: () => true,
      log: () => {}, logLifecycle: () => {}, restartDaemonProcess: (...args: unknown[]) => { restarts.push(args); },
      taskSchedulerRef: { handBackUnstarted: () => { throw new Error("asked"); } },
    });
    daemon.selfHealIfTimersStalled("watcher");
    expect(restarts).toEqual([["event-loop timers stalled, via watcher", true]]);
  });

  it("only the planned restart and the stalled-timer one end the process for a restart", () => {
    const src = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf8");
    const callers = src.split("\n").filter((line) => /(?<!function )\brestartDaemonProcess\(/.test(line)).map((line) => line.trim());
    expect(callers).toEqual(["restartDaemonProcess(reason);", "restartDaemonProcess(`event-loop timers stalled, via ${source}`, true);"]);
  });
});
