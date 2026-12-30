import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { dir, installSchedulerHarness, makeScheduler, spawnTask } from "./test-helpers/taskSchedulerHarness.js";
import * as fs from "node:fs";
import { type IsolatedCodecastDir, isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { agentTempDir } from "./tempFiles.js";
import * as spawnModule from "./delivery/spawnAgentTmux.js";
import * as tmux from "./tmux.js";
import * as runLaunch from "./triggerRunLaunch.js";

// The firing is the claimed row. A key the claim leaves out (an undefined key is not sent over the wire) is a key the
// owner has taken off or the server has dropped, and the polled copy's value of it must not reach the launch.
installSchedulerHarness();
let home: IsolatedCodecastDir;
beforeEach(() => { home = isolateCodecastDir("claimed-"); });
// Each run writes its prompt and script in the run folder, named by the task id.
const written = new Set<string>();
afterEach(() => {
  for (const id of written) for (const ext of ["txt", "sh"]) fs.rmSync(`${agentTempDir("tasks")}/codecast-task-${id}.${ext}`, { force: true });
  home.restore();
  written.clear();
});

const PARKED = "11111111-2222-3333-4444-555555555555";
const POLLED: Record<string, unknown> = {
  parked_run_session_uuid: PARKED,
  cc_account: "polled-account",
  claude_profile: "polled-profile",
  agent_type: "codex",
  mode: "propose",
  agent_definition: "polled-definition",
};

/** Launches `polled` with a claim that answers `claimed` as the wire carries it, and returns what the launch was built from. */
async function launchOf(key: string, claimed: Record<string, unknown>, polled: any = { ...spawnTask(`task-claimed-${key}`, dir), [key]: POLLED[key] }) {
  written.add(`task-claimed-${key}`);
  const wire = JSON.parse(JSON.stringify({ ...polled, ...claimed, status: "running" }));
  const { scheduler } = makeScheduler([polled], { claimResult: () => wire });
  const seen: { task: any; args: string[]; agent: string }[] = [];
  const real = runLaunch.prepareRunLaunch;
  const prepare = spyOn(runLaunch, "prepareRunLaunch").mockImplementation(async (...a: Parameters<typeof real>) => {
    const r = await real(...a);
    seen.push({ task: a[0], args: r.launch.extraAgentArgs, agent: r.launch.agent });
    return r;
  });
  const hasTmux = spyOn(tmux, "hasTmux").mockReturnValue(true);
  const spawn = spyOn(spawnModule, "spawnAgentTmux").mockResolvedValue({ ok: false, reason: "probe" } as never);
  try { await scheduler.executeTask(polled); } finally { prepare.mockRestore(); hasTmux.mockRestore(); spawn.mockRestore(); scheduler.stop(); }
  return seen[0];
}

describe("a key the claim leaves out is not launched from the polled copy", () => {
  for (const key of Object.keys(POLLED)) {
    it(key, async () => {
      // the claim drops the key (as the server does for a parked session the owner's edit made stale) and the rest stands
      const seen = await launchOf(key, { [key]: undefined });
      expect(seen).toBeDefined();
      expect(seen.task[key]).toBeUndefined();
    });
  }

  it("a model, a precheck and an old precheck message go the same way", async () => {
    const polled = { ...spawnTask("task-claimed-rest", dir), model: "opus", schedule_type: "recurring", precheck: "exit 1", precheck_message: "old" };
    written.add(polled._id);
    const seen = await launchOf("rest", { ...polled, model: undefined, precheck: undefined, precheck_message: undefined }, polled);
    expect(seen.task).not.toHaveProperty("model");
    expect(seen.task).not.toHaveProperty("precheck");
    expect(seen.task).not.toHaveProperty("precheck_message");
  });

  it("a trigger taken out of its session and pinned since the poll starts a run of its own under the pin, and sends that session nothing", async () => {
    const polled = { ...spawnTask("task-claimed-unbound", dir), originating_conversation_id: "conv-old" };
    const wire = JSON.parse(JSON.stringify({ ...polled, originating_conversation_id: undefined, cc_account: "gone", status: "running" }));
    const { scheduler, calls } = makeScheduler([polled], { claimResult: () => wire });
    try { await scheduler.executeTask(polled); } finally { scheduler.stop(); }
    expect(calls.injected).toEqual([]);
    expect(calls.completed).toEqual([]);
    expect(calls.failed[0].error).toContain('no saved account named "gone"');
  });

  it("a parked session the claim dropped starts a fresh session, not --resume of the old one", async () => {
    const seen = await launchOf("parked_run_session_uuid", { parked_run_session_uuid: undefined });
    expect(seen.args).not.toContain("--resume");
    expect(seen.args).not.toContain(PARKED);
    expect(seen.args).toContain("--session-id");
  });

  it("a parked session the claim keeps is resumed", async () => {
    const seen = await launchOf("parked_run_session_uuid", {});
    expect(seen.args).toEqual(expect.arrayContaining(["--resume", PARKED]));
  });

  it("an agent the claim dropped launches as claude, as the trigger without one does", async () => {
    const seen = await launchOf("agent_type", { agent_type: undefined });
    expect(seen.agent).toBe("claude");
  });
});
