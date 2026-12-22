import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { dir, installSchedulerHarness, makeScheduler, spawnTask } from "./test-helpers/taskSchedulerHarness.js";
import { type IsolatedCodecastDir, isolateCodecastDir } from "./test-helpers/codecastDir.js";
import * as spawnModule from "./delivery/spawnAgentTmux.js";
import * as tmux from "./tmux.js";

// The server keeps a parked run's session id on the trigger until the run is alive, so a launch that fails (an account
// signed out, no pane) is resumed again by the next claim. The daemon says "alive" with the first lease renewal.
installSchedulerHarness();
let home: IsolatedCodecastDir;
beforeEach(() => { home = isolateCodecastDir("parked-lease-"); });
afterEach(() => home.restore());

const PARKED = "11111111-2222-3333-4444-555555555555";

async function fire(shape: Record<string, unknown>, paneFails = false) {
  const task = { ...spawnTask("task-parked-lease", dir), mode: "apply", ...shape };
  const { scheduler, calls } = makeScheduler([task], { claimResult: (t) => t });
  const renewed: string[] = [];
  scheduler.syncService.renewTaskLease = async (id: string) => { renewed.push(id); return true; };
  const has = spyOn(tmux, "hasTmux").mockReturnValue(true);
  const pane = spyOn(spawnModule, "spawnAgentTmux").mockResolvedValue((paneFails ? { ok: false, reason: "no pane" } : { ok: true }) as any);
  try {
    await scheduler.executeTask(task);
  } finally {
    pane.mockRestore();
    has.mockRestore();
    scheduler.stop?.();
  }
  return { renewed, calls, task };
}

describe("the first beat of a resumed parked run", () => {
  it("renews the lease as soon as the pane is open, which tells the server the session id was taken", async () => {
    const f = await fire({ parked_run_session_uuid: PARKED });
    expect(f.renewed).toEqual([f.task._id]);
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
