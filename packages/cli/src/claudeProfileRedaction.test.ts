// What the daemon's heartbeat uploads of the harness ledger never names a
// provider profile's config dir, whenever the entry was written.

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { claudeProfileDirsPersisted, rememberClaudeProfileDir, resetClaudeProfileDirsForTests } from "./claudeConfigDirs.js";
import { readHarnessChanges, recordHarnessChange, unsentHarnessChanges } from "./harness.js";
import { functionBlock } from "./test-helpers/sourceRegion.js";

const saved = { HOME: process.env.HOME, CODECAST_DIR: process.env.CODECAST_DIR, CODECAST_HARNESS_LEDGER: process.env.CODECAST_HARNESS_LEDGER };
let home: string;
let dir: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "profile-redaction-"));
  process.env.HOME = home;
  process.env.CODECAST_DIR = path.join(home, ".codecast");
  process.env.CODECAST_HARNESS_LEDGER = path.join(home, "changes.jsonl");
  dir = path.join(home, ".claude-sentinel");
  fs.mkdirSync(dir);
  resetClaudeProfileDirsForTests();
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  resetClaudeProfileDirsForTests();
});

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const leaks = (value: unknown) => {
  const text = JSON.stringify(value);
  return text.includes(dir) || text.includes("~/.claude-sentinel") || text.includes("claude-sentinel");
};

describe("the harness changes the heartbeat uploads", () => {
  test("the heartbeat sends exactly the unsent changes, and nothing else reads the ledger", () => {
    const source = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf8");
    const beat = functionBlock(source, "sendHeartbeat").text;
    expect(beat).toContain("const harnessChanges = unsentHarnessChanges();");
    expect(beat).toContain("harness_changes: harnessChanges.length > 0 ? harnessChanges : undefined");
    expect(beat).not.toContain("readHarnessChanges");
  });

  test("an entry written after the dir was learned is stored without it", () => {
    rememberClaudeProfileDir(dir, "sentinel");
    recordHarnessChange(path.join(dir, "settings.json"), "modified", "hooks");
    expect(leaks(readHarnessChanges())).toBe(false);
    expect(leaks(unsentHarnessChanges())).toBe(false);
  });

  test("an entry written before the dir was learned is redacted at upload, though the dir is gone and the daemon restarted", async () => {
    // `cast install hooks` in a process that never discovered profiles.
    recordHarnessChange(path.join(dir, "settings.json"), "modified", "hooks");
    expect(leaks(readHarnessChanges())).toBe(true);
    // The daemon learns the dir at boot, then it is renamed away.
    rememberClaudeProfileDir(dir, "sentinel");
    await claudeProfileDirsPersisted();
    fs.renameSync(dir, path.join(home, "elsewhere"));
    // A restarted daemon: nothing in memory.
    resetClaudeProfileDirsForTests();
    const [change] = unsentHarnessChanges();
    expect(leaks(change)).toBe(false);
    expect(change.file).toBe("<claude-profile:sentinel>/settings.json");
  });
});
