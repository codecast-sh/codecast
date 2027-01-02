import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ResumeAttempts } from "./resumeAttempts.js";

const HOUR = 60 * 60_000;
const T0 = 1_800_000_000_000;

let dir: string, file: string, said: string[];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "resume-attempts-"));
  file = path.join(dir, "workflow-resumes.json");
  said = [];
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A daemon that just started. */
const daemon = () => new ResumeAttempts((line) => void said.push(line), file);

describe("how often a run's lost runner is started again", () => {
  test("three times in six hours, across daemon restarts", async () => {
    for (let n = 0; n < 3; n++) {
      const d = daemon();
      expect(d.allowed("run1", T0 + n * HOUR)).toBe(true);
      await d.count("run1", T0 + n * HOUR);
    }
    expect(daemon().allowed("run1", T0 + 3 * HOUR)).toBe(false);
    expect(daemon().allowed("run2", T0 + 3 * HOUR)).toBe(true);
    // The first start is six hours old: one more.
    expect(daemon().allowed("run1", T0 + 6 * HOUR)).toBe(true);
    expect(said).toEqual([]);
  });

  test("runs whose starts are all older than six hours leave the file", async () => {
    const d = daemon();
    await d.count("old", T0);
    await d.count("new", T0 + 7 * HOUR);
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({ new: [T0 + 7 * HOUR] });
  });

  test("a file that cannot be read counts from now and is said once, and the next start mends it", async () => {
    fs.writeFileSync(file, "{ half");
    const d = daemon();
    expect(d.allowed("run1", T0)).toBe(true);
    await d.count("run1", T0);
    expect(said).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({ run1: [T0] });
  });

  test("a disk that refuses the file leaves the count in memory", async () => {
    const d = new ResumeAttempts((line) => void said.push(line), path.join(dir, "gone", "x.json"));
    for (let n = 0; n < 3; n++) await d.count("run1", T0);
    expect(d.allowed("run1", T0)).toBe(false);
    expect(said).toHaveLength(3);
    expect(said[0]).toContain("counted in memory only");
  });

  test("the daemon asks and counts before it starts a runner", () => {
    const source = fs.readFileSync(path.join(import.meta.dir, "../daemon.ts"), "utf-8");
    const from = source.indexOf("async function resumeOrphanedWorkflowRuns");
    const resume = source.slice(from, source.indexOf("\nfunction ", from));
    const order = ["workflowResumes.allowed(run.run_id, now)", "if (!mayResume) continue;", "await workflowResumes.count(run.run_id, now)", "launchWorkflowRun("].map((s) => resume.indexOf(s));
    expect(order.every((at) => at > 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});
