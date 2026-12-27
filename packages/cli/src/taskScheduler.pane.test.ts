import { describe, it, expect, spyOn } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { FINISH_CONFIRM_MS, TaskScheduler } from "./taskScheduler.js";
import { paneChildren, runAgentMayLive, runPaneFinished, runningTriggerRuns } from "./triggerPane.js";
import type { SyncService } from "./syncService.js";
import { strictStub } from "./test-helpers/strictStub.js";
import { makeScheduler } from "./test-helpers/taskSchedulerHarness.js";

// Whether a trigger run's tmux pane still has a live agent in it. Split out of
// taskScheduler.test.ts for its max-lines cap.
describe("runPaneFinished", () => {
  it("a pane whose shell has no children is finished; a missing session is finished; a live child is not", async () => {
    const tmux = await import("./tmux.js");
    const live = spyOn(tmux, "tmuxRunAsync").mockResolvedValue({ status: 0, stdout: "4242\n", stderr: "" });
    expect(await runPaneFinished("ct-claude-x", async () => "")).toBe(true);
    expect(await runPaneFinished("ct-claude-x", async () => "4300\n")).toBe(false);
    live.mockResolvedValue({ status: 1, stdout: "", stderr: "can't find session: ct-claude-x", code: 1 } as any);
    expect(await runPaneFinished("ct-claude-x", async () => "")).toBe(true);
    live.mockResolvedValue({ status: null, stdout: "", stderr: "", killed: true } as any);
    expect(await runPaneFinished("ct-claude-x", async () => "")).toBe(false);
    live.mockRestore();
  });

  it("pgrep's no-match is no children; a timeout, a kill or a failed spawn is unknown", async () => {
    const fail = (e: object) => async () => { throw Object.assign(new Error("pgrep"), e); };
    const seesPane = (pgrep: (cmd: string) => Promise<{ stdout: string }>) => async (cmd: string) =>
      cmd.startsWith("ps ") ? { stdout: "    1\n" } : pgrep(cmd);
    expect(await paneChildren("1", async () => ({ stdout: "4300\n" }))).toBe("4300\n");
    expect(await paneChildren("1", seesPane(fail({ code: 1 })))).toBe("");
    expect(await paneChildren("1", seesPane(async () => ({ stdout: "" })))).toBe("");
    expect(await paneChildren("1", fail({ killed: true, signal: "SIGTERM" }))).toBeNull();
    expect(await paneChildren("1", fail({ code: 127 }))).toBeNull();
    expect(await paneChildren("1", fail({ code: "EAGAIN" }))).toBeNull();
  });

  // tr-15620 (2026-12-08): listers exited 0 with no output under load. An empty
  // pgrep is no children only when the same probe can see the pane's own pid.
  it("an empty listing that cannot see the pane itself is unknown, so a live run is not ended", async () => {
    const blind = async () => ({ stdout: "" });
    expect(await paneChildren("4242", blind)).toBeNull();
    expect(await paneChildren("4242", async (cmd) => { if (cmd.startsWith("ps ")) throw Object.assign(new Error("ps"), { code: 1 }); return { stdout: "" }; })).toBeNull();
    const tmux = await import("./tmux.js");
    const live = spyOn(tmux, "tmuxRunAsync").mockResolvedValue({ status: 0, stdout: "4242\n", stderr: "" });
    expect(await runPaneFinished("ct-claude-x", (pid) => paneChildren(pid, blind))).toBe(false);
    live.mockRestore();
  });

  it("a child probe that cannot answer (pgrep timed out or failed to fork under load) is not a finished run", async () => {
    const tmux = await import("./tmux.js");
    const live = spyOn(tmux, "tmuxRunAsync").mockResolvedValue({ status: 0, stdout: "4242\n", stderr: "" });
    expect(await runPaneFinished("ct-claude-x", async () => null)).toBe(false);
    live.mockRestore();
  });

  it("the default probe answers for a real process: its children, none, or an unknown pid", async () => {
    const tmux = await import("./tmux.js");
    const { spawn } = await import("node:child_process");
    const parent = spawn("/bin/sh", ["-c", "sleep 30 & wait"], { stdio: "ignore" });
    const idle = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
    try {
      // Under load the shell forks its child late: wait until it exists.
      for (let i = 0; i < 100 && !(await paneChildren(String(parent.pid)))?.trim(); i++) await new Promise((r) => setTimeout(r, 100));
      const pane = spyOn(tmux, "tmuxRunAsync").mockResolvedValue({ status: 0, stdout: `${parent.pid}\n`, stderr: "" });
      expect(await runPaneFinished("ct-claude-x")).toBe(false);
      pane.mockResolvedValue({ status: 0, stdout: `${idle.pid}\n`, stderr: "" });
      expect(await runPaneFinished("ct-claude-x")).toBe(true);
      pane.mockRestore();
    } finally {
      parent.kill("SIGKILL");
      idle.kill("SIGKILL");
    }
  }, 60_000);
});

