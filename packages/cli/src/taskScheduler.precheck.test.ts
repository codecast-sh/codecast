import { describe, it, expect } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import { governor } from "./loadGovernor.js";
import { deviceId } from "./remote/device.js";
import { runTriggerPrecheck } from "./precheckRunner.js";
import { TRIGGER_ENV, triggerPrecheckPassed } from "@codecast/shared/contracts";
import { dir, installSchedulerHarness, makeScheduler, spawnTask } from "./test-helpers/taskSchedulerHarness.js";

installSchedulerHarness();

// `cast trigger add --precheck`: the gate decides whether a firing spends a
// session at all. A refused firing must spawn nothing, inject nothing, and
// leave a skip record — the only trace that the trigger fired.
describe("precheck gate", () => {
  const injectTask = (precheck: string, extra: Record<string, any> = {}) => ({
    ...spawnTask("t1"),
    originating_conversation_id: "conv123",
    schedule_type: "recurring",
    precheck,
    ...extra,
  });

  it("at over, checks watches on the first poll and wakes only on a positive check", async () => {
    const watch = { watch: true, interval_ms: 60_000, run_at: Date.now() - 1 };
    const tasks = [injectTask("exit 0", watch), injectTask("exit 1", { ...watch, _id: "quiet" }),
      injectTask("exit 0", { ...watch, _id: "no watch", watch: false }),
      injectTask("exit 0", { ...watch, _id: "retry that checks again", retry_count: 1 }),
      // Each of these would start a fresh session without running its check.
      ...[{ precheck: " " }, { requested_run_source: "manual" }, { retry_count: 1 }, { parked_run_session_uuid: "parked" }]
        .map((edit, i) => injectTask("exit 0", { ...watch, _id: String(i), originating_conversation_id: undefined, ...edit }))];
    const { scheduler, calls } = makeScheduler(tasks, { claimResult: (t) => t });
    const before = governor.level;
    try {
      governor.level = "over";
      await scheduler.poll();
    } finally {
      governor.level = before;
    }
    expect(calls.claimed).toEqual(["t1", "quiet"]);
    expect(calls.injected).toEqual(["conv123"]);
    expect(calls.skipped.map((skip) => skip.taskId)).toEqual(["quiet"]);
  });

  it("at over, a retry into a session starts only when its check will not run again", async () => {
    const retry = { retry_count: 1, run_at: Date.now() - 1 };
    const { scheduler, calls } = makeScheduler([injectTask("exit 1", retry),
      ...["changes", "state"].map((precheck_mode) => injectTask("exit 1", { ...retry, _id: precheck_mode, precheck_mode }))], { claimResult: (t) => t });
    const before = governor.level;
    try {
      governor.level = "over";
      await scheduler.poll();
    } finally {
      governor.level = before;
    }
    expect(calls.claimed).toEqual(["changes", "state"]);
    expect(calls.injected).toHaveLength(2);
    expect(calls.skipped).toEqual([]);
  });

  it("messages to sessions and other runs hold separate starting places, so neither keeps the other waiting", async () => {
    const message = (i: number) => ({ ...spawnTask(`message${i}`), originating_conversation_id: "conv123", schedule_type: "once" });
    const check = (i: number) => injectTask("exit 1", { _id: `check${i}` });
    for (const [kind, first, other] of [["check", message, check], ["message", check, message]] as const) {
      const { scheduler, calls } = makeScheduler([...Array.from({ length: 8 }, (_, i) => first(i + 1)), other(0)], { claimResult: (t) => t });
      await scheduler.poll();
      expect(calls.claimed).toContain(`${kind}0`);
      expect(calls.claimed).toHaveLength(7);
    }
  });

  it("the command knows its trigger, and not one the daemon was started under", async () => {
    const out = path.join(dir, "trigger.txt");
    process.env[TRIGGER_ENV] = "tr-1";
    try {
      const gate = `echo "[$${TRIGGER_ENV}]" >> ${out}`;
      const { scheduler } = makeScheduler([injectTask(gate, { short_id: "tr-9" }), injectTask(gate, { _id: "older" })], { claimResult: (t) => t });
      await scheduler.poll();
    } finally {
      delete process.env[TRIGGER_ENV];
    }
    expect(fs.readFileSync(out, "utf8").trim().split("\n").sort()).toEqual(["[]", "[tr-9]"]);
  });

  it("exit 0 lets the run proceed and records no skip", async () => {
    const { scheduler, calls } = makeScheduler([injectTask("exit 0")], { claimResult: (t) => t });
    await scheduler.poll();
    expect(calls.injected).toEqual(["conv123"]);
    expect(calls.completed).toEqual(["t1"]);
    expect(calls.skipped).toEqual([]);
  });

  it("a non-zero exit skips the run: nothing injected, nothing failed, a skip recorded", async () => {
    const { scheduler, calls } = makeScheduler([injectTask("exit 3")], { claimResult: (t) => t });
    await scheduler.poll();
    expect(calls.claimed).toEqual(["t1"]);
    expect(calls.injected).toEqual([]);
    expect(calls.completed).toEqual([]);
    // A skip is not a failure: retrying it would just re-run the same gate.
    expect(calls.failed).toEqual([]);
    expect(calls.skipped).toHaveLength(1);
    expect(calls.skipped[0]).toMatchObject({ taskId: "t1", command: "exit 3", exitCode: 3, timedOut: false });
    expect(calls.skipped[0].reason).toBe("precheck exited 3");
  });

  it("gates a spawn run too — the tmux spawn is never reached", async () => {
    const task = { ...spawnTask("t1", dir), schedule_type: "recurring", precheck: "exit 1" };
    const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => t });
    await scheduler.executeTask(task);
    expect(calls.skipped).toHaveLength(1);
    expect(calls.failed).toEqual([]);
  });

  it("a changes gate records its output, wakes when it differs and hands the new output to the run", async () => {
    const out = path.join(dir, "watched");
    fs.writeFileSync(out, "pr 1\n");
    const task = injectTask(`cat ${out}`, { precheck_mode: "changes" });
    const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => t });
    await scheduler.executeTask(task);
    expect(calls.skipped.map((s) => s.reason)).toEqual(["precheck output recorded; the next change wakes it"]);
    await scheduler.executeTask(task);
    expect(calls.skipped.map((s) => s.reason).at(-1)).toBe("precheck output unchanged");
    expect(calls.injected).toEqual([]);
    fs.writeFileSync(out, "pr 1\npr 2\n");
    await scheduler.executeTask(task);
    expect(calls.injected).toEqual(["conv123"]);
    expect(calls.prompts[0]).toContain("pr 2");
    expect(calls.prompts[0]).toContain("What this trigger's precheck reported when it woke this run");
    // The next firing compares against what woke this one.
    await scheduler.executeTask(task);
    expect(calls.skipped.map((s) => s.reason).at(-1)).toBe("precheck output unchanged");
  }, 60_000);

  it("a state gate reads its previous state, keeps the new one either way and wakes on its own verdict", async () => {
    // Wakes on its third firing, counting in its state.
    const script = `n=$(printf %s "$CAST_PRECHECK_STATE" | sed 's/[^0-9]//g'); n=$((\${n:-0}+1)); if [ $n -ge 3 ]; then printf '{"wake":true,"state":%d,"message":"fired %d"}' $n $n; else printf '{"wake":false,"state":%d}' $n; fi`;
    const task: any = injectTask(script, { precheck_mode: "state" });
    const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => t });
    await scheduler.executeTask(task);
    expect(task.precheck_state).toBe("1");
    await scheduler.executeTask(task);
    expect(task.precheck_state).toBe("2");
    expect(calls.skipped.map((s) => s.reason)).toEqual(["precheck said not yet", "precheck said not yet"]);
    await scheduler.executeTask(task);
    expect(task.precheck_state).toBe("3");
    expect(calls.injected).toEqual(["conv123"]);
    expect(calls.prompts[0]).toContain("fired 3");
  }, 60_000);

  it("a run the gate did not wake carries no message from an earlier one", async () => {
    // Woken at 9:00 with a message; at 10:00 a person presses Run now.
    const task: any = injectTask("exit 0", { precheck_mode: "changes", precheck_message: "PR #12 opened" });
    const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => ({ ...t, last_run_source: "manual", precheck_message: undefined }) });
    await scheduler.executeTask(task);
    expect(calls.injected).toEqual(["conv123"]);
    expect(calls.prompts[0]).not.toContain("PR #12 opened");
  }, 60_000);

  it("the retry of a run its gate woke runs ungated and keeps the message it was woken with", async () => {
    // Woken by PR #9, the run failed; the gate already holds PR #9's output,
    // so asking it again would say "unchanged" and PR #9 would never run.
    const task: any = injectTask("exit 0", { precheck_mode: "changes", precheck_state: "sha256:pr9", retry_count: 1, precheck_message: "PR #9 opened" });
    const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => t });
    await scheduler.executeTask(task);
    expect(calls.skipped).toEqual([]);
    expect(calls.injected).toEqual(["conv123"]);
    expect(calls.prompts[0]).toContain("PR #9 opened");
  }, 60_000);

  it("a state gate that prints no verdict skips and keeps its state", async () => {
    const task: any = injectTask("echo hello", { precheck_mode: "state", precheck_state: "7" });
    const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => t });
    await scheduler.executeTask(task);
    expect(calls.skipped[0].reason).toContain("printed no");
    expect(task.precheck_state).toBe("7");
  }, 60_000);

  it("a precheck that never answers skips the run rather than stalling the trigger", async () => {
    // The scheduler's gate is the 60s production timeout, so drive the runner
    // it calls with a short one — the contract under test is that a timeout
    // fails closed, which is what turns into a skip above.
    const started = Date.now();
    const result = await runTriggerPrecheck({ command: "sleep 30", cwd: dir, timeoutMs: 300 });
    expect(result.timedOut).toBe(true);
    expect(triggerPrecheckPassed(result)).toBe(false);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("uses the claimed manual source even when the due row says recurring", async () => {
    const marker = path.join(dir, "precheck-ran");
    const task = injectTask(`touch '${marker}'; exit 1`, { project_path: dir, last_run_source: "recurring" });
    const { scheduler, calls } = makeScheduler([task], { claimResult: t => ({ ...t, last_run_source: "manual" }) });
    await scheduler.poll();
    expect(fs.existsSync(marker)).toBe(false);
    expect(calls.injected).toEqual(["conv123"]);
    expect(calls.skipped).toEqual([]);
  });

  it.each(["recurring", "scheduled"])("a %s claim after a manual run applies the gate again", async source => {
    const task = injectTask("exit 1", { project_path: dir, last_run_source: "manual" });
    const { scheduler, calls } = makeScheduler([task], { claimResult: t => ({ ...t, last_run_source: source }) });
    await scheduler.poll();
    expect(calls.injected).toEqual([]);
    expect(calls.skipped).toHaveLength(1);
    expect(calls.skipped[0].source).toBe(source);
  });

  it("a server without firing stamps derives the source from the schedule, never the old row", async () => {
    const task = injectTask("exit 1", { project_path: dir, last_run_source: "manual" });
    const { scheduler, calls } = makeScheduler([task], { claimResult: ({ last_run_source: _old, ...t }) => ({ ...t, status: "running" }) });
    await scheduler.poll();
    expect(calls.skipped[0].source).toBe("recurring");
    expect(calls.injected).toEqual([]);
  });

  it("an event trigger ignores the precheck — the webhook already is the evidence", async () => {
    const task = injectTask("exit 1", { schedule_type: "event" });
    const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => t });
    await scheduler.poll();
    expect(calls.skipped).toEqual([]);
    expect(calls.injected).toEqual(["conv123"]);
  });

  it("leaves the firing due when the named directory is not here, rather than answering about $HOME or running ungated", async () => {
    const task = injectTask("exit 1", { project_path: path.join(dir, "vanished") });
    const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => t });
    await scheduler.poll();
    expect([calls.claimed, calls.injected]).toEqual([[], []]);
  });

  // tr-18247 (2026-12-10): bound to the eval Mac mini but carrying the Linux
  // session's /home/ubuntu, its "exit 1" gate never ran and every firing woke Ops.
  it("leaves a bound watch due when its directory is missing so the server can alert", async () => {
    const task = injectTask("exit 0", { watch: true, project_path: path.join(dir, "vanished"), created_device_id: deviceId() });
    const { scheduler, calls } = makeScheduler([task]);
    await scheduler.poll();
    expect(calls.claimed).toEqual([]);
  });

  it("a trigger bound to this device whose directory is missing here skips and says why, never runs ungated", async () => {
    const task = injectTask("exit 0", { project_path: path.join(dir, "vanished"), created_device_id: deviceId() });
    const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => t });
    await scheduler.poll();
    expect(calls.claimed).toEqual(["t1"]);
    expect(calls.injected).toEqual([]);
    expect(calls.skipped).toHaveLength(1);
    expect(calls.skipped[0].reason).toContain(`${path.join(dir, "vanished")} does not exist on this device`);
  });

  it("a trigger with no precheck runs exactly as before", async () => {
    const task = { ...spawnTask("t1"), originating_conversation_id: "conv123" };
    const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => t });
    await scheduler.poll();
    expect(calls.skipped).toEqual([]);
    expect(calls.injected).toEqual(["conv123"]);
  });
});
