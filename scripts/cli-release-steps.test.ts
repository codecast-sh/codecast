import { describe, expect, test } from "bun:test";
import { failureLines, hostStepTimes, JOB_SETUP, slowestSteps, stepDurations } from "./cli-release-steps";

describe("a release half's step times, from its job log", () => {
  const log = [
    "2026-12-21T08:06:30.000Z ##[group]codecast CI: build on main-mac (unsandboxed)",
    "2026-12-21T08:07:01.000Z ##[group]Run Install dependencies",
    "2026-12-21T08:07:20.500Z bun install v1.3",
    "   a continuation line with no time",
    "2026-12-21T08:07:27.000Z ##[group]Run Build and sign the binaries",
    "2026-12-21T08:09:48.000Z ##[group]Run Upload the staging objects to R2",
    "2026-12-21T08:11:33.400Z uploaded",
  ].join("\n");

  test("setup until the first step, then each step until the next, the last until the log's last timed line", () => {
    expect(stepDurations(log)).toEqual([
      { step: JOB_SETUP, seconds: 31 },
      { step: "Install dependencies", seconds: 26 },
      { step: "Build and sign the binaries", seconds: 141 },
      { step: "Upload the staging objects to R2", seconds: 105.4 },
    ]);
  });

  test("host timing output preserves setup and the last step without copying job output", () => {
    const result = Bun.spawnSync(["bash", "-c", `awk '${hostStepTimes}'`], { stdin: Buffer.from(log) });
    expect(result.exitCode).toBe(0);
    const summary = result.stdout.toString();
    expect(summary).not.toContain("main-mac");
    expect(summary).not.toContain("uploaded");
    expect(summary).not.toContain("bun install");
    expect(stepDurations(summary)).toEqual(stepDurations(log));
  }, 30000);

  test("a host run's step lines alone: the last step's time is unknown, so it is left out, not 0s", () => {
    expect(stepDurations("cast: run r1 on host\n  2026-12-21T08:29:51.093Z ##[group]Run Sign latest.json\n2026-12-21T08:29:51.909Z ##[group]Run Publish latest.json last")).toEqual([
      { step: "Sign latest.json", seconds: 0.8 },
    ]);
    expect(stepDurations("no steps here")).toEqual([]);
  });

  test("a red host run's log tail and then every step line again: only the whole second pass counts", () => {
    const red = [
      "── finalize.log (last 80 lines)",
      "2026-12-21T08:28:00.000Z ##[group]Run Create the GitHub release",
      "2026-12-21T08:28:30.000Z ##[error]release exists",
      "2026-12-21T08:26:00.000Z ##[group]Run Build non-mac binaries",
      "2026-12-21T08:27:00.000Z ##[group]Run Create the GitHub release",
    ].join("\n");
    expect(stepDurations(red)).toEqual([{ step: "Build non-mac binaries", seconds: 60 }]);
  });

  test("names the slowest first", () => {
    expect(slowestSteps(stepDurations(log), 2)).toBe("Build and sign the binaries 141s · Upload the staging objects to R2 105s");
  });
});

describe("why a job failed, from its job log", () => {
  const at = (l: string) => `2026-12-30T22:38:00.000Z ${l}`;

  test("the lines before its first error, without times, and nothing of the clean-up after it", () => {
    const log = [...["##[group]Run Build and sign the binaries", "building darwin-arm64", "codesign: timestamp service not available", "##[error]Process completed with exit code 1.", "##[group]Run Remove the signing keychain", "gone"].map(at), ""].join("\n");
    expect(failureLines(log, 2)).toEqual(["codesign: timestamp service not available", "##[error]Process completed with exit code 1."]);
    expect(failureLines(log)).not.toContain("gone");
  });

  test("a log with no error line gives its end", () => {
    expect(failureLines(["a", "b", "c"].map(at).join("\n"), 2)).toEqual(["b", "c"]);
  });
});