// tr-15620 (2026-12-08): one probe that resolved after a 23 s daemon freeze
// read three live runs as finished, and the scheduler killed their panes
// mid-command. Killing cannot be undone, so the reading must hold twice.
describe("ending a run on a finished pane", () => {
  it("kills the pane only when two readings at least FINISH_CONFIRM_MS apart agree, and a live reading resets it", async () => {
    const tmux = await import("./tmux.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-finish-"));
    const completed: string[] = [];
    const killed: string[] = [];
    const syncService = { completeTaskRun: async (id: string) => { completed.push(id); }, renewTaskLease: async () => true } as any;
    const scheduler: any = new TaskScheduler({ syncService, config: {} as any, log: () => {}, runsFile: path.join(dir, "runs.json") });
    // A live process with no children: the pane reads as finished.
    const { spawn } = await import("node:child_process");
    const idle = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
    let panePid = String(idle.pid);
    const probe = spyOn(tmux, "tmuxRunAsync").mockImplementation(async (args: string[]) => {
      if (args[0] === "kill-session") killed.push(args[2]);
      return { status: 0, stdout: args[0] === "list-panes" ? `${panePid}\n` : "", stderr: "" } as any;
    });
    try {
      scheduler.track({ taskId: "t1", tmuxSession: "ct-claude-abc123", startedAt: Date.now(), maxRuntimeMs: 600_000, runSessionUuid: "run-uuid-1" });
      // The daemon reads this set before tearing down a pane or process it cannot type into (daemon.paneRebuildHold).
      expect([runningTriggerRuns.has("ct-claude-abc123"), runningTriggerRuns.has("run-uuid-1")]).toEqual([true, true]);
      await scheduler.checkTaskCompletion("t1");
      expect([killed, completed]).toEqual([[], []]);

      // A beat delayed by the same freeze, right behind the first, is no confirmation.
      await scheduler.checkTaskCompletion("t1");
      expect([killed, completed]).toEqual([[], []]);

      // The agent is seen alive again: the earlier reading no longer counts.
      panePid = String(process.ppid);
      await scheduler.checkTaskCompletion("t1");
      expect(scheduler.running.get("t1").finishedSeenAt).toBeUndefined();

      panePid = String(idle.pid);
      await scheduler.checkTaskCompletion("t1");
      scheduler.running.get("t1").finishedSeenAt -= FINISH_CONFIRM_MS;
      await scheduler.checkTaskCompletion("t1");
      expect([killed, completed]).toEqual([["ct-claude-abc123"], ["t1"]]);
      expect([runningTriggerRuns.has("ct-claude-abc123"), runningTriggerRuns.has("run-uuid-1")]).toEqual([false, false]);
      expect(scheduler.running.has("t1")).toBe(false);
    } finally {
      probe.mockRestore();
      idle.kill("SIGKILL");
      scheduler.stop?.();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

// tr-1299 (2026-12-08): the laptop rebooted under a live run; codecast resumed its agent session in
// cc-resume-2e78d9c1, and the scheduler, seeing the run's own pane gone, told the owner it "ended without
// reporting" while the revived run went on to post and report.
describe("a run whose pane is gone", () => {
  it("follows the run's agent session into the pane codecast revived it in, rather than ending it", async () => {
    const tmux = await import("./tmux.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-revived-"));
    const completed: string[] = [];
    const syncService = { completeTaskRun: async (id: string) => { completed.push(id); }, renewTaskLease: async () => true } as any;
    const scheduler: any = new TaskScheduler({ syncService, config: {} as any, log: () => {}, runsFile: path.join(dir, "runs.json") });
    const uuid = "2e78d9c1-1cdb-469c-8699-c03b020df377";
    const probe = spyOn(tmux, "tmuxRunAsync").mockImplementation(async (args: string[]) => {
      if (args[0] === "list-sessions") return { status: 0, stdout: `other|x\ncc-resume-2e78d9c1|${uuid}\n`, stderr: "" } as any;
      if (args.includes("cc-resume-2e78d9c1") && args[0] === "has-session") return { status: 0, stdout: "", stderr: "" } as any;
      if (args.includes("cc-resume-2e78d9c1") && args[0] === "list-panes") return { status: 0, stdout: `${process.ppid}\n`, stderr: "" } as any;
      return { status: 1, stdout: "", stderr: `can't find session: ${args[2]}`, code: 1 } as any;
    });
    try {
      scheduler.track({ taskId: "t1", tmuxSession: "ct-claude-8fjjes", startedAt: Date.now(), maxRuntimeMs: 600_000, runSessionUuid: uuid });
      await scheduler.checkTaskCompletion("t1");
      expect(completed).toEqual([]);
      expect(scheduler.running.get("t1").tmuxSession).toBe("cc-resume-2e78d9c1");
      await scheduler.checkTaskCompletion("t1");
      expect(completed).toEqual([]);
      expect(scheduler.running.has("t1")).toBe(true);
    } finally {
      probe.mockRestore();
      scheduler.stop?.();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// tr-4305 (2026-12-14): has-session said ct-claude-8hmb8e was gone at 22:07:17Z while its agent, pid 50814,
// worked on and reported at 22:07:46Z. The owner was told the run "ended without reporting" (ct-106429).
describe("a run tmux lost while its agent runs", () => {
  const uuid = "2c562fd3-d805-4e7f-9869-5d8ebad9b964";

  // A scheduler whose tmux answers that the run's server is gone, and a process `ps -o comm=` names an agent
  // (a bun process), registered as the run's agent with a claim written at `claimTs`.
  async function lostRun(opts: { claimTs?: (agentStartSec: number) => number; startedAt?: number; maxRuntimeMs?: number } = {}) {
    const tmux = await import("./tmux.js");
    const configDir = await import("./config/configDir.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-lost-"));
    fs.mkdirSync(path.join(dir, "session-registry"));
    const calls: string[] = [];
    const syncService = strictStub<SyncService>("syncService", {
      completeTaskRun: (async (id: string) => { calls.push(`complete ${id}`); }) as any,
      failTaskRun: (async (id: string) => { calls.push(`fail ${id}`); }) as any,
      renewTaskLease: (async () => true) as any,
    });
    const scheduler: any = new TaskScheduler({ syncService, config: {} as any, log: () => {}, runsFile: path.join(dir, "runs.json") });
    // A bun process, agent-shaped by comm. A renamed copy of sleep was not: on Linux it exits 1 at once.
    const { spawn } = await import("node:child_process");
    const agentStartSec = Math.floor(Date.now() / 1000);
    const agent = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "ignore" });
    const exited = new Promise((r) => agent.once("exit", r));
    const claimTs = opts.claimTs ? opts.claimTs(agentStartSec) : agentStartSec;
    fs.writeFileSync(path.join(dir, "session-registry", `${uuid}.json`), JSON.stringify({ pid: agent.pid, tty: "ttys109", ts: claimTs, term: "tmux" }));
    const home = spyOn(configDir, "defaultConfigDir").mockReturnValue(dir);
    const probe = spyOn(tmux, "tmuxRunAsync").mockResolvedValue({ status: 1, stdout: "", stderr: "error connecting to /private/tmp/tmux-501/cast-ct-claude-8hmb8e (No such file or directory)", code: 1 } as any);
    scheduler.track({ taskId: "t1", tmuxSession: "ct-claude-8hmb8e", startedAt: opts.startedAt ?? Date.now(), maxRuntimeMs: opts.maxRuntimeMs ?? 600_000, runSessionUuid: uuid });
    const done = () => {
      probe.mockRestore();
      home.mockRestore();
      agent.kill("SIGKILL");
      scheduler.stop?.();
      fs.rmSync(dir, { recursive: true, force: true });
    };
    return { scheduler, calls, agent, exited, done };
  }

  it("keeps watching while the agent's registered process lives, and ends the run once it is gone", async () => {
    const { scheduler, calls, agent, exited, done } = await lostRun();
    try {
      await scheduler.checkTaskCompletion("t1");
      await scheduler.checkTaskCompletion("t1");
      expect(calls).toEqual([]);
      expect(scheduler.running.has("t1")).toBe(true);

      agent.kill("SIGKILL");
      await exited;
      await scheduler.checkTaskCompletion("t1");
      expect(calls).toEqual(["complete t1"]);
    } finally {
      done();
    }
  });

  // 2026-09-07: a dead agent's pid went to an agent-shaped `bun` fixture. A claim written before the process
  // now holding the pid started is about a dead one: the run ends, and nothing is killed.
  it("does not believe a claim older than the process now holding its pid", async () => {
    const { scheduler, calls, agent, done } = await lostRun({ claimTs: (start) => start - 600, startedAt: Date.now() - 630_000 });
    try {
      await scheduler.checkTaskCompletion("t1");
      expect(calls).toEqual(["complete t1"]);
      expect(agent.exitCode).toBeNull();
      expect(agent.signalCode).toBeNull();
    } finally {
      done();
    }
  });

  // tr-1405 (2026-12-22): at a load near 1,000 pgrep listed no child of a live run's pane on two beats 125 s apart,
  // so the confirmed reading killed the run mid-command. The pane here is a real process with no children.
  it("does not end a run on two childless readings while its registered agent lives", async () => {
    const { scheduler, calls, agent, exited, done } = await lostRun();
    const tmux = await import("./tmux.js");
    const { spawn } = await import("node:child_process");
    const shell = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
    const pane = spyOn(tmux, "tmuxRunAsync").mockImplementation(async (args: string[]) => {
      if (args[0] === "kill-session") calls.push("kill pane");
      return { status: 0, stdout: args[0] === "list-panes" ? `${shell.pid}\n` : "", stderr: "" } as any;
    });
    const beat = async () => {
      await scheduler.checkTaskCompletion("t1");
      const entry = scheduler.running.get("t1");
      if (entry?.finishedSeenAt) entry.finishedSeenAt -= FINISH_CONFIRM_MS;
    };
    try {
      expect(await runPaneFinished("ct-claude-8hmb8e")).toBe(true);
      await beat();
      await beat();
      expect(calls).toEqual([]);

      agent.kill("SIGKILL");
      await exited;
      await beat();
      await beat();
      expect(calls).toEqual(["kill pane", "complete t1"]);
    } finally {
      pane.mockRestore();
      shell.kill("SIGKILL");
      done();
    }
  }, 60_000);

  it("an existing claimed pid counts as the agent unless ps names another program there", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-claim-"));
    const now = Date.now();
    const claim = (pid: number) => fs.writeFileSync(path.join(dir, "u.json"), JSON.stringify({ pid, ts: Math.floor(now / 1000) }));
    const live = (stdout: string) => runAgentMayLive("u", now, dir, async () => ({ stdout }));
    try {
      expect(await live("")).toBe(false);
      claim(process.pid);
      expect(await live("")).toBe(true);
      expect(await live("   05:00 claude\n")).toBe(true);
      expect(await live("   05:00 /usr/sbin/cupsd\n")).toBe(false);
      expect(await runAgentMayLive("u", now, dir, async () => { throw new Error("ps timed out"); })).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("at the runtime cap, fails the run and stops the agent tmux can no longer reach", async () => {
    const { scheduler, calls, exited, done } = await lostRun({ startedAt: Date.now() - 2_000, maxRuntimeMs: 1_000 });
    try {
      await scheduler.checkTaskCompletion("t1");
      expect(calls).toEqual(["fail t1"]);
      expect(await exited).toBe(null);
      expect(scheduler.running.has("t1")).toBe(false);
    } finally {
      done();
    }
  });
});

// A run launched without --session-id (codex, or agent_args pinning one) learns its id later; the daemon's hold must learn it too.
describe("a trigger run's session id learned after launch", () => {
  it("joins the daemon's hold the moment the scheduler learns it", async () => {
    const tmux = await import("./tmux.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-backfill-"));
    const syncService = { completeTaskRun: async () => {}, renewTaskLease: async () => true } as any;
    const make = (name: string): any => new TaskScheduler({ syncService, config: {} as any, log: () => {}, runsFile: path.join(dir, name) });
    const probe = spyOn(tmux, "tmuxRunAsync").mockResolvedValue({ status: 0, stdout: `${process.ppid}\n`, stderr: "" } as any);
    const [stamp, scheduler] = [make("a.json"), make("b.json")];
    try {
      // The receipt a run leaves once its id is known, outliving that run.
      stamp.track({ taskId: "t2", tmuxSession: "ct-claude-old", startedAt: Date.now(), maxRuntimeMs: 600_000, runSessionUuid: "late-run-uuid" });
      stamp.cleanupTask("t2");
      scheduler.track({ taskId: "t2", tmuxSession: "ct-codex-def456", startedAt: Date.now(), maxRuntimeMs: 600_000 });
      expect(runningTriggerRuns.has("late-run-uuid")).toBe(false);
      await scheduler.checkTaskCompletion("t2");
      expect(scheduler.running.get("t2").runSessionUuid).toBe("late-run-uuid");
      expect(runningTriggerRuns.has("late-run-uuid")).toBe(true);
      scheduler.cleanupTask("t2");
      expect(runningTriggerRuns.has("late-run-uuid")).toBe(false);
    } finally {
      probe.mockRestore();
      stamp.stop?.();
      scheduler.stop?.();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

// tr-15620 (2026-12-25): a run resumed a session last launched in cc-resume-…, its launch named no
// session, and every status it posted was dropped as that older launch's: the session read idle all run.
describe("a run that resumes a parked session", () => {
  it("is that session's current launch, so its status posts are believed", async () => {
    const tmux = await import("./tmux.js");
    const spawner = await import("./delivery/spawnAgentTmux.js");
    const { launchTokenLedger } = await import("./launchToken.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-token-"));
    const savedDir = process.env.CODECAST_DIR;
    process.env.CODECAST_DIR = dir;
    const has = spyOn(tmux, "hasTmux").mockReturnValue(true);
    let token = "";
    const spawn = spyOn(spawner, "spawnAgentTmux").mockImplementation(async (o: any) => {
      token = o.launchToken;
      return { ok: true } as any;
    });
    const task = { _id: "task-parked-1", title: "sweep", prompt: "go", mode: "apply", project_path: dir, parked_run_session_uuid: "parked-uuid" };
    const { scheduler } = makeScheduler([task], { claimResult: (t) => t, runsFile: path.join(dir, "trigger-runs.json") });
    try {
      const earlier = launchTokenLedger().issue("cc-resume-parked", "parked-uuid");
      await scheduler.poll();
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(launchTokenLedger().admit({ sessionId: "parked-uuid", token, newTurn: true })).toMatchObject({ decision: "accept" });
      expect(launchTokenLedger().admit({ sessionId: "parked-uuid", token: earlier })).toMatchObject({ decision: "drop" });
    } finally {
      scheduler.stop?.();
      spawn.mockRestore();
      has.mockRestore();
      if (savedDir === undefined) delete process.env.CODECAST_DIR;
      else process.env.CODECAST_DIR = savedDir;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("continues the newest of its transcripts, and fails the firing when that cannot be put in place", async () => {
    const tmux = await import("./tmux.js");
    const spawner = await import("./delivery/spawnAgentTmux.js");
    const { localClaudeProjectDirName } = await import("./projectPathResolver.js");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ts-newest-"));
    const saved = { HOME: process.env.HOME, CODECAST_DIR: process.env.CODECAST_DIR };
    process.env.HOME = process.env.CODECAST_DIR = home;
    const id = "5b0c7f0e-1d1b-4d0a-9d55-0f6f0b6d7a11", cwd = path.join(home, "app");
    fs.mkdirSync(cwd);
    const at = (dir: string) => path.join(home, ".claude", "projects", localClaudeProjectDirName(dir), `${id}.jsonl`);
    const write = (dir: string, text: string, daysAgo: number) => {
      fs.mkdirSync(path.dirname(at(dir)), { recursive: true });
      fs.writeFileSync(at(dir), text);
      const when = new Date(Date.now() - daysAgo * 86_400_000);
      fs.utimesSync(at(dir), when, when);
    };
    write(cwd, "old copy", 3);
    write(path.join(home, "moved"), "three days on", 0);
    const has = spyOn(tmux, "hasTmux").mockReturnValue(true);
    const opened: string[] = [];
    const spawn = spyOn(spawner, "spawnAgentTmux").mockImplementation(async () => { opened.push(fs.readFileSync(at(cwd), "utf8")); return { ok: true } as any; });
    const fire = async (n: number) => {
      const task = { _id: `task-newest-${n}`, title: "sweep", prompt: "go", mode: "apply", project_path: cwd, parked_run_session_uuid: id };
      const made = makeScheduler([task], { claimResult: (t) => t, runsFile: path.join(home, `runs-${n}.json`) });
      await made.scheduler.poll();
      made.scheduler.stop?.();
    };
    const copy = spyOn(fs, "copyFileSync").mockImplementation(() => { throw new Error("ENOSPC"); });
    try {
      await fire(1);
      expect(opened).toEqual([]);
      copy.mockRestore();
      await fire(2);
      expect(opened).toEqual(["three days on"]);
    } finally {
      copy.mockRestore();
      spawn.mockRestore();
      has.mockRestore();
      for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
