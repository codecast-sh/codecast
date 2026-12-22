import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { dir, installSchedulerHarness, makeScheduler, spawnTask } from "./test-helpers/taskSchedulerHarness.js";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";

// A spawned run whose agent or account pin this machine cannot honor fails on the trigger's log, before anything is
// written or started. The pin is a choice about who pays: no other account carries the run.
installSchedulerHarness();

const promptFile = (id: string) => `/tmp/codecast-task-${id.slice(-6)}.txt`;

describe("a run that cannot launch as its trigger asks", () => {
  it("fails a pinned account the machine does not have, and starts nothing", async () => {
    pointCodecastDir(fs.mkdtempSync(path.join(os.tmpdir(), "pins-")));
    const task = { ...spawnTask("task-pin-gone", dir), agent_type: "claude", cc_account: "gone" };
    const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => t });
    await scheduler.poll();
    expect(calls.failed).toHaveLength(1);
    expect(calls.failed[0].error).toContain('no saved account named "gone"');
    expect(calls.failed[0].error).toContain("a pin is a choice about who pays");
    expect(scheduler.running.size).toBe(0);
    expect(fs.existsSync(promptFile(task._id))).toBe(false);
  });

  it("fails a provider profile the machine does not have", async () => {
    pointCodecastDir(fs.mkdtempSync(path.join(os.tmpdir(), "pins-")));
    const task = { ...spawnTask("task-profile-gone", dir), agent_type: "claude", claude_profile: "pin-test-absent" };
    const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => t });
    await scheduler.poll();
    expect(calls.failed[0].error).toContain('"pin-test-absent" is not on this machine');
    expect(calls.failed[0].error).toContain("who pays");
    expect(fs.existsSync(promptFile(task._id))).toBe(false);
  });

  it("launches the claimed row: a pin set between the poll and the claim is the one that holds", async () => {
    pointCodecastDir(fs.mkdtempSync(path.join(os.tmpdir(), "pins-")));
    const polled = { ...spawnTask("task-pin-late", dir), agent_type: "claude" };
    const { scheduler, calls } = makeScheduler([polled], { claimResult: (t) => ({ ...t, cc_account: "set-after-the-poll" }) });
    await scheduler.poll();
    expect(calls.failed).toHaveLength(1);
    expect(calls.failed[0].error).toContain('no saved account named "set-after-the-poll"');
    expect(fs.existsSync(promptFile(polled._id))).toBe(false);
  });

  it("fails an account pinned on an agent that cannot take one", async () => {
    const task = { ...spawnTask("task-codex-pin", dir), agent_type: "codex", cc_account: "work" };
    const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => t });
    await scheduler.poll();
    expect(calls.failed[0].error).toContain("codex runs take no Claude account");
  });

  it("fails a client that is not installed here", async () => {
    const proc = await import("./proc.js");
    const which = spyOn(proc, "whichBin").mockReturnValue(null);
    try {
      const task = { ...spawnTask("task-no-opencode", dir), agent_type: "opencode" };
      const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => t });
      await scheduler.poll();
      expect(calls.failed[0].error).toContain("opencode is not installed on this machine");
      expect(fs.existsSync(promptFile(task._id))).toBe(false);
    } finally {
      which.mockRestore();
    }
  });

  it("fails a read-only run of a client with no fence", async () => {
    const task = { ...spawnTask("task-cursor-safe", dir), agent_type: "cursor", mode: "propose" };
    const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => t });
    await scheduler.poll();
    expect(calls.failed[0].error).toContain("cannot be fenced read-only");
  });
});
