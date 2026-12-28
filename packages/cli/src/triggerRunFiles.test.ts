/** A trigger run's prompt and launch script are gone once the run is over, whichever way it ended, and never while it lives. */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as spawnModule from "./delivery/spawnAgentTmux.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { dir, installSchedulerHarness, makeScheduler, spawnTask } from "./test-helpers/taskSchedulerHarness.js";
import { agentTempDir } from "./tempFiles.js";
import { tmuxRun } from "./tmux.js";
import { clearStoppedRunFiles } from "./triggerRunFiles.js";
import { keptDir } from "./workspace/recordHold.js";
import { treePolicyFile } from "./workspace/treePolicy.js";

installSchedulerHarness();

const realSpawn = spawnModule.spawnAgentTmux;
let state: IsolatedCodecastDir;
let pane: ReturnType<typeof spyOn<typeof spawnModule, "spawnAgentTmux">>;
let started: string[];
let schedulers: any[];
beforeEach(() => {
  state = isolateCodecastDir("run-files-");
  started = [];
  schedulers = [];
});
afterEach(() => {
  for (const s of schedulers) s.stop();
  pane?.mockRestore();
  for (const session of started) tmuxRun(["kill-session", "-t", session]);
  state.restore();
});

/** Starts runs whose pane types `command(the real one)`. */
function panesRun(command: (real: string) => string): void {
  pane = spyOn(spawnModule, "spawnAgentTmux").mockImplementation((req, deps) => {
    started.push(req.tmuxSession);
    return realSpawn({ ...req, command: command(req.command) }, { ...deps, memoryError: undefined });
  });
}

/** A `claude` that writes down what it was asked and then works on, as a run that will be cut off does. */
function agentThatWorksOn(): { asked: string; typed: (real: string) => string } {
  const bin = path.join(dir, "bin");
  const asked = path.join(dir, "asked");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${asked}.part'\nmv '${asked}.part' '${asked}'\nexec sleep 300\n`, { mode: 0o755 });
  return { asked, typed: (real) => `PATH='${bin}':"$PATH" ${real}` };
}

async function run(id: string, runsFile?: string): Promise<any> {
  const { scheduler } = makeScheduler([], { claimResult: (t) => t, runsFile });
  schedulers.push(scheduler);
  const task = { ...spawnTask(id, dir), prompt: `work of ${id}: it's "quoted"\nover two lines` };
  scheduler.syncService.claimTask = async () => task;
  scheduler.syncService.linkRunConversation = async () => ({ linked: true });
  await scheduler.executeTask(task);
  return scheduler;
}

const files = () => fs.readdirSync(agentTempDir("tasks")).filter((n) => n.startsWith("codecast-task-")).sort();
const both = (id: string) => [`codecast-task-${id}.sh`, `codecast-task-${id}.txt`];
const hold = () => fs.writeFileSync(treePolicyFile(), JSON.stringify({ hold: { host: "records are being kept" } }));

test("a run cut off in the middle leaves nothing, and its agent had the whole prompt", async () => {
  const agent = agentThatWorksOn();
  panesRun(agent.typed);
  await run("cut");
  await pollUntil(() => fs.existsSync(agent.asked), "the agent starts", { ms: 20_000 });
  tmuxRun(["kill-session", "-t", "ct-claude-cut"]);
  expect(fs.readFileSync(agent.asked, "utf-8")).toContain(`work of cut: it's "quoted"\nover two lines`);
  expect(files()).toEqual([]);
}, 60_000);

test("a run that could not start leaves nothing", async () => {
  pane = spyOn(spawnModule, "spawnAgentTmux").mockImplementation(async () => ({ ok: false, reason: "no room" }));
  await run("refused");
  expect(files()).toEqual([]);
});

test("a run whose pane died before its script began is cleared when the run ends", async () => {
  panesRun(() => "sleep 300");
  const scheduler = await run("early");
  expect(files()).toEqual(both("early"));
  tmuxRun(["kill-session", "-t", "ct-claude-early"]);
  await scheduler.heartbeat("early");
  await pollUntil(() => !files().length, "the files go", { ms: 20_000 });
}, 60_000);

