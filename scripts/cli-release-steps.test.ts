import { describe, expect, test } from "bun:test";
import { slowestSteps, stepDurations } from "./cli-release-steps";

describe("a release half's step times, from its job log", () => {
  const log = [
    "2026-12-21T08:07:00.000Z ##[group]codecast CI: build on main-mac (unsandboxed)",
    "2026-12-21T08:07:01.000Z ##[group]Run Install dependencies",
    "2026-12-21T08:07:20.500Z bun install v1.3",
    "   a continuation line with no time",
    "2026-12-21T08:07:27.000Z ##[group]Run Build and sign the binaries",
    "2026-12-21T08:09:48.000Z ##[group]Run Upload the staging objects to R2",
    "2026-12-21T08:11:33.400Z uploaded",
  ].join("\n");

  test("a step runs until the next starts, the last until the log's last timed line", () => {
    expect(stepDurations(log)).toEqual([
      { step: "Install dependencies", seconds: 26 },
      { step: "Build and sign the binaries", seconds: 141 },
      { step: "Upload the staging objects to R2", seconds: 105.4 },
    ]);
  });

  test("reads the lines the host run prints, prefixed or indented, and ignores untimed ones", () => {
    expect(stepDurations("cast: run r1 on host\n  2026-12-21T08:29:51.093Z ##[group]Run Sign latest.json\n2026-12-21T08:29:51.909Z ##[group]Run Publish latest.json last")).toEqual([
      { step: "Sign latest.json", seconds: 0.8 },
      { step: "Publish latest.json last", seconds: 0 },
    ]);
    expect(stepDurations("no steps here")).toEqual([]);
  });

  test("names the slowest first", () => {
    expect(slowestSteps(stepDurations(log), 2)).toBe("Build and sign the binaries 141s · Upload the staging objects to R2 105s");
  });
});
