import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGENT_NICE, DAEMON_NICE, HostPriority, toRaise } from "./hostPriority.js";
import { parseProcessSnapshot } from "./resourceMonitor.js";

const now = 1_800_000_000_000, ME = 1000;
const CAST = "/home/me/.local/bin/cast", CLAUDE = "/home/me/.local/share/claude/versions/2.1.358";
const CODEX = "/home/me/.bun/install/global/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex";
const SERVER = "/home/me/.codex/packages/app-server-daemon/releases/0.180.0-x86_64-unknown-linux-musl/bin/codex";
type Row = [pid: number, name: string, exe: string, over?: { etime?: string; pri?: number; uid?: number }];
function raised(...rows: Row[]): number[] {
  const text = rows.map(([pid, name, , o]) => `${pid} 1 0.0 100 ${o?.etime ?? "10:00"} ${pid} ? ${o?.pri ?? 19} ${name}`).join("\n");
  const exes = new Map(rows.map(([pid, , exe, o]) => [pid, { uid: o?.uid ?? ME, exe }]));
  return toRaise(parseProcessSnapshot(text, now, 1e9), now, (pid) => exes.get(pid), ME, CAST).map((t) => t.pid);
}

describe("toRaise", () => {
  test("picks agents and long-running cast processes, updated ones included", () => {
    expect(raised(
      [1, "claude", CLAUDE, { etime: "00:01" }], [2, "2.1.358", CLAUDE], [3, "codex", CODEX], [4, "codex", SERVER],
      [5, "cast", CAST], [6, "cast", `${CAST}.backup-v1.1.988 (deleted)`],
    )).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test("leaves what they start, short commands, and processes raised or lowered already", () => {
    expect(raised(
      [1, "bun", "/home/me/.bun/bin/bun"], [2, "git", "/usr/bin/git"], [3, "cast", CAST, { etime: "00:05" }],
      [4, "claude", CLAUDE, { pri: 24 }], [5, "claude", CLAUDE, { pri: 9 }], [6, "cast", CAST, { pri: 34 }],
    )).toEqual([]);
  });

  test("leaves other programs with the same names, and other people's agents", () => {
    expect(raised(
      [1, "1.2.3", "/opt/server/1.2.3"], [2, "cast", "/usr/bin/cast"], [3, "codex", "/opt/media/codex"], [4, "claude", "/usr/games/claude"],
      [5, "claude", CLAUDE, { uid: 1001 }], [6, "cast", CAST, { uid: 0 }],
    )).toEqual([]);
  });
});

describe("HostPriority", () => {
  const recorded = (failure?: object) => {
    const calls: string[][] = [], lines: string[] = [];
    const run = async (file: string, args: string[]) => { calls.push([file, ...args]); if (failure) throw Object.assign(new Error("Command failed"), failure); };
    return { calls, lines, run, log: (line: string) => { lines.push(line); } };
  };
  const agents = () => [{ pid: 7, exe: CLAUDE }], none = new Map();

  test("raises the agents it is given, below the daemon", async () => {
    const r = recorded();
    await new HostPriority(r.log, r.run, () => true).raiseAgents(none, agents);
    expect(r.calls.map((c) => [c[0], c.at(-4), ...c.slice(-2)])).toEqual([["sudo", String(AGENT_NICE), "7", CLAUDE]]);
    expect(DAEMON_NICE).toBeLessThan(AGENT_NICE);
  });

  test("starts nothing when nobody needs raising, or off a cloud host", async () => {
    const r = recorded();
    await new HostPriority(r.log, r.run, () => true).raiseAgents(none, () => []);
    await new HostPriority(r.log, r.run, () => false).raiseAgents(none, agents);
    expect(r.calls).toEqual([]);
  });

  test.each([
    ["sudo refuses", { code: 1, stderr: "sudo: a password is required\n" }, 1, "a password is required"],
    ["the tools are missing", { code: 4, stderr: "chrt or renice is not installed\n" }, 1, "not installed"],
    ["one process could not be raised", { code: 3, stderr: "pid 7: Operation not permitted\n" }, 2, "pid 7: Operation not permitted"],
  ])("says so once when %s", async (_, failure, calls, words) => {
    const r = recorded(failure), priority = new HostPriority(r.log, r.run, () => true);
    await priority.raiseAgents(none, agents);
    await priority.raiseAgents(none, agents);
    expect(r.calls.length).toBe(calls);
    expect(r.lines).toEqual([expect.stringContaining(words)]);
  });

  test("goes on at the next tick, and says nothing, when a pass ran out of time", async () => {
    const r = recorded({ code: 124 }), priority = new HostPriority(r.log, r.run, () => true);
    await priority.raiseAgents(none, agents);
    await priority.raiseAgents(none, agents);
    expect(r.calls.length).toBe(2);
    expect(r.lines).toEqual([]);
  });

  const root = process.platform === "linux" && spawnSync("sudo", ["-n", "true"]).status === 0 && spawnSync("chrt", ["--version"]).status === 0;
  const nice = (pid: number | string) => Number(fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop()!.split(" ")[16]);
  // The daemon's own columns, for these pids alone: a full listing takes over 5 s on a loaded host.
  const listed = (...pids: number[]) => parseProcessSnapshot(spawnSync("ps", ["-o", "pid=,ppid=,pcpu=,rss=,etime=,pgid=,tty=,pri=,comm=", "-p", pids.join(",")], { encoding: "utf8" }).stdout);
  const real = () => { const lines: string[] = []; return { lines, priority: new HostPriority((line) => { lines.push(line); }, undefined, () => true) }; };

  test.skipIf(!root)("on Linux a raised process starts its children at normal priority", async () => {
    const shell = spawn("sh", ["-c", "read go; sleep 30 & echo $!; wait"], { stdio: ["pipe", "pipe", "ignore"] });
    try {
      const { lines, priority } = real();
      await priority.raiseDaemon(shell.pid!);
      expect(lines).toEqual([]);
      expect(nice(shell.pid!)).toBe(DAEMON_NICE);
      expect(listed(shell.pid!).get(shell.pid!)?.pri).toBe(19 - DAEMON_NICE);
      const child = new Promise<string>((resolve) => shell.stdout!.once("data", (d) => resolve(String(d).trim())));
      shell.stdin!.write("go\n");
      const pid = await child;
      expect(nice(pid)).toBe(0);
      process.kill(Number(pid));
    } finally { shell.kill(); }
  }, 20_000);

  test.skipIf(!root)("on Linux a pid that passed to another program is left alone, and one that exited is no failure", async () => {
    const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      const { lines, priority } = real();
      await priority.raiseAgents(none, () => [{ pid: sleeper.pid!, exe: CLAUDE }, { pid: 2 ** 22 + 1, exe: CLAUDE }]);
      expect(nice(sleeper.pid!)).toBe(0);
      expect(lines).toEqual([]);
    } finally { sleeper.kill(); }
  }, 20_000);

  test.skipIf(!root)("on Linux an agent is found by its real executable and raised", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-priority-"));
    const claude = path.join(dir, "claude", "versions", "9.9.9"), other = path.join(dir, "9.9.9");
    fs.mkdirSync(path.dirname(claude), { recursive: true });
    for (const file of [claude, other]) fs.copyFileSync(fs.realpathSync("/usr/bin/sleep"), file);
    const agent = spawn(claude, ["30"], { stdio: "ignore" }), lookalike = spawn(other, ["30"], { stdio: "ignore" });
    try {
      const { priority } = real();
      await priority.raiseAgents(listed(agent.pid!, lookalike.pid!));
      expect([nice(agent.pid!), nice(lookalike.pid!)]).toEqual([AGENT_NICE, 0]);
    } finally { agent.kill(); lookalike.kill(); fs.rmSync(dir, { recursive: true, force: true }); }
  }, 20_000);
});