test("after a daemon died, the next one clears the runs that are over and leaves the ones that live", async () => {
  panesRun(() => "sleep 300");
  // The daemon that started them never came to write them down, so the next one knows neither.
  for (const id of ["over", "alive"]) (await run(id, path.join(dir, `lost-${id}.json`))).stop();
  tmuxRun(["kill-session", "-t", "ct-claude-over"]);
  const { scheduler } = makeScheduler([]);
  schedulers.push(scheduler);
  scheduler.start({ pollDelayMs: 600_000 });
  await pollUntil(() => files().length <= 2, "the files of the run that is over go", { ms: 20_000 });
  expect(files()).toEqual(both("alive"));
}, 60_000);

test("a run whose lease went elsewhere keeps its files while it lives", async () => {
  panesRun(() => "sleep 300");
  const scheduler = await run("lost");
  scheduler.syncService.renewTaskLease = async () => false;
  await scheduler.heartbeat("lost");
  expect(scheduler.getRunningCount()).toBe(0);
  expect(await clearStoppedRunFiles(() => false)).toBe(0);
  expect(files()).toEqual(both("lost"));
}, 60_000);

test("what cannot be told is taken for alive", async () => {
  const put = () => both("a").forEach((n) => fs.writeFileSync(path.join(agentTempDir("tasks"), n), "export CODECAST_RUN_SESSION_UUID='11111111-aaaa'\n"));
  const me = { pid: process.pid, ppid: 1, command: "bun" };
  const gone = async () => ({ status: 1, stdout: "", stderr: "can't find session: x" });
  const cases: Array<[string, any[], any]> = [
    ["an empty process listing", [], gone],
    ["a listing without this process", [{ ...me, pid: 1 }], gone],
    ["its script still running", [me, { pid: 7, ppid: 1, command: "bash /x/codecast-task-a.sh" }], gone],
    ["its agent session running elsewhere", [me, { pid: 7, ppid: 1, command: "claude --resume 11111111-aaaa" }], gone],
    ["tmux that does not answer", [me], async () => ({ status: null, stdout: "", stderr: "", killed: true })],
    ["a tmux session of its name", [me], async () => ({ status: 0, stdout: "", stderr: "" })],
    ["a session of a client that is neither Claude nor Codex", [me], async (args: string[]) => (args.includes("ct-opencode-a") ? { status: 0, stdout: "", stderr: "" } : gone())],
  ];
  put();
  for (const [what, table, tmux] of cases) expect([what, await clearStoppedRunFiles(() => false, { processes: async () => table, tmux }), files()]).toEqual([what, 0, both("a")]);
  expect(await clearStoppedRunFiles(() => true, { processes: async () => [me], tmux: gone })).toBe(0);
  expect(await clearStoppedRunFiles(() => false, { processes: async () => [me], tmux: gone })).toBe(1);
  expect(files()).toEqual([]);
});

test("on a held machine nothing goes: not at the start, not at the end, and an earlier run's are set aside", async () => {
  hold();
  const agent = agentThatWorksOn();
  panesRun(agent.typed);
  const scheduler = await run("kept");
  await pollUntil(() => fs.existsSync(agent.asked), "the agent starts", { ms: 20_000 });
  expect(files()).toEqual(both("kept"));
  tmuxRun(["kill-session", "-t", "ct-claude-kept"]);
  await scheduler.heartbeat("kept");
  expect(await clearStoppedRunFiles(() => false)).toBe(0);
  expect(files()).toEqual(both("kept"));

  pane.mockImplementation(async () => ({ ok: false, reason: "no room" }));
  await run("kept");
  expect(files()).toEqual(both("kept"));
  expect(fs.readdirSync(keptDir("prompts")).length).toBe(2);
}, 60_000);
