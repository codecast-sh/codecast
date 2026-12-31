import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "fs";
import { dir, installSchedulerHarness, makeScheduler, spawnTask } from "./test-helpers/taskSchedulerHarness.js";
import { type IsolatedCodecastDir, isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { agentTempDir } from "./tempFiles.js";
import * as spawnModule from "./delivery/spawnAgentTmux.js";
import * as tmux from "./tmux.js";
import * as runLaunch from "./triggerRunLaunch.js";
import * as liveGate from "./ccLiveGate.js";
import { resumePinOf } from "./profileShared.js";

// The server keeps a parked run's session id on the trigger until the run is alive, so a launch that fails (an account
// signed out, no pane) is resumed again by the next claim. The daemon says "alive" with the first lease renewal.
installSchedulerHarness();
let home: IsolatedCodecastDir;
beforeEach(() => { home = isolateCodecastDir("parked-lease-"); });
// The run writes its prompt and script in the run folder, named by the task id.
afterEach(() => { for (const ext of ["txt", "sh"]) fs.rmSync(`${agentTempDir("tasks")}/codecast-task-task-parked-lease.${ext}`, { force: true }); home.restore(); });

const PARKED = "11111111-2222-3333-4444-555555555555";

async function fire(shape: Record<string, unknown>, paneFails = false, onRenew?: (scheduler: any) => void, account?: Record<string, unknown>, register?: () => Promise<string>) {
  const task = { ...spawnTask("task-parked-lease", dir), mode: "apply", ...shape };
  const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => t });
  const renewed: string[] = [];
  if (register) (scheduler as any).registerRun = register;
  scheduler.syncService.renewTaskLease = async (id: string) => { renewed.push(id); onRenew?.(scheduler); return true; };
  const real = runLaunch.prepareRunLaunch;
  // The account stands in for what the real launch resolves on this machine, so the pin is kept from it: no test depends on
  // the profiles or accounts of the home it runs in.
  const prepared = account
    ? spyOn(runLaunch, "prepareRunLaunch").mockImplementation(async (task: any, ...rest) => ({ ...(await real({ ...task, claude_profile: undefined, cc_account: undefined }, ...rest)), account } as any))
    : null;
  const has = spyOn(tmux, "hasTmux").mockReturnValue(true);
  const pane = spyOn(spawnModule, "spawnAgentTmux").mockResolvedValue((paneFails ? { ok: false, reason: "no pane" } : { ok: true }) as any);
  try {
    await scheduler.executeTask(task);
    var spawned = pane.mock.calls.map((c) => c[0] as { ccAccount?: string });
  } finally {
    prepared?.mockRestore();
    pane.mockRestore();
    has.mockRestore();
    scheduler.stop?.();
  }
  return { renewed, calls, task, spawned };
}

describe("the first beat of a resumed parked run", () => {
  it("renews the lease as soon as the pane is open, which tells the server the session id was taken", async () => {
    const f = await fire({ parked_run_session_uuid: PARKED });
    expect(f.renewed).toEqual([f.task._id]);
  });

  it("is sent once the run is tracked, because a daemon stopped in between would leave a live pane nothing watches", async () => {
    const tracked: boolean[] = [];
    const f = await fire({ parked_run_session_uuid: PARKED }, false, (scheduler) => tracked.push(scheduler.running.has("task-parked-lease")));
    expect(f.renewed).toHaveLength(1);
    expect(tracked).toEqual([true]);
  });

  it("is not sent when the pane does not open, so the server still holds the session id for the next claim", async () => {
    const f = await fire({ parked_run_session_uuid: PARKED }, true);
    expect(f.renewed).toEqual([]);
    expect(f.calls.failed).toHaveLength(1);
  });

  it("is left to the ordinary beat for a run that is not a resume", async () => {
    expect((await fire({})).renewed).toEqual([]);
  });
});

describe("the pane of a run pinned to an account", () => {
  const pinned = { prefix: "", pinned: "account work", account: "work" };

  it("is tagged with the account at spawn, so the next reconcile of live sessions keeps the named entry", async () => {
    expect((await fire({}, false, undefined, pinned)).spawned.map((r) => r.ccAccount)).toEqual(["work"]);
  });

  it("is remembered under its conversation once registered, so a resume that cannot read the server keeps it a trigger's", async () => {
    await fire({ cc_account: "work" }, false, undefined, pinned, async () => "conv-run");
    const down = { pinForResume: async () => null, getProjectInfo: async () => { throw new Error("down"); } } as never;
    expect(await resumePinOf(down, "conv-run")).toEqual({ cc_account: "work", cc_pin_fixed: true });
    // a pooled copy launches through the shared store, whose name is no account a resume could look for
    await fire({ cc_account: "pool-copy" }, false, undefined, { prefix: "", pinned: "account pool-copy", account: "+fleet" }, async () => "conv-pooled");
    expect(await resumePinOf(down, "conv-pooled")).toEqual({ cc_account: "pool-copy", cc_pin_fixed: true });
    await fire({}, false, undefined, undefined, async () => "conv-free");
    expect(await resumePinOf(down, "conv-free")).toBeNull();
  });

  it("is remembered as a profile when the trigger pins one, and never as an account of that name", async () => {
    await fire({ claude_profile: "claude-go" }, false, undefined, { prefix: "", pinned: "profile claude-go", account: null }, async () => "conv-profile");
    const down = { pinForResume: async () => null, getProjectInfo: async () => { throw new Error("down"); } } as never;
    expect(await resumePinOf(down, "conv-profile")).toBeNull();
    const { conversationClaudeProfile } = await import("./claudeProfileLaunch.js");
    expect(await conversationClaudeProfile(down, "conv-profile")).toEqual({ id: "claude-go" });
  });

  it("is marked live for the OAuth refresh gate under that account, and not when it holds none", async () => {
    const mark = spyOn(liveGate, "markClaudeSessionLive").mockImplementation(() => {});
    try {
      await fire({}, false, undefined, pinned);
      expect(mark.mock.calls.map((c) => c[1])).toEqual(["work"]);
      mark.mockClear();
      await fire({});
      expect(mark).not.toHaveBeenCalled();
    } finally {
      mark.mockRestore();
    }
  });

  it("is tagged with none when the run holds no pin", async () => {
    expect((await fire({})).spawned.map((r) => r.ccAccount)).toEqual([undefined]);
  });
});
