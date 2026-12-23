import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { processStartedAtMs, versionStampPredates } from "./daemonPid.js";

test("a process's start time is read to the second", () => {
  const before = Date.now();
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  try {
    const started = processStartedAtMs(child.pid!)!;
    expect(started).toBeGreaterThan(before - 2_000);
    expect(started).toBeLessThanOrEqual(Date.now());
  } finally {
    child.kill("SIGKILL");
  }
  expect(processStartedAtMs(2 ** 30)).toBeNull();
});

test("a version stamp counts for the daemon that has ticked since it started", () => {
  const started = () => 100_000;
  expect(versionStampPredates(70_000, 1, started)).toBe(true); // the predecessor's tick
  expect(versionStampPredates(100_999, 1, started)).toBe(true); // same second: the next tick settles it
  expect(versionStampPredates(130_000, 1, started)).toBe(false);
  expect(versionStampPredates(undefined, 1, started)).toBe(false); // a daemon too old to tick
  expect(versionStampPredates(70_000, 1, () => null)).toBe(process.platform === "darwin");
});
