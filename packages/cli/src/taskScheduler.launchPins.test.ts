import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { dir, installSchedulerHarness, makeScheduler, spawnTask } from "./test-helpers/taskSchedulerHarness.js";
import { type IsolatedCodecastDir, isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { agentTempDir } from "./tempFiles.js";
import { claudeProfileDirsPersisted } from "./claudeConfigDirs.js";

// A spawned run whose agent or account pin this machine cannot honor fails on the trigger's log, before anything is
// written or started. The pin is a choice about who pays: no other account carries the run.
installSchedulerHarness();
// The profile registry writes its file after the call that asked, so the folder is removed once that write has landed.
let home: IsolatedCodecastDir;
beforeEach(() => { home = isolateCodecastDir("pins-"); });
afterEach(async () => { await claudeProfileDirsPersisted(); home.restore(); });

const promptFile = (id: string) => `${agentTempDir("tasks")}/codecast-task-${id}.txt`;

describe("a run that cannot launch as its trigger asks", () => {
  it("fails a pinned account the machine does not have, and starts nothing", async () => {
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
    const task = { ...spawnTask("task-profile-gone", dir), agent_type: "claude", claude_profile: "pin-test-absent" };
    const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => t });
    await scheduler.poll();
    expect(calls.failed[0].error).toContain('"pin-test-absent" is not on this machine');
    expect(calls.failed[0].error).toContain("who pays");
    expect(fs.existsSync(promptFile(task._id))).toBe(false);
  });

  it("launches the claimed row: a pin set between the poll and the claim is the one that holds", async () => {
    const polled = { ...spawnTask("task-pin-late", dir), agent_type: "claude" };
    const { scheduler, calls } = makeScheduler([polled], { claimResult: (t) => ({ ...t, cc_account: "set-after-the-poll" }) });
    await scheduler.poll();
    expect(calls.failed).toHaveLength(1);
    expect(calls.failed[0].error).toContain('no saved account named "set-after-the-poll"');
    expect(fs.existsSync(promptFile(polled._id))).toBe(false);
  });

  it("fails an OpenCode profile the machine does not have, and starts nothing", async () => {
    const proc = await import("./proc.js");
    const which = spyOn(proc, "whichBin").mockReturnValue("/bin/opencode");
    try {
      const task = { ...spawnTask("task-oc-gone", dir), agent_type: "opencode", opencode_profile: "pin-test-absent" };
      const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => t });
      await scheduler.poll();
      expect(calls.failed).toHaveLength(1);
      expect(calls.failed[0].error).toContain('OpenCode profile "pin-test-absent" is not on this machine');
      expect(calls.failed[0].error).toContain("who pays");
      expect(scheduler.running.size).toBe(0);
      expect(fs.existsSync(promptFile(task._id))).toBe(false);
    } finally {
      which.mockRestore();
    }
  });

  it("fails a Codex profile the machine does not have, and starts no pane and no thread on the machine's own login", async () => {
    const task = { ...spawnTask("task-codex-profile", dir), agent_type: "codex", codex_profile: "pin-test-absent" };
    const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => t });
    await scheduler.poll();
    expect(calls.failed).toHaveLength(1);
    expect(calls.failed[0].error).toContain('Codex profile "pin-test-absent" is not on this machine');
    expect(scheduler.running.size).toBe(0);
    expect(fs.existsSync(promptFile(task._id))).toBe(false);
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

  it("takes a pin off the claimed row only: one removed between the poll and the claim is not used", async () => {
    const polled = { ...spawnTask("task-pin-removed", dir), agent_type: "claude", cc_account: "removed-after-the-poll" };
    const { scheduler, calls } = makeScheduler([polled], { claimResult: ({ cc_account: _gone, ...t }) => ({ ...t, claude_profile: "pin-test-absent" }) });
    await scheduler.poll();
    expect(calls.failed).toHaveLength(1);
    expect(calls.failed[0].error).toContain('"pin-test-absent" is not on this machine');
    expect(calls.failed[0].error).not.toContain("removed-after-the-poll");
  });

  it("does not start a run whose definition cannot be read, and fails it so the usual retry applies", async () => {
    const task = { ...spawnTask("task-def-unread", dir), agent_type: "claude", agent_definition: "auditor", mode: "propose" };
    const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => t, definition: async () => { throw new Error("offline"); } });
    await scheduler.poll();
    expect(calls.failed).toHaveLength(1);
    expect(calls.failed[0].error).toContain('could not read agent definition "auditor" (offline)');
    expect(calls.failed[0].error).toContain("did not start without it");
    expect(scheduler.running.size).toBe(0);
    expect(fs.existsSync(promptFile(task._id))).toBe(false);
  });

  it("fails a run whose definition is gone, naming the way out", async () => {
    const task = { ...spawnTask("task-def-gone", dir), agent_type: "claude", agent_definition: "auditor" };
    const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => t, definition: async () => null });
    await scheduler.poll();
    expect(calls.failed[0].error).toContain('agent definition "auditor" no longer exists');
    expect(calls.failed[0].error).toContain("cast trigger update");
    expect(fs.existsSync(promptFile(task._id))).toBe(false);
  });
});
