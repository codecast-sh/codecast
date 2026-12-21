// scripts/ci/release-ci-watch.ts with the CLI's real endStation. It sits outside scripts/ci because that directory's CI
// job installs no packages, which endStation's imports need; ci.yml's test-always job runs it by name.

import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { endStation } from "../packages/cli/src/workflow/stationProcs";
import { type Chain, untilRed } from "./ci/release-ci-watch";

const red: Chain = { state: "red", row: { sha: "a".repeat(40), status: "completed", conclusion: "failure" } };
const waiting: Chain = { state: "waiting", row: null };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/**
 * A stand-in for `cast ci run` on the Mac: a parent leading its own process group (as the driver starts it) that starts
 * a step in another group (as the runner's executor does), and the step starts a long child. Resolves with the parent,
 * its exit, and the pids the step wrote.
 */
async function cutTree() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "release-ci-watch-"));
  const pids = path.join(dir, "pids");
  const step = `sleep 60 & echo "$$ $!" > '${pids}'; wait`;
  const runner = `require("node:child_process").spawn("/bin/bash", ["-c", ${JSON.stringify(step)}], { detached: true, stdio: "ignore" }); setInterval(() => {}, 1000);`;
  const parent = spawn(process.execPath, ["-e", runner], { detached: true, stdio: "ignore" });
  const exited = new Promise<number>((resolve) => parent.on("close", (code) => resolve(code ?? 2)));
  for (let i = 0; i < 100 && !existsSync(pids); i++) await Bun.sleep(50);
  await Bun.sleep(50);
  const [stepPid, sleepPid] = readFileSync(pids, "utf-8").trim().split(" ").map(Number) as [number, number];
  return { parent, exited, stepPid, sleepPid };
}

describe("a cut stops when CI goes red on its commit", () => {
  test("red while the cut runs ends the cut and every step it started, their own process groups included", async () => {
    const { parent, exited, stepPid, sleepPid } = await cutTree();
    expect([parent.pid!, stepPid, sleepPid].every(alive)).toBe(true);
    const reads = [waiting, red];
    const out = await untilRed(exited, async () => reads.shift() ?? red, () => endStation(parent.pid!, 1_000), 100);
    expect(out).toEqual({ red });
    await Bun.sleep(100);
    expect([parent.pid!, stepPid, sleepPid].filter(alive)).toEqual([]);
  });

  test("a cut that finishes first returns its result and is never stopped", async () => {
    let stops = 0;
    const out = await untilRed(Bun.sleep(150).then(() => 0), async () => waiting, async () => { stops++; }, 40);
    expect(out).toEqual({ done: 0 });
    expect(stops).toBe(0);
  });

  test("a read that fails is skipped, and the next red one still stops the cut", async () => {
    let release!: (code: number) => void;
    const work = new Promise<number>((resolve) => { release = resolve; });
    let n = 0;
    const read = async () => { if (n++ === 0) throw new Error("cast ci show failed"); return red; };
    const out = await untilRed(work, read, async () => release(143), 20);
    expect(out).toEqual({ red });
    expect(n).toBe(2);
  });

  test("green never stops the cut", async () => {
    let stops = 0;
    const out = await untilRed(Bun.sleep(150).then(() => 0), async () => ({ state: "green", row: null }), async () => { stops++; }, 20);
    expect(out).toEqual({ done: 0 });
    expect(stops).toBe(0);
  });
});
