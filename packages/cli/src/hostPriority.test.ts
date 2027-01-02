import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { AGENT_NICE, DAEMON_NICE, HostPriority, toRaise } from "./hostPriority.js";
import { captureProcessSnapshot, parseProcessSnapshot } from "./resourceMonitor.js";

const now = 1_800_000_000_000;
const row = (pid: number, etime: string, pri: number, comm: string) => `${pid} 1 0.0 100 ${etime} ${pid} ? ${pri} ${comm}`;
const snapshot = (...rows: string[]) => parseProcessSnapshot(rows.join("\n"), now, 1e9);

describe("toRaise", () => {
  test("picks agents and long-running cast processes at normal priority, and nothing they start", () => {
    expect(toRaise(snapshot(
      row(1, "00:01", 19, "claude"),
      row(2, "10:00", 19, "codex"),
      row(3, "10:00", 19, "2.1.358"),
      row(4, "10:00", 19, "cast"),
      row(5, "00:05", 19, "cast"),
      row(6, "10:00", 19, "bun"),
      row(7, "10:00", 19, "git"),
      row(8, "10:00", 19, "claude-code-helper"),
      row(9, "10:00", 24, "claude"),
      row(10, "10:00", 9, "claude"),
      row(11, "10:00", 34, "cast"),
    ), now)).toEqual([1, 2, 3, 4]);
  });
});

describe("HostPriority", () => {
  const recorded = (fail = false) => {
    const calls: string[][] = [], lines: string[] = [];
    const run = async (file: string, args: string[]) => { calls.push([file, ...args]); if (fail) throw new Error("sudo: a password is required"); };
    return { calls, lines, run, log: (line: string) => { lines.push(line); } };
  };

  test("raises the daemon above the agents, and the agents above the rest", async () => {
    const r = recorded(), priority = new HostPriority(r.log, r.run, () => true);
    await priority.raiseDaemon(42);
    await priority.raiseAgents(snapshot(row(7, "10:00", 19, "claude"), row(8, "10:00", 19, "bun")));
    expect(r.calls.map((c) => c.slice(-2))).toEqual([[String(DAEMON_NICE), "42"], [String(AGENT_NICE), "7"]]);
    expect(DAEMON_NICE).toBeLessThan(AGENT_NICE);
  });

  test("starts nothing when every agent is raised already, or off a cloud host", async () => {
    const r = recorded();
    await new HostPriority(r.log, r.run, () => true).raiseAgents(snapshot(row(7, "10:00", 24, "claude")));
    await new HostPriority(r.log, r.run, () => false).raiseDaemon(42);
    expect(r.calls).toEqual([]);
  });

  test("says once that sudo refused and asks no more", async () => {
    const r = recorded(true), priority = new HostPriority(r.log, r.run, () => true);
    await priority.raiseDaemon(42);
    await priority.raiseDaemon(42);
    expect(r.calls.length).toBe(1);
    expect(r.lines).toEqual([expect.stringContaining("a password is required")]);
  });

  const root = process.platform === "linux" && spawnSync("sudo", ["-n", "true"]).status === 0 && spawnSync("chrt", ["--version"]).status === 0;
  test.skipIf(!root)("on Linux a raised process starts its children at normal priority", async () => {
    const nice = (pid: number | string) => Number(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop()!.split(" ")[16]);
    const shell = spawn("sh", ["-c", "read go; sleep 30 & echo $!; wait"], { stdio: ["pipe", "pipe", "ignore"] });
    try {
      await new HostPriority(() => {}, undefined, () => true).raiseDaemon(shell.pid!);
      expect(nice(shell.pid!)).toBe(DAEMON_NICE);
      expect((await captureProcessSnapshot()).get(shell.pid!)?.pri).toBe(19 - DAEMON_NICE);
      const child = new Promise<string>((resolve) => shell.stdout!.once("data", (d) => resolve(String(d).trim())));
      shell.stdin!.write("go\n");
      const pid = await child;
      expect(nice(pid)).toBe(0);
      process.kill(Number(pid));
    } finally { shell.kill(); }
  });
});
